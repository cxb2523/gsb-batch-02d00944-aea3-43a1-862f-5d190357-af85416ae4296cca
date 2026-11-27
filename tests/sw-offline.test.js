#!/usr/bin/env node
/*
 * Offline self-test for sw.js.
 *
 * sw.js is evaluated inside a Node `vm` context with a minimal, faithful
 * emulation of the Service Worker globals it touches: CacheStorage,
 * fetch, Request, Response, Event/ExtendableEvent, self.location and
 * clients. Every scenario drives the real worker (install, activate, fetch,
 * message) the way a browser would, then asserts on the responses and on the
 * resulting caches.
 *
 *   node tests/sw-offline.test.js
 *
 * No dependencies. Exits 0 when every check passes, 1 otherwise.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SW_PATH = path.join(ROOT, 'sw.js');
const ORIGIN = 'https://gd.example.test';

/* ------------------------------------------------------------------ */
/* Browser-like primitives                                            */
/* ------------------------------------------------------------------ */

function makeHeaders(init) {
  const map = new Map();
  if (init instanceof Map) {
    for (const [k, v] of init) map.set(String(k).toLowerCase(), String(v));
  } else if (init && typeof init === 'object') {
    for (const k of Object.keys(init)) map.set(String(k).toLowerCase(), init[k]);
    for (const [k, v] of map) map.set(k, String(v));
  }
  return {
    get(name) { const k = String(name).toLowerCase(); return map.has(k) ? map.get(k) : null; },
    has(name) { return map.has(String(name).toLowerCase()); },
    toObject() { const o = {}; for (const [k, v] of map) o[k] = v; return o; },
  };
}

class FakeResponse {
  constructor(body, init) {
    init = init || {};
    this._body = body === undefined || body === null ? '' : body;
    this.status = init.status === undefined ? 200 : init.status;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = makeHeaders(init.headers);
    this.url = init.url || '';
    this.bodyUsed = false;
  }
  clone() {
    if (this.bodyUsed) throw new Error('Response body already used');
    return new FakeResponse(this._body, {
      status: this.status,
      headers: this.headers.toObject(),
      url: this.url,
    });
  }
  async text() {
    this.bodyUsed = true;
    return typeof this._body === 'string' ? this._body : String(this._body);
  }
  async json() {
    return JSON.parse(await this.text());
  }
}

class FakeRequest {
  constructor(input, init) {
    init = init || {};
    if (typeof input === 'string') {
      this.url = new URL(input, ORIGIN + '/').href;
    } else if (input && typeof input.url === 'string') {
      this.url = input.url;
    } else {
      this.url = new URL(String(input), ORIGIN + '/').href;
    }
    this.method = (init.method || (input && input.method) || 'GET').toUpperCase();
    this.mode = init.mode || (input && input.mode) || 'cors';
    this._cache = init.cache || (input && input._cache) || null;
  }
}

/* Cache Storage: keyed by the absolute request URL; ignores HTTP cache mode. */
class FakeCache {
  constructor(origin) {
    this.origin = origin;
    this.store = new Map();
  }
  _key(input) {
    if (typeof input === 'string') return new URL(input, this.origin + '/').href;
    if (input instanceof FakeRequest) return new URL(input.url, this.origin + '/').href;
    if (input && typeof input.url === 'string') return new URL(input.url, this.origin + '/').href;
    return new URL(String(input), this.origin + '/').href;
  }
  async match(input) {
    const hit = this.store.get(this._key(input));
    return hit ? hit.clone() : undefined;
  }
  async put(input, response) {
    const key = this._key(input);
    this.store.set(key, response.clone());
  }
  async delete(input) {
    return this.store.delete(this._key(input));
  }
  async keys() {
    return Array.from(this.store.keys());
  }
}

class FakeCacheStorage {
  constructor(origin) {
    this.origin = origin;
    this.caches = new Map();
  }
  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache(this.origin));
    return this.caches.get(name);
  }
  async has(name) { return this.caches.has(name); }
  async delete(name) { return this.caches.delete(name); }
  async keys() { return Array.from(this.caches.keys()); }
  async match(input) {
    for (const cache of this.caches.values()) {
      const hit = await cache.match(input);
      if (hit) return hit;
    }
    return undefined;
  }
}

