/* Offline shell cache for the webport.
 *
 * The game already stores its ~300 MB of WASM/data chunks in Cache Storage
 * (`gdwasm-assets`, written by the loader in index.html), so a boot without a
 * connection works once those files have been fetched. What was missing is the
 * page itself: with no network the browser cannot open index.html, so the
 * cached game files are unreachable. This worker keeps the shell in its own
 * cache and answers navigations from it when the network is gone.
 *
 * Two caches have different owners and must not step on each other:
 *
 *   gd-shell-vN     Owned by this worker. Versioned. Only this file writes it,
 *                   and only `gd-shell-*` caches are ever deleted here.
 *   gdwasm-assets   Owned by the page loader. Never created, written or
 *                   deleted by this worker.
 *
 * The shell is only useful together with a complete asset cache, so this
 * worker gates offline navigations on both:
 *
 *   - shell cache is "ready" when every core URL is present AND the loader
 *     marker written by this worker is present (`__gd_shell_ready__`);
 *   - game assets are "ready" when the page loader has written its ready
 *     marker (`__gd_assets_ready__`, containing the list of every chunk it
 *     stored) and all of those entries still exist. If that marker is absent,
 *     a manifest-based fallback verifies a pre-existing cache instead.
 *
 * If the assets are not complete the navigation gets a small HTML notice page
 * (200, no-store) instead of a shell that would hang on the loader forever.
 *
 * Updates: install fetches every core file individually with a timeout; one
 * 404/slow file never fails install. The ready marker is only written when all
 * core files really are in the cache. Activation removes only *older*
 * `gd-shell-vN` caches (parsed numerically), so a newer worker that is still
 * installing can never have its cache deleted. If the new shell is not ready
 * (e.g. the update happened while offline), older ready shell caches are kept
 * so an offline player is not bricked; a later successful online navigation
 * fills the new cache and sweeps the old versions.
 *
 * Requests for same-origin assets (the level relay, song files, texture
 * packs) and cross-origin requests (the CDN-hosted game chunks) are left
 * alone on purpose: caching them would duplicate data the page already stores
 * and could serve stale levels.
 */
'use strict';

/* Bump VERSION (and its numeric order) whenever this file changes. The number
 * orders caches so activation can tell an older version from a newer one. */
const VERSION = 'v2';
const CACHE_PREFIX = 'gd-shell-';
const CACHE = CACHE_PREFIX + VERSION;
const ASSET_CACHE = 'gdwasm-assets';

const CORE = ['/', '/index.html'];
const SHELL_READY_KEY = '/__gd_shell_ready__';
const ASSET_READY_BASENAME = '__gd_assets_ready__';

/* Resolve a core URL against the worker scope. Cache Storage keys are absolute
 * URLs anyway, and doing it here keeps Node-based tests (which have no ambient
 * base URL for `new Request`) aligned with the browser. */
function coreUrl(url) {
  try { return new URL(url, self.location.href).href; }
  catch (e) { return String(url); }
}
function coreKeys() {
  return CORE.map(coreUrl);
}

/* Overridable from tests so a hanging fetch can be exercised quickly. */
const CONFIG = Object.assign(
  { installTimeout: 12000, navTimeout: 9000 },
  (typeof self !== 'undefined' && self && self.__GD_SW_CONFIG__) || {}
);
const INSTALL_TIMEOUT_MS = CONFIG.installTimeout;
const NAV_TIMEOUT_MS = CONFIG.navTimeout;

function withTimeout(promise, ms) {
  let timer;
  const gate = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer));
}

function normalizeKey(url) {
  try { return new URL(url).href; } catch (e) { return String(url); }
}

function cacheOrder(name) {
  if (!name || name.indexOf(CACHE_PREFIX) !== 0) return -1;
  const match = /^v(\d+)/.exec(name.slice(CACHE_PREFIX.length));
  return match ? parseInt(match[1], 10) : 0;
}

async function cacheKeySet(cache) {
  const set = new Set();
  let keys = [];
  try { keys = await cache.keys(); } catch (e) { return set; }
  for (const key of keys) {
    set.add(normalizeKey(typeof key === 'string' ? key : key.url));
  }
  return set;
}

async function findEntryByBasename(cache, basename) {
  let keys = [];
  try { keys = await cache.keys(); } catch (e) { return null; }
  for (const key of keys) {
    const url = typeof key === 'string' ? key : key.url;
    try {
      if (new URL(url).pathname.split('/').pop() === basename) return { key, url };
    } catch (e) { /* ignore malformed keys */ }
  }
  return null;
}

