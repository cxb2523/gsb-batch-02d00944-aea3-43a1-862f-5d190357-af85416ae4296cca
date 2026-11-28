// Reproducible local verification for the calibration session behaviour.
//
//   npm i playwright-core          (once, anywhere NODE_PATH / PLAYWRIGHT_CORE points at)
//   node tools/verify-calibration.mjs
//
// The script serves the repo itself, finds a Chromium build in the Playwright
// cache, drives the real game and asserts the calibration lifecycle.
//
// Optional env:
//   CHROME_PATH  full path to a Chromium/Chrome executable
//   PORT         local port for the temporary static server (default 8123)
'use strict';

// ESM `import` ignores NODE_PATH, so resolve through createRequire (honours `paths`).
async function loadPlaywright() {
  const { createRequire } = await import('node:module');
  const { join } = await import('node:path');
  const req = createRequire(new URL(import.meta.url));
  const dirs = [];
  if (process.env.PLAYWRIGHT_CORE) dirs.push(process.env.PLAYWRIGHT_CORE);
  for (const p of (process.env.NODE_PATH || '').split(/[;:]/)) if (p.trim()) dirs.push(p.trim());
  const resolveIn = paths => {
    try { return req.resolve('playwright-core', { paths }); } catch (e) { return null; }
  };
  let entry = resolveIn();
  for (const dir of dirs) {
    if (entry) break;
    entry = resolveIn([dir]);
    if (!entry) {
      try { entry = req.resolve(join(dir, 'playwright-core')); } catch (e) {}
    }
  }
  return entry ? req(entry) : null;
}

const pw = await loadPlaywright();
if (!pw) {
  console.error('This check needs playwright-core:\n' +
    '  npm i playwright-core\n' +
    'then re-run, or set PLAYWRIGHT_CORE / NODE_PATH to that node_modules directory.');
  process.exit(2);
}

const fs = await import('node:fs');
const http = await import('node:http');
const path = await import('node:path');
const { fileURLToPath } = await import('node:url');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8123);

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const caches = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'),
    path.join(process.env.HOME || '', '.cache', 'ms-playwright'),
  ].filter(Boolean);
  // Some setups redirect LOCALAPPDATA/HOME (sandboxes, CI); also probe the
  // real per-user Playwright cache on Windows.
  if (process.platform === 'win32') {
    const systemDrive = (process.env.SystemDrive || 'C:') + path.sep;
    for (const usersDir of [path.join(systemDrive, 'Users')]) {
      try {
        for (const u of fs.readdirSync(usersDir)) {
          caches.push(path.join(usersDir, u, 'AppData', 'Local', 'ms-playwright'));
        }
      } catch (e) {}
    }
  }
  for (const base of caches) {
    let dirs = [];
    try { dirs = fs.readdirSync(base); } catch (e) { continue; }
    for (const d of dirs.filter(d => d.startsWith('chromium-')).sort().reverse()) {
      for (const rel of [
        ['chrome-win64', 'chrome.exe'], ['chrome-win', 'chrome.exe'],
        ['chrome-linux', 'chrome'], ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
      ]) {
        const p = path.join(base, d, ...rel);
        if (fs.existsSync(p)) return p;
      }
    }
    for (const d of dirs.filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse()) {
      for (const rel of [
        ['chrome-win64', 'headless_shell.exe'], ['chrome-win', 'headless_shell.exe'],
        ['chrome-linux', 'headless_shell'],
      ]) {
        const p = path.join(base, d, ...rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null; // let Playwright use its default
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const file = path.join(ROOT, url === '/' ? 'index.html' : url);
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(PORT, '127.0.0.1', resolve);
});

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures++;
}

const browser = await pw.chromium.launch({ executablePath: findChrome() || undefined, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
await page.goto(`http://127.0.0.1:${PORT}/index.html`);
await page.waitForTimeout(300);

const key = code => page.evaluate(c =>
  window.dispatchEvent(new KeyboardEvent('keydown', { code: c, bubbles: true })), code);
const snap = () => page.evaluate(() => ({
  state: G.state,
  active: Calib.active,
  corners: Calib.corners,
  custom: Calib.custom,
  transform: document.getElementById('stage').style.transform,
  handles: Calib.handleEls.map(e => e.style.display),
  arenaCalib: ArenaStore.current.calib,
  playerX: G.players.map(p => Math.round(p.x)),
}));
const dragHandle = (i, toX, toY) => page.evaluate(({ i, toX, toY }) => {
  const el = Calib.handleEls[i];
  const r = el.getBoundingClientRect();
  const fromX = r.x + 9, fromY = r.y + 9;
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: fromX, clientY: fromY, pointerId: 3 }));
  for (let s = 1; s <= 4; s++) {
    el.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerId: 3,
      clientX: fromX + (toX - fromX) * s / 4,
      clientY: fromY + (toY - fromY) * s / 4,
    }));
  }
  el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 3 }));
  return { corners: Calib.corners, transform: document.getElementById('stage').style.transform };
}, { i, toX, toY });