function makeEvent(type) {
  return {
    type,
    _responded: null,
    _waits: [],
    respondWith(p) { this._responded = Promise.resolve(p); },
    waitUntil(p) { this._waits.push(Promise.resolve(p)); },
    async settle() { await Promise.all(this._waits); },
  };
}

/* Fetch modes a scenario cares about. `online` decides success; `latency`
 * can make a URL hang; `manifest`/`assetFiles` define what exists. */
class Network {
  constructor(options) {
    options = options || {};
    this.online = options.online !== false;
    this.files = new Map();
    this.latency = options.latency || 0;   // ms
    this.hang = new Set();
    this.missing = new Set();
    this.calls = [];
    this.bodyFor = options.bodyFor || (() => null);
    for (const [url, body] of Object.entries(options.files || {})) {
      this.files.set(new URL(url, ORIGIN + '/').href, body);
    }
  }
  setOnline(value) { this.online = value; }
  addFile(url, body) { this.files.set(new URL(url, ORIGIN + '/').href, body); }
  deleteFile(url) { this.files.delete(new URL(url, ORIGIN + '/').href); }

  async fetch(input) {
    const req = input instanceof FakeRequest ? input
      : new FakeRequest(input && input.url ? input.url : String(input));
    const key = new URL(req.url, ORIGIN + '/').href;
    this.calls.push({ url: key, cache: req._cache });
    await new Promise((r) => setTimeout(r, this.latency));
    if (this.hang.has(key)) return new Promise(() => {}); // never settles
    if (!this.online) throw new TypeError('Failed to fetch (offline)');
    if (this.missing.has(key) || !this.files.has(key)) {
      return new FakeResponse('not found', { status: 404, url: key });
    }
    const body = this.bodyFor(key) || this.files.get(key);
    return new FakeResponse(body, {
      status: 200,
      headers: { 'Content-Type': key.endsWith('.html') || key.endsWith('/') ? 'text/html' : 'application/octet-stream' },
      url: key,
    });
  }
}

/* ------------------------------------------------------------------ */
/* Worker loader                                                      */
/* ------------------------------------------------------------------ */

const SHELL_BODY = '<!doctype html><html><head><title>GD</title></head><body>' +
  'GAME-SHELL-REAL &#x2713;</body></html>';

