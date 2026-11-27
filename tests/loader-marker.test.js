#!/usr/bin/env node
/*
 * Verifies the page-side half of the offline contract in index.html: the
 * `__gd_assets_ready__` marker must be published only after every required
 * game file is in `gdwasm-assets`, and a marker from a previous build must be
 * removed when this build starts downloading.
 *
 * The relevant functions are extracted from index.html's loader IIFE (no DOM
 * or WASM is needed) and run against the same Cache Storage / fetch emulation
 * used by tests/sw-offline.test.js.
 *
 *   node tests/loader-marker.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const ORIGIN = 'https://gd.example.test';
const CDN = 'https://cdn.example.test/';

/* --- minimal Cache Storage / Response emulation ------------------- */

function makeHeaders(init) {
  const map = new Map();
  if (init && typeof init === 'object') {
    for (const k of Object.keys(init)) map.set(k.toLowerCase(), String(init[k]));
  }
  return {
    get(n) { const k = String(n).toLowerCase(); return map.has(k) ? map.get(k) : null; },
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
  }
  clone() {
    return new FakeResponse(this._body, { status: this.status, headers: this.headers.toObject() });
  }
  async text() { return typeof this._body === 'string' ? this._body : String(this._body); }
  async json() { return JSON.parse(await this.text()); }
}

class FakeCache {
  constructor() { this.store = new Map(); }
  key(input) {
    if (typeof input === 'string') return new URL(input, ORIGIN + '/').href;
    return new URL(input.url, ORIGIN + '/').href;
  }
  async match(input) { const h = this.store.get(this.key(input)); return h ? h.clone() : undefined; }
  async put(input, res) { this.store.set(this.key(input), res.clone()); }
  async delete(input) { return this.store.delete(this.key(input)); }
  async keys() { return Array.from(this.store.keys()); }
}

class FakeCacheStorage {
  constructor() { this.caches = new Map(); }
  async open(n) { if (!this.caches.has(n)) this.caches.set(n, new FakeCache()); return this.caches.get(n); }
  async has(n) { return this.caches.has(n); }
}

/* Extract the loader IIFE body (without its closing `})();`). */
function loaderBody() {
  const start = HTML.indexOf("(function () {\n  'use strict';\n  var manifestPromise;");
  assert.ok(start >= 0, 'loader IIFE must be present in index.html');
  const close = HTML.indexOf('\n})();', start);
  assert.ok(close > start, 'loader IIFE must be terminated');
  return HTML.slice(start, close);
}

/* Run the real loader helpers with the globals they expect. The `data`,
 * `loadWasmModule` dependencies of publishAssetsReady are not invoked here:
 * we drive publishAssetsReady directly after arranging the cache/network. */