async function corePresent(cache) {
  const set = await cacheKeySet(cache);
  for (const url of coreKeys()) {
    if (!set.has(normalizeKey(url))) return false;
  }
  return true;
}

async function isShellReady(cache, options) {
  if (!cache) return false;
  try {
    const hasMarker = !!(await cache.match(SHELL_READY_KEY));
    /* Caches written before the marker existed (version v1) are treated as
       ready when both core files are present, so an offline update never
       deletes the only bootable copy. The current version must have the
       marker: that is what keeps a half-filled install from being served. */
    if (!hasMarker && !(options && options.allowLegacy)) return false;
    return await corePresent(cache);
  } catch (e) {
    return false;
  }
}

async function markShellReady(cache, build) {
  try {
    await cache.put(SHELL_READY_KEY, new Response(
      JSON.stringify({ version: VERSION, build: build || '', at: Date.now() }),
      { headers: { 'Content-Type': 'application/json' } }
    ));
  } catch (e) { /* quota / storage failure: leave the cache unmarked */ }
}

/* The page declares its build in `GD_BUILD_ID = '<hex>'`. Reading it lets us
 * refuse to pair a freshly cached shell with assets from a different build:
 * the loader would reject those chunks anyway, and the player would get a
 * broken boot instead of the honest "not fully downloaded" notice. */
function extractBuildId(text) {
  if (typeof text !== 'string') return '';
  const match = /GD_BUILD_ID\s*=\s*['"]([^'"]+)['"]/.exec(text);
  return match ? match[1] : '';
}

async function responseBuildId(response) {
  try { return extractBuildId(await response.clone().text()); }
  catch (e) { return ''; }
}

async function shellBuild(cache) {
  try {
    const marker = await cache.match(SHELL_READY_KEY);
    if (!marker) return '';
    const meta = await marker.json();
    return meta && typeof meta.build === 'string' ? meta.build : '';
  } catch (e) {
    return '';
  }
}

async function cachePut(cache, key, response) {
  try {
    await cache.put(key, response);
    return true;
  } catch (e) {
    return false;
  }
}

/* Fetch every core file on its own so a single 404, timeout or quota error
 * can never reject install, then mark the cache ready only if all are there. */
async function prefillShellCache() {
  let cache;
  try { cache = await caches.open(CACHE); } catch (e) { return false; }
  let buildId = '';
  const results = await Promise.all(CORE.map(async (url) => {
    try {
      const response = await withTimeout(
        fetch(new Request(coreUrl(url), { cache: 'reload' })),
        INSTALL_TIMEOUT_MS
      );
      if (!response || !response.ok) return false;
      if (!buildId && url === '/index.html') buildId = await responseBuildId(response);
      return await cachePut(cache, coreUrl(url), response.clone());
    } catch (e) {
      return false;
    }
  }));
  if (!results.every(Boolean) || !(await corePresent(cache))) return false;
  await markShellReady(cache, buildId);
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    await prefillShellCache();
    /* Activate promptly so an online update is picked up. If the cache could
       not be filled (offline), activation keeps the previous ready cache. */
    try { await self.skipWaiting(); } catch (e) { /* older browsers */ }
  })());
});

/* Delete shell caches that are strictly older than this version. Never touch
 * gdwasm-assets, and never touch a cache with a higher version number: that is
 * a newer worker still installing/activating in another tab. */
async function removeOlderShellCaches(options) {
  const keepReady = !!(options && options.keepReady);
  const order = cacheOrder(CACHE);
  let names = [];
  try { names = await caches.keys(); } catch (e) { return; }
  await Promise.all(names.map(async (name) => {
    if (name === ASSET_CACHE) return;
    if (name.indexOf(CACHE_PREFIX) !== 0 || name === CACHE) return;
    if (cacheOrder(name) >= order) return; /* current or newer: leave alone */
    if (keepReady) {
      try {
        const old = await caches.open(name);
        if (await isShellReady(old, { allowLegacy: true })) return; /* still the only usable offline copy */
      } catch (e) { /* fall through and delete */ }
    }
    try { await caches.delete(name); } catch (e) { /* ignore */ }
  }));
}

async function currentCacheReady() {
  try {
    if (!(await caches.has(CACHE))) return false;
    return await isShellReady(await caches.open(CACHE));
  } catch (e) {
    return false;
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const ready = await currentCacheReady();
      /* When the new shell is incomplete (offline update), keep older ready
         caches so an offline player still has a bootable page. */
      await removeOlderShellCaches({ keepReady: !ready });
    } catch (e) { /* best effort */ }
    try { await self.clients.claim(); } catch (e) { /* older browsers */ }
  })());
});