try {
  // 1. Title → editor, pin a non-rectangular wall.
  check('starts on title', (await snap()).state === 'title');
  await key('Enter'); await page.waitForTimeout(80);
  check('Enter opens editor', (await snap()).state === 'edit');
  await key('KeyC'); await page.waitForTimeout(50);
  check('C opens calibration in editor', (await snap()).active);
  const dragged = await dragHandle(1, 1150, 70);
  const pinned = dragged.corners;
  const warpedTransform = dragged.transform;
  check('editor drag warps the stage',
    warpedTransform !== '' && Math.abs(pinned[1][0] - 1150) < 30 && Math.abs(pinned[1][1] - 70) < 30);

  // 2. Enter (and the ▶ Fight button) must not start a match while the layer is open.
  await key('Enter'); await page.waitForTimeout(80);
  check('Enter is ignored while calibrating', (await snap()).state === 'edit');
  await page.evaluate(() => document.getElementById('btnPlay').click());
  await page.waitForTimeout(80);
  check('▶ Fight is ignored while calibrating', (await snap()).state === 'edit');

  // 3. Enter the match: warp persists, overlay closes.
  await key('KeyC'); await page.waitForTimeout(50);
  await key('Enter'); await page.waitForTimeout(300);
  let s = await snap();
  check('match starts', s.state === 'play');
  check('overlay closes on match start', !s.active && s.handles.every(d => d === 'none'));
  check('warp persists in play', s.transform === warpedTransform);
  check('corners persist in play', JSON.stringify(s.corners) === JSON.stringify(pinned));

  // 4. C in play opens a live overlay; match is paused.
  await page.waitForTimeout(1200); // let the countdown finish
  await key('KeyC'); await page.waitForTimeout(50);
  s = await snap();
  check('C opens calibration in play', s.active && s.state === 'play');
  await page.evaluate(() => { Input.keys.add('KeyA'); Input.keys.add('KeyW'); Input.keys.add('KeyF'); });
  const frozenA = await page.evaluate(() => ({
    x: G.players.map(p => p.x), y: G.players.map(p => p.y),
    bullets: Weapons.bullets.length, crates: Weapons.crates.length, t: G.round.t,
  }));
  await page.waitForTimeout(450);
  const frozenB = await page.evaluate(() => ({
    x: G.players.map(p => p.x), y: G.players.map(p => p.y),
    bullets: Weapons.bullets.length, crates: Weapons.crates.length, t: G.round.t,
  }));
  await page.evaluate(() => Input.keys.clear());
  check('match is frozen while calibrating', JSON.stringify(frozenA) === JSON.stringify(frozenB));

  const weaponBefore = await page.evaluate(() => {
    const p = G.players[0];
    Weapons.crates.push({ x: p.x, y: p.y, vy: 0, r: 12, landed: true, weapon: 'uzi', life: 20 });
    return p.weapon;
  });
  await page.waitForTimeout(250);
  check('no weapon pickup while calibrating',
    weaponBefore === null && (await page.evaluate(() => G.players[0].weapon)) === null);

  // 5. Live corner drag in play updates the stage immediately.
  const liveDrag = await dragHandle(2, 1080, 640);
  s = await snap();
  check('live drag changes the warp in play', liveDrag.transform !== warpedTransform);
  check('live drag keeps play state', s.state === 'play' && s.active);
  const liveCorners = s.corners;
  const liveTransform = s.transform;

  // 6. Enter still does not restart the match behind the overlay.
  const roundBefore = await page.evaluate(() => G.round.num);
  await key('Enter'); await page.waitForTimeout(80);
  check('Enter ignored during play-time calibration',
    (await page.evaluate(() => G.round.num)) === roundBefore && (await snap()).state === 'play');

  // 7. Esc closes only the overlay; play + warp + corners stay.
  await key('Escape'); await page.waitForTimeout(80);
  s = await snap();
  check('Esc closes overlay without leaving play', s.state === 'play' && !s.active);
  check('Esc keeps corners and warp',
    JSON.stringify(s.corners) === JSON.stringify(liveCorners) && s.transform === liveTransform);

  // 8. Input resumes after closing.
  const xBefore = (await snap()).playerX;
  await page.evaluate(() => Input.keys.add('KeyA'));
  await page.waitForTimeout(350);
  const xAfter = (await snap()).playerX;
  await page.evaluate(() => Input.keys.clear());
  check('input resumes after closing overlay', Math.abs(xAfter[0] - xBefore[0]) > 2);
  check('weapon pickup resumes after closing',
    (await page.evaluate(() => G.players[0].weapon)) === 'uzi');

  // 9. Esc back to the editor: calibration overlay is visible again, corners intact.
  await key('Escape'); await page.waitForTimeout(100);
  s = await snap();
  check('Esc from play returns to editor', s.state === 'edit');
  check('editor shows the calibration overlay again', s.active && s.handles.every(d => d === 'block'));
  check('corners survive the round trip', JSON.stringify(s.corners) === JSON.stringify(liveCorners));

  // 9b. The clickable toolbar button also refuses a match behind the layer.
  await page.evaluate(() => document.getElementById('btnPlay').click());
  await page.waitForTimeout(80);
  check('▶ Fight from restored editor layer stays in edit', (await snap()).state === 'edit');

  // 10. Gamepad Start must not start a match behind an open overlay.
  await page.evaluate(() => {
    navigator.getGamepads = () => [{
      connected: true, index: 0, axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 9, value: i === 9 ? 1 : 0 })),
    }];
  });
  await page.waitForTimeout(150);
  check('gamepad Start ignored while calibrating', (await page.evaluate(() => G.state)) === 'edit');

  // 10b. Once the transient "can't fight" toast expires, the hint falls back
  // to the calibration prompt rather than a stale editor hint.
  await page.waitForTimeout(1700);
  check('hint shows the calibration prompt', /corners/i.test(await page.evaluate(() => document.getElementById('hint').textContent)));

  // 11. Starting a fresh match clears the transient overlay, keeps the pin.
  await page.evaluate(() => G.startMatch());
  await page.waitForTimeout(80);
  s = await snap();
  check('new match closes the overlay', s.state === 'play' && !s.active);
  check('new match keeps the pin',
    JSON.stringify(s.corners) === JSON.stringify(liveCorners) && s.transform === liveTransform);

  // 12. The title clears transient state too.
  await page.evaluate(() => { Calib.setActive(true); G.setState('title'); });
  await page.waitForTimeout(60);
  check('title clears the overlay', !(await snap()).active);

  // 13. Reload restores the pin from the arena payload.
  await page.evaluate(() => location.reload());
  await page.waitForTimeout(500);
  s = await snap();
  check('reload restores the pin',
    JSON.stringify(s.corners) === JSON.stringify(liveCorners) && s.transform === liveTransform);
  check('reload restores calibration state', s.state === 'title' && !s.active && !!s.arenaCalib);

  check('no uncaught page errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll calibration checks passed');
process.exit(failures ? 1 : 0);