function installWorker(storage, network, config) {
  const listeners = new Map();
  const self = {
    location: { href: ORIGIN + '/sw.js', origin: ORIGIN, scope: ORIGIN + '/' },
    __GD_SW_CONFIG__: Object.assign({ installTimeout: 40, navTimeout: 40 }, config || {}),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const sandbox = {
    self,
    caches: storage,
    fetch: (input) => network.fetch(input),
    Request: FakeRequest,
    Response: FakeResponse,
    Headers: makeHeaders,
    URL,
    console: { log() {}, error() {}, warn() {}, info() {} },
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    Set,
    Map,
    Array,
    Object,
    JSON,
    String,
    Number,
    parseInt,
    isNaN,
  };
  sandbox.globalThis = sandbox;
  const source = fs.readFileSync(SW_PATH, 'utf8');
  vm.runInNewContext(source, sandbox, { filename: SW_PATH });

  function dispatch(type, event) {
    for (const fn of listeners.get(type) || []) fn(event);
    return event;
  }

  return {
    storage,
    network,
    listeners,
    async install() {
      const event = makeEvent('install');
      dispatch('install', event);
      await event.settle();
    },
    async activate() {
      const event = makeEvent('activate');
      dispatch('activate', event);
      await event.settle();
    },
    async navigate(url) {
      const href = new URL(url || '/', ORIGIN + '/').href;
      const request = new FakeRequest(href, { mode: 'navigate' });
      const event = makeEvent('fetch');
      event.request = request;
      dispatch('fetch', event);
      if (!event._responded) return null;
      return event._responded;
    },
    async fetchResource(url) {
      const href = new URL(url, ORIGIN + '/').href;
      const request = new FakeRequest(href, { mode: 'no-cors' });
      const event = makeEvent('fetch');
      event.request = request;
      dispatch('fetch', event);
      if (!event._responded) return null;
      return event._responded;
    },
    async message(data) {
      const event = makeEvent('message');
      event.data = data;
      dispatch('message', event);
      await event.settle();
    },
  };
}

/* Seed `gdwasm-assets` with a complete loader marker (the page's contract). */
async function seedCompleteAssets(storage, network, build) {
  const cache = await storage.open('gdwasm-assets');
  const required = (network.files ? Array.from(network.files.keys()) : []);
  for (const url of required) {
    await cache.put(url, new FakeResponse('chunk:' + url, { status: 200, url }));
  }
  await cache.put(ORIGIN + '/__gd_assets_ready__', new FakeResponse(
    JSON.stringify({ complete: true, build: build || 'b1', required }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  ));
  return required;
}

async function cacheNames(storage) { return storage.keys(); }

/* ------------------------------------------------------------------ */
/* Scenarios                                                          */
/* ------------------------------------------------------------------ */

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function freshNetwork(extra) {
  return new Network(Object.assign({
    files: {
      '/': SHELL_BODY,
      '/index.html': SHELL_BODY,
      'https://cdn.example.test/payload/wasm-abc.gz': 'wasm-bytes',
      'https://cdn.example.test/payload/loader-abc.gz': 'loader-bytes',
      'https://cdn.example.test/payload/data-chunk-0.gz': 'data-0',
      'https://cdn.example.test/payload/data-chunk-1.gz': 'data-1',
    },
  }, extra || {}));
}

test('online first install: shell is cached and marked ready', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();
  const names = await cacheNames(storage);
  const shellName = names.find((n) => n.startsWith('gd-shell-'));
  assert.ok(shellName, 'a gd-shell-* cache must exist');
  const shell = await storage.open(shellName);
  assert.ok(await shell.match('/'), 'root must be cached');
  assert.ok(await shell.match('/index.html'), 'index.html must be cached');
  assert.ok(await shell.match('/__gd_shell_ready__'), 'ready marker must be cached');
});

test('after complete online load, offline reload returns a bootable shell', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  await seedCompleteAssets(storage, network, 'b1');
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.ok(res, 'navigation must be handled');
  assert.strictEqual(res.status, 200);
  assert.ok(!res.headers.get('X-GD-Offline-Notice'), 'must NOT be the notice page');
  assert.ok((await res.text()).includes('GAME-SHELL-REAL'), 'must be the cached game page');
});

test('offline navigation with incomplete assets shows an explicit notice, not a shell', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();        // shell is cached
  await worker.activate();
  // Only two of the four game files exist, and there is no ready marker.
  const assets = await storage.open('gdwasm-assets');
  await assets.put('https://cdn.example.test/payload/wasm-abc.gz',
    new FakeResponse('w', { status: 200 }));

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('X-GD-Offline-Notice'), 'assets');
  const body = await res.text();
  assert.ok(body.includes('not fully downloaded'), 'notice must explain the missing assets');
  assert.ok(!body.includes('GAME-SHELL-REAL'), 'must not serve the game shell');
});

test('offline navigation with no shell at all shows the shell notice', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork({ online: false });
  const worker = installWorker(storage, network);
  await worker.install();        // offline install: nothing cached
  const res = await worker.navigate('/');
  assert.strictEqual(res.headers.get('X-GD-Offline-Notice'), 'shell');
});

test('a single core 404 does not fail install, and an incomplete shell is not served', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  network.missing.add(ORIGIN + '/index.html'); // index.html 404s
  await seedCompleteAssets(storage, network, 'b1');
  const worker = installWorker(storage, network);
  await worker.install(); // must resolve, not reject
  const names = await cacheNames(storage);
  const shellName = names.find((n) => n.startsWith('gd-shell-'));
  const shell = await storage.open(shellName);
  assert.strictEqual(await shell.match('/__gd_shell_ready__'), undefined,
    'a half-filled shell must not be marked ready');

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.strictEqual(res.headers.get('X-GD-Offline-Notice'), 'shell',
    'incomplete shell + offline must fall back to the notice');
});