/* Try every shell cache, preferring the active version. Any other version is
 * only used when it is genuinely ready, so an older worker that is still
 * controlling a tab can keep serving after a newer worker has activated and
 * pruned the old cache (it then falls through to the newer ready cache). */
async function findReadyShellCache() {
  try {
    if (await caches.has(CACHE)) {
      const current = await caches.open(CACHE);
      if (await isShellReady(current)) return current;
    }
  } catch (e) { /* ignore */ }
  let names = [];
  try { names = await caches.keys(); } catch (e) { return null; }
  const others = names
    .filter((name) => name !== ASSET_CACHE && name.indexOf(CACHE_PREFIX) === 0 && name !== CACHE)
    .sort((a, b) => cacheOrder(b) - cacheOrder(a)); /* newest ready first */
  for (const name of others) {
    try {
      const cache = await caches.open(name);
      if (await isShellReady(cache, { allowLegacy: true })) return cache;
    } catch (e) { /* ignore */ }
  }
  return null;
}

/* The game asset readiness marker, plus which build it describes. */
async function assetReadyInfo() {
  let cache;
  try {
    if (!(await caches.has(ASSET_CACHE))) return { cache: null, marker: null, build: '' };
    cache = await caches.open(ASSET_CACHE);
  } catch (e) {
    return { cache: null, marker: null, build: '' };
  }
  const marker = await findEntryByBasename(cache, ASSET_READY_BASENAME);
  if (!marker) return { cache, marker: null, build: '' };
  let meta = null;
  try {
    const response = await cache.match(marker.key);
    meta = response ? await response.json() : null;
  } catch (e) { meta = null; }
  return { cache, marker, meta, build: meta && typeof meta.build === 'string' ? meta.build : '' };
}

/* True only when every chunk named by the loader's ready marker (or, for a
 * cache written before that marker existed, by the cached manifest) exists. */
async function gameAssetsComplete() {
  const info = await assetReadyInfo();
  if (!info.cache) return false;

  const entries = await cacheKeySet(info.cache);
  if (!entries.size) return false;

  const meta = info.meta;
  if (meta && meta.complete === true) {
    const required = Array.isArray(meta.required) ? meta.required : null;
    if (required && required.length) {
      for (const url of required) {
        if (!entries.has(normalizeKey(url))) return false;
      }
      return true;
    }
    /* Marker without a file list cannot prove completeness; fall through
       to the manifest check. */
  }
  return manifestAssetsComplete(info.cache, entries);
}

async function manifestAssetsComplete(cache, entries) {
  let keys = [];
  try { keys = await cache.keys(); } catch (e) { return false; }
  let manifestKey = null;
  for (const key of keys) {
    const url = typeof key === 'string' ? key : key.url;
    try {
      if (new URL(url).pathname.endsWith('/gd_assets.json')) { manifestKey = key; break; }
    } catch (e) { /* ignore */ }
  }
  if (!manifestKey) return false;

  let manifest = null;
  try {
    const response = await cache.match(manifestKey);
    manifest = response ? await response.json() : null;
  } catch (e) { return false; }
  if (!manifest || !manifest.data || !Array.isArray(manifest.data.chunks) ||
      !manifest.data.chunks.length) {
    return false;
  }

  const base = typeof manifestKey === 'string'
    ? new URL(manifestKey, self.location.href).href
    : manifestKey.url;
  const required = [];
  function add(relative) {
    if (!relative) return;
    try { required.push(new URL(relative, base).href); } catch (e) { /* ignore */ }
  }
  if (manifest.wasm) add(manifest.wasm.url);
  if (manifest.loader) add(manifest.loader.url);
  for (const chunk of manifest.data.chunks) add(chunk.url);
  if (!required.length) return false;

  for (const url of required) {
    if (!entries.has(normalizeKey(url))) return false;
  }
  return true;
}

function noticeResponse(kind) {
  const assetsMissing = kind === 'assets';
  const heading = assetsMissing
    ? 'The game files are not fully downloaded yet'
    : 'The game page is not available offline yet';
  const detail = assetsMissing
    ? 'This device has only part of the game. Connect to the internet, open the game and let it finish loading once; after that it will start without a connection.'
    : 'Open the game once while connected to the internet and let it finish loading. The page and the game files are then kept for offline play.';
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex">' +
    '<title>Geometry Dash Webport — offline</title></head>' +
    '<body data-gd-offline="' + kind + '" style="margin:0;background:#000;color:#ddd;' +
    'font:16px/1.6 system-ui,sans-serif;padding:24px">' +
    '<main style="max-width:34rem;margin:10vh auto">' +
    '<h1 style="font-size:20px;color:#fff">Geometry Dash Webport</h1>' +
    '<p><strong>' + heading + '</strong></p>' +
    '<p>' + detail + '</p>' +
    '<p style="color:#999">Online levels, new songs and updates still need an Internet connection.</p>' +
    '<p><button type="button" onclick="location.reload()" ' +
    'style="font:16px monospace;padding:10px 14px;cursor:pointer">Retry</button></p>' +
    '</main></body></html>';
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-GD-Offline-Notice': kind
    }
  });
}