function makeSandbox(cacheStorage) {
  const pending = [];
  const sandbox = {
    caches: cacheStorage,
    Response: FakeResponse,
    URL,
    location: { origin: ORIGIN, href: ORIGIN + '/' },
    document: { baseURI: CDN }, // <base href> points at the CDN
    navigator: {},
    crypto: undefined,
    DecompressionStream: function () {},
    console: { log() {}, error() {}, warn() {}, info() {} },
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Array,
    JSON,
    String,
    Number,
    Math,
    parseInt,
    isNaN,
    TypeError,
    Set,
    Map,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return sandbox;
}

/* Evaluate the loader body with an export hook appended before the closing
 * braces, so the internal helpers become reachable. */
function loadHelpers(cacheStorage) {
  const body = loaderBody() +
    '\n  window.__test = { publishAssetsReady: publishAssetsReady, invalidateStaleAssetMarker: invalidateStaleAssetMarker, assetReadyKey: assetReadyKey, version: version };\n})();';
  const sandbox = makeSandbox(cacheStorage);
  vm.runInNewContext(body, sandbox, { filename: 'index.html#loader' });
  return sandbox.__test;
}

const MANIFEST = {
  build: '9274beaaad27e3fbd46ebce7',
  wasm: { url: 'payload/wasm-abc.gz', size: 10 },
  loader: { url: 'payload/loader-abc.gz', size: 10 },
  data: {
    size: 20,
    chunks: [
      { url: 'payload/data-0.gz', offset: 0, size: 10 },
      { url: 'payload/data-1.gz', offset: 10, size: 10 },
    ],
  },
};

function requiredUrls() {
  return [
    CDN + 'payload/wasm-abc.gz',
    CDN + 'payload/loader-abc.gz',
    CDN + 'payload/data-0.gz',
    CDN + 'payload/data-1.gz',
  ];
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('marker is NOT written while a required game file is missing', async () => {
  const storage = new FakeCacheStorage();
  const helpers = loadHelpers(storage);
  const cache = await storage.open('gdwasm-assets');
  // Three of four files present.
  const urls = requiredUrls();
  for (const u of urls.slice(0, 3)) await cache.put(u, new FakeResponse('x'));

  await helpers.publishAssetsReady(MANIFEST);
  const marker = await cache.match(helpers.assetReadyKey());
  assert.strictEqual(marker, undefined, 'incomplete cache must leave the marker absent');
});

test('marker is written only once every required file is present', async () => {
  const storage = new FakeCacheStorage();
  const helpers = loadHelpers(storage);
  const cache = await storage.open('gdwasm-assets');
  for (const u of requiredUrls()) await cache.put(u, new FakeResponse('x'));

  await helpers.publishAssetsReady(MANIFEST);
  // The marker lives on this origin, never on the CDN (the <base href>).
  const marker = await cache.match(helpers.assetReadyKey());
  assert.ok(marker, 'complete cache must publish the marker');
  assert.strictEqual(helpers.assetReadyKey(), ORIGIN + '/__gd_assets_ready__');
  const meta = await marker.json();
  assert.strictEqual(meta.complete, true);
  assert.strictEqual(meta.build, MANIFEST.build);
  assert.deepStrictEqual(
    meta.required.slice().sort(),
    requiredUrls().slice().sort()
  );
});

test('a marker from a previous build is removed when this build starts', async () => {
  const storage = new FakeCacheStorage();
  const helpers = loadHelpers(storage);
  const cache = await storage.open('gdwasm-assets');
  await cache.put(helpers.assetReadyKey(), new FakeResponse(JSON.stringify({
    complete: true, build: 'old-build', required: requiredUrls(),
  }), { headers: { 'Content-Type': 'application/json' } }));

  await helpers.invalidateStaleAssetMarker(MANIFEST);
  assert.strictEqual(await cache.match(helpers.assetReadyKey()), undefined,
    'stale-build marker must be cleared');
});

test('a marker from the current build is left intact', async () => {
  const storage = new FakeCacheStorage();
  const helpers = loadHelpers(storage);
  const cache = await storage.open('gdwasm-assets');
  await cache.put(helpers.assetReadyKey(), new FakeResponse(JSON.stringify({
    complete: true, build: MANIFEST.build, required: requiredUrls(),
  }), { headers: { 'Content-Type': 'application/json' } }));

  await helpers.invalidateStaleAssetMarker(MANIFEST);
  assert.ok(await cache.match(helpers.assetReadyKey()),
    'marker from the same build must survive');
});

test('marker required-list matches the manifest even with duplicate URLs', async () => {
  const storage = new FakeCacheStorage();
  const helpers = loadHelpers(storage);
  const cache = await storage.open('gdwasm-assets');
  const dupManifest = JSON.parse(JSON.stringify(MANIFEST));
  dupManifest.data.chunks.push({ url: 'payload/data-0.gz', offset: 20, size: 10 }); // duplicate
  for (const u of requiredUrls()) await cache.put(u, new FakeResponse('x'));
  await helpers.publishAssetsReady(dupManifest);
  const meta = await (await cache.match(helpers.assetReadyKey())).json();
  const uniq = Array.from(new Set(meta.required));
  assert.strictEqual(meta.required.length, uniq.length, 'required list must be de-duplicated');
});

(async () => {
  let passed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      process.stdout.write('ok   - ' + t.name + '\n');
    } catch (e) {
      failures.push({ name: t.name, e });
      process.stdout.write('FAIL - ' + t.name + '\n         ' + String(e.message).split('\n')[0] + '\n');
    }
  }
  process.stdout.write('\n' + passed + '/' + tests.length + ' checks passed\n');
  if (failures.length) {
    for (const f of failures) process.stdout.write('\n--- ' + f.name + ' ---\n' + (f.e.stack || f.e) + '\n');
    process.exit(1);
  }
})();