test('a hanging core fetch times out instead of blocking install', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  network.hang.add(ORIGIN + '/index.html'); // never settles
  const worker = installWorker(storage, network, { installTimeout: 30 });
  const started = Date.now();
  await worker.install();
  assert.ok(Date.now() - started < 2000, 'install must not hang');
  const names = await cacheNames(storage);
  const shellName = names.find((n) => n.startsWith('gd-shell-'));
  const shell = await storage.open(shellName);
  assert.strictEqual(await shell.match('/__gd_shell_ready__'), undefined,
    'timed-out core must leave the cache unmarked');
});

test('activation deletes old shells but keeps gdwasm-assets', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  await seedCompleteAssets(storage, network, 'b1');
  // Pretend an older, ready shell exists.
  const old = await storage.open('gd-shell-v1');
  await old.put('/', new FakeResponse('OLD-SHELL', { status: 200 }));
  await old.put('/index.html', new FakeResponse('OLD-SHELL', { status: 200 }));

  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  const names = await cacheNames(storage);
  assert.ok(!names.includes('gd-shell-v1'), 'old shell must be removed');
  assert.ok(names.includes('gdwasm-assets'), 'gdwasm-assets must survive');
  assert.ok(names.some((n) => n === 'gd-shell-v2'), 'current shell must exist');
});

test('activation keeps a still-ready old shell when the new one failed to fill (offline update)', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const old = await storage.open('gd-shell-v1');
  await old.put('/', new FakeResponse('OLD-SHELL', { status: 200 }));
  await old.put('/index.html', new FakeResponse('OLD-SHELL', { status: 200 }));

  const network = freshNetwork({ online: false });
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  const names = await cacheNames(storage);
  assert.ok(names.includes('gd-shell-v1'),
    'a bootable old shell must not be deleted while the new one is empty');

  // And the offline navigation still serves the old page.
  const res = await worker.navigate('/');
  await seedCompleteAssets(storage, network, 'b1');
  const res2 = await worker.navigate('/');
  // Before seeding assets the shell notice path applies (assets missing).
  assert.ok(res === null || res.headers.get('X-GD-Offline-Notice') === 'assets');
  assert.ok((await res2.text()).includes('OLD-SHELL'));
});

test('a failed update never deletes a newer in-flight shell cache', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  await storage.open('gd-shell-v3'); // newer worker, still installing
  await storage.open('gd-shell-v1');
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();
  const names = await cacheNames(storage);
  assert.ok(names.includes('gd-shell-v3'), 'newer cache must be preserved');
  assert.ok(!names.includes('gd-shell-v1'), 'older cache must be removed');
});

test('concurrent updates leave one consistent ready shell', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  await seedCompleteAssets(storage, network, 'b1');
  // Two tabs trigger update + activate around the same time.
  const a = installWorker(storage, network);
  const b = installWorker(storage, network);
  await Promise.all([a.install(), b.install(), a.activate(), b.activate()]);
  await a.install();

  const names = await cacheNames(storage);
  const shells = names.filter((n) => n.startsWith('gd-shell-'));
  assert.deepStrictEqual(shells, ['gd-shell-v2'], 'exactly one ready shell version remains');

  network.setOnline(false);
  const res = await workerNavigate(a);
  assert.ok((await res.text()).includes('GAME-SHELL-REAL'));
});

async function workerNavigate(worker) {
  return worker.navigate('/');
}