async function offlineResponse() {
  const shell = await findReadyShellCache();
  if (!shell) return noticeResponse('shell');

  if (!(await gameAssetsComplete())) {
    /* Shell is present but the game cannot boot: say so instead of hanging. */
    return noticeResponse('assets');
  }

  /* If both sides advertise a build and they disagree, the cached page would
     ask for chunks this asset cache does not have. Prefer the explicit notice
     over a loader that fails on a build mismatch. */
  const shellBuildId = await shellBuild(shell);
  const assets = await assetReadyInfo();
  if (shellBuildId && assets.build && shellBuildId !== assets.build) {
    return noticeResponse('assets');
  }

  try {
    const page = (await shell.match('/')) || (await shell.match('/index.html'));
    if (page) return page;
  } catch (e) { /* fall through to the notice */ }
  return noticeResponse('assets');
}

/* Copy a successful navigation response into the current shell cache under
 * both core keys. The same page answers "/" and "/index.html"; writing both
 * keeps the cache usable no matter which URL the browser reopens. */
async function storeShell(response, buildId) {
  let cache;
  try { cache = await caches.open(CACHE); } catch (e) { return false; }
  let ok = true;
  for (const url of CORE) {
    if (!(await cachePut(cache, coreUrl(url), response.clone()))) ok = false;
  }
  if (!ok || !(await corePresent(cache))) return false;
  await markShellReady(cache, buildId);
  return true;
}

async function handleNavigation(request) {
  try {
    /* Rebuild from the URL because browser navigation Requests cannot be
       passed to the Request constructor. Tests (Node) supply a plain object. */
    const networkRequest = new Request(request.url, {
      cache: 'no-cache',
      credentials: 'same-origin',
      redirect: 'follow'
    });
    const response = await withTimeout(fetch(networkRequest), NAV_TIMEOUT_MS);
    if (response && response.ok) {
      try {
        const buildId = await responseBuildId(response);
        const ready = await storeShell(response.clone(), buildId);
        if (ready) await removeOlderShellCaches({ keepReady: false });
      } catch (e) { /* caching must never break the page */ }
      return response;
    }
  } catch (e) { /* offline or timed out: use the cache */ }
  return offlineResponse();
}

async function handleShellRequest(request) {
  try {
    if (await caches.has(CACHE)) {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
    }
  } catch (e) { /* ignore */ }

  try {
    const networkRequest = new Request(request.url, { cache: 'no-cache' });
    const response = await withTimeout(fetch(networkRequest), NAV_TIMEOUT_MS);
    if (response && response.ok) {
      try {
        const buildId = await responseBuildId(response);
        const ready = await storeShell(response.clone(), buildId);
        if (ready) await removeOlderShellCaches({ keepReady: false });
      } catch (e) { /* ignore */ }
      return response;
    }
    if (response) return response;
  } catch (e) { /* fall back below */ }

  const shell = await findReadyShellCache();
  if (shell) {
    try {
      const hit = await shell.match(request);
      if (hit) return hit;
    } catch (e) { /* ignore */ }
  }
  /* These paths only ever serve the HTML page, so an explicit notice beats an
     empty 504 for a non-navigation request offline. */
  return noticeResponse('shell');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'GET') return;

  let url;
  try { url = new URL(request.url); } catch (e) { return; }

  /* Cross-origin (including every CDN-hosted game chunk) and non-core
     same-origin requests are deliberately left to the network. */
  if (url.origin !== self.location.origin) return;
  if (url.pathname !== '/' && url.pathname !== '/index.html') return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }
  event.respondWith(handleShellRequest(request));
});

/* The page loader tells us when gdwasm-assets became complete. If the shell
 * was installed while offline, this is the chance to fill it in without
 * waiting for the next navigation. */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'gd-assets-ready') return;
  const task = (async () => {
    try {
      if (await currentCacheReady()) return;
      if (!(await prefillShellCache())) return;
      await removeOlderShellCaches({ keepReady: false });
    } catch (e) { /* ignore */ }
  })();
  if (typeof event.waitUntil === 'function') event.waitUntil(task);
});