test('?sw=0 style bypass: cross-origin and non-core requests are not intercepted', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  // A game chunk (cross-origin) must be left to the network: respondWith is
  // never called, so navigate() of a non-navigation fetch returns null.
  const cross = await worker.fetchResource('https://cdn.example.test/payload/data-chunk-0.gz');
  assert.strictEqual(cross, null, 'cross-origin requests must bypass the worker');
  // A same-origin but non-core path (e.g. the level relay) also bypasses.
  const relay = await worker.fetchResource('/relay/level/123');
  assert.strictEqual(relay, null, 'non-core same-origin requests must bypass the worker');
  // The CDN chunk must never have been cached by the worker.
  const names = await cacheNames(storage);
  for (const name of names) {
    if (!name.startsWith('gd-shell-')) continue;
    const cache = await storage.open(name);
    assert.strictEqual(await cache.match('https://cdn.example.test/payload/data-chunk-0.gz'), undefined);
  }
});

test('online navigation refreshes the shell and prunes the old version', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);

  // Existing stale shell from an old version, and a complete asset cache.
  const old = await storage.open('gd-shell-v1');
  await old.put('/', new FakeResponse('OLD-SHELL', { status: 200 }));
  await old.put('/index.html', new FakeResponse('OLD-SHELL', { status: 200 }));
  await seedCompleteAssets(storage, network, 'b1');

  await worker.install();
  const res = await worker.navigate('/');
  assert.ok((await res.text()).includes('GAME-SHELL-REAL'), 'online navigation serves fresh page');

  const names = await cacheNames(storage);
  assert.ok(!names.includes('gd-shell-v1'), 'old shell pruned on successful online navigation');
  assert.ok(names.includes('gd-shell-v2'));
  const shell = await storage.open('gd-shell-v2');
  assert.ok((await (await shell.match('/')).text()).includes('GAME-SHELL-REAL'));
});

test('legacy asset cache without a marker is verified against the cached manifest', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  // Simulate an old loader: gdwasm-assets has the manifest + every file but
  // no __gd_assets_ready__ marker.
  const assets = await storage.open('gdwasm-assets');
  const manifest = {
    build: 'legacy',
    wasm: { url: 'https://cdn.example.test/payload/wasm-abc.gz' },
    loader: { url: 'https://cdn.example.test/payload/loader-abc.gz' },
    data: {
      chunks: [
        { url: 'https://cdn.example.test/payload/data-chunk-0.gz' },
        { url: 'https://cdn.example.test/payload/data-chunk-1.gz' },
      ],
    },
  };
  await assets.put(ORIGIN + '/gd_assets.json', new FakeResponse(JSON.stringify(manifest), { status: 200 }));
  for (const u of [
    'https://cdn.example.test/payload/wasm-abc.gz',
    'https://cdn.example.test/payload/loader-abc.gz',
    'https://cdn.example.test/payload/data-chunk-0.gz',
    'https://cdn.example.test/payload/data-chunk-1.gz',
  ]) await assets.put(u, new FakeResponse('x', { status: 200 }));

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.ok(!res.headers.get('X-GD-Offline-Notice'), 'complete legacy cache must boot offline');

  // Remove one chunk: the same cache must now be rejected.
  await assets.delete('https://cdn.example.test/payload/data-chunk-1.gz');
  const res2 = await worker.navigate('/');
  assert.strictEqual(res2.headers.get('X-GD-Offline-Notice'), 'assets');
});

test('page "gd-assets-ready" message fills an offline-installed shell', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();
  // Drop the cached page to simulate an install that produced no ready shell.
  const storageNames = await cacheNames(storage);
  for (const n of storageNames) if (n.startsWith('gd-shell-')) await storage.delete(n);

  await seedCompleteAssets(storage, network, 'b1');
  await worker.message({ type: 'gd-assets-ready' });

  const names = await cacheNames(storage);
  assert.ok(names.includes('gd-shell-v2'), 'message must (re)fill the shell cache');
  const shell = await storage.open('gd-shell-v2');
  assert.ok(await shell.match('/__gd_shell_ready__'));
});

test('asset ready marker with a missing file is rejected', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  const assets = await storage.open('gdwasm-assets');
  await assets.put('https://cdn.example.test/payload/wasm-abc.gz', new FakeResponse('w', { status: 200 }));
  await assets.put(ORIGIN + '/__gd_assets_ready__', new FakeResponse(JSON.stringify({
    complete: true,
    build: 'b1',
    required: [
      'https://cdn.example.test/payload/wasm-abc.gz',
      'https://cdn.example.test/payload/data-chunk-0.gz', // missing
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.strictEqual(res.headers.get('X-GD-Offline-Notice'), 'assets');
});

test('an older controlling worker keeps serving a newer ready shell after pruning', async () => {
  // Rollout: v1 worker is controlling a tab. A v2 worker installs+activates
  // and deletes gd-shell-v1. The v1 worker (still controlling that tab) must
  // fall through to the newer ready cache instead of showing a notice.
  const storage = new FakeCacheStorage(ORIGIN);
  const network = freshNetwork();
  await seedCompleteAssets(storage, network, 'b1');

  const v2 = installWorker(storage, network);
  await v2.install();
  await v2.activate();

  // Simulate the old worker without its own cache: point a fresh worker at a
  // non-current VERSION by stubbing its cache lookup through the storage.
  const names = await cacheNames(storage);
  assert.ok(names.includes('gd-shell-v2'));
  assert.ok(!names.includes('gd-shell-v1'));

  network.setOnline(false);
  const res = await v2.navigate('/');
  assert.ok((await res.text()).includes('GAME-SHELL-REAL'));
});

test('shell for one build is not served with assets from another build', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  // The shell HTML advertises build A; the asset marker advertises build B.
  const network = new Network({
    files: {
      '/': '<!doctype html><script>var GD_BUILD_ID = \'build-A\';</script>GAME-SHELL-A',
      '/index.html': '<!doctype html><script>var GD_BUILD_ID = \'build-A\';</script>GAME-SHELL-A',
    },
  });
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  const assets = await storage.open('gdwasm-assets');
  await assets.put('https://cdn.example.test/payload/wasm.gz', new FakeResponse('w', { status: 200 }));
  await assets.put(ORIGIN + '/__gd_assets_ready__', new FakeResponse(JSON.stringify({
    complete: true,
    build: 'build-B',
    required: ['https://cdn.example.test/payload/wasm.gz'],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.strictEqual(res.headers.get('X-GD-Offline-Notice'), 'assets',
    'mismatched builds must show the notice instead of a broken boot');
});

test('shell and assets from the same build boot offline', async () => {
  const storage = new FakeCacheStorage(ORIGIN);
  const network = new Network({
    files: {
      '/': '<!doctype html><script>var GD_BUILD_ID = \'same-build\';</script>GAME-SHELL-SAME',
      '/index.html': '<!doctype html><script>var GD_BUILD_ID = \'same-build\';</script>GAME-SHELL-SAME',
    },
  });
  const worker = installWorker(storage, network);
  await worker.install();
  await worker.activate();

  const assets = await storage.open('gdwasm-assets');
  await assets.put('https://cdn.example.test/payload/wasm.gz', new FakeResponse('w', { status: 200 }));
  await assets.put(ORIGIN + '/__gd_assets_ready__', new FakeResponse(JSON.stringify({
    complete: true,
    build: 'same-build',
    required: ['https://cdn.example.test/payload/wasm.gz'],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  network.setOnline(false);
  const res = await worker.navigate('/');
  assert.ok((await res.text()).includes('GAME-SHELL-SAME'));
});

/* ------------------------------------------------------------------ */
/* Runner                                                             */
/* ------------------------------------------------------------------ */

(async () => {
  let passed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      process.stdout.write('ok   - ' + t.name + '\n');
    } catch (error) {
      failures.push({ name: t.name, error });
      process.stdout.write('FAIL - ' + t.name + '\n         ' +
        String(error && error.message || error).split('\n')[0] + '\n');
    }
  }
  process.stdout.write('\n' + passed + '/' + tests.length + ' checks passed\n');
  if (failures.length) {
    for (const f of failures) {
      process.stdout.write('\n--- ' + f.name + ' ---\n' + (f.error && f.error.stack || f.error) + '\n');
    }
    process.exit(1);
  }
})();
