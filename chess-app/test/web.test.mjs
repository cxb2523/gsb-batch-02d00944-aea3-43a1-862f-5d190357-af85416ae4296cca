// DOM-shim tests for web/board.js — drag-and-drop, click-click moves,
// status wording, control guards, draw-offer UI, history review, SVG piece
// rendering, captured-piece chips, clocks and the time-control dropdown, and
// the agent accent/title.
// No server needed: fetch/EventSource are stubbed, so this suite is safe
// to run concurrently with the API/CLI/ctl suites.
//   node --test chess-app/test/web.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ------------------------------------------------------------ tiny DOM shim
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.classSet = new Set();
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.parent = null;
    this.scrollTop = 0;
    this.scrollHeight = 0;
  }
  get classList() {
    const s = this.classSet;
    return {
      add: (...c) => c.forEach((x) => s.add(x)),
      remove: (...c) => c.forEach((x) => s.delete(x)),
      contains: (c) => s.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !s.has(c) : !!force;
        if (on) s.add(c); else s.delete(c);
        return on;
      },
    };
  }
  setAttribute(k, v) { this.attrs = this.attrs || {}; this.attrs[k] = String(v); }
  getAttribute(k) { return (this.attrs || {})[k] ?? null; }
  removeAttribute(k) { if (this.attrs) delete this.attrs[k]; }
  set className(v) { this.classSet = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classSet].join(' '); }
  set innerHTML(_) { this.children.forEach((c) => { c.parent = null; }); this.children = []; }
  get innerHTML() { return ''; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((x) => x !== this); this.parent = null; } }
  addEventListener(t, fn, cap) { (this.listeners[t] = this.listeners[t] || []).push({ fn, cap: !!cap }); }
  removeEventListener(t, fn) { if (this.listeners[t]) this.listeners[t] = this.listeners[t].filter((l) => l.fn !== fn); }
  getBoundingClientRect() { return { width: 64, height: 64, left: 0, top: 0 }; }
  scrollIntoView() {}
  matches(sel) { return matchesSimple(this, sel); }
  closest(sel) { let e = this; while (e) { if (matchesSimple(e, sel)) return e; e = e.parent; } return null; }
  querySelector(sel) {
    const parts = sel.trim().split(/\s+/);
    const walk = (el) => {
      for (const c of el.children) {
        if (matchesSimple(c, parts[parts.length - 1]) && ancestorsMatch(c, parts, this)) return c;
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(this);
  }
}
function matchesSimple(el, part) {
  if (!(el instanceof El)) return false;
  const attr = part.match(/\[data-square(?:="([^"]+)")?\]/);
  if (attr && attr[1] !== undefined && el.dataset.square !== attr[1]) return false;
  if (attr && attr[1] === undefined && !('square' in el.dataset)) return false;
  for (const c of part.match(/\.[\w-]+/g) || []) if (!el.classSet.has(c.slice(1))) return false;
  return true;
}
function ancestorsMatch(el, parts, scope) {
  let i = parts.length - 2;
  let e = el.parent;
  while (i >= 0 && e && e !== scope.parent) {
    if (matchesSimple(e, parts[i])) i--;
    e = e.parent;
  }
  return i < 0;
}

// ------------------------------------------------------- board.js bootstrap
const BOARD_SRC = fs.readFileSync(path.join(ROOT, 'web', 'board.js'), 'utf8');
const VENDOR_URL = pathToFileURL(path.join(ROOT, 'web', 'vendor', 'chess.js')).href;

// documentElement stand-in: board.js sets the --accent custom property on it.
function makeRoot() {
  const rootEl = new El('html');
  rootEl.style.setProperty = (k, v) => { rootEl.style[k] = v; };
  return rootEl;
}

async function boot(initialState, { confirmAnswer = true } = {}) {
  const byId = {};
  const body = new El('body');
  const root = makeRoot();
  let hover = null;
  const docListeners = {};
  const doc = {
    body,
    documentElement: root,
    // IDs are created lazily so the shim keeps working as index.html grows.
    getElementById: (id) => byId[id] || (byId[id] = new El('div')),
    createElement: (t) => new El(t),
    addEventListener: (t, fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
    elementFromPoint: () => hover,
  };
  const winListeners = {};
  const win = {
    addEventListener: (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { if (winListeners[t]) winListeners[t] = winListeners[t].filter((f) => f !== fn); },
  };
  const posts = [];
  let state = initialState;
  const fetchStub = async (url, opts) => {
    if (opts && opts.method === 'POST') {
      posts.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => state };
  };
  const esInstances = [];
  class ES { constructor() { esInstances.push(this); setTimeout(() => this.onopen && this.onopen(), 0); } close() {} }

  const src = BOARD_SRC.replace("import('./vendor/chess.js')", `import(${JSON.stringify(VENDOR_URL)})`);
  // board.js registers real background timers at module scope (the 5s nudge
  // clock, the 2s poll fallback). Hand it unref'd timers so they still fire
  // during the test but never keep Node's event loop alive — otherwise
  // `node --test` hangs after this suite instead of exiting.
  const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t; };
  const setIntervalU = (fn, ms, ...a) => unref(setInterval(fn, ms, ...a));
  const setTimeoutU = (fn, ms, ...a) => unref(setTimeout(fn, ms, ...a));
  const run = new Function(
    'document', 'window', 'fetch', 'EventSource', 'confirm',
    'setInterval', 'setTimeout', 'clearInterval', 'clearTimeout', src,
  );
  run(doc, win, fetchStub, ES, () => confirmAnswer,
    setIntervalU, setTimeoutU, clearInterval, clearTimeout);
  await new Promise((r) => setTimeout(r, 80)); // let boot fetch + vendor import settle

  return {
    byId, body, posts, root,
    setHover: (el) => { hover = el; },
    cell: (sq) => byId.board.querySelector(`[data-square="${sq}"]`),
    pointerDown(cell, x, y) {
      for (const l of cell.listeners.pointerdown || []) {
        l.fn({ pointerType: 'mouse', button: 0, clientX: x, clientY: y, preventDefault() {} });
      }
    },
    pointerMove(x, y) { for (const f of winListeners.pointermove || []) f({ clientX: x, clientY: y, preventDefault() {} }); },
    pointerUp(x, y) { for (const f of [...(winListeners.pointerup || [])]) f({ clientX: x, clientY: y }); },
    click(cell) {
      let stopped = false;
      const ev = { stopPropagation() { stopped = true; }, target: cell };
      for (const l of byId.board.listeners.click || []) if (l.cap) l.fn(ev);
      if (!stopped) for (const l of cell.listeners.click || []) if (!l.cap) l.fn(ev);
    },
    clickButton(id) { for (const l of byId[id].listeners.click || []) l.fn({}); },
    keydown(key) {
      for (const f of docListeners.keydown || []) f({ key, target: null, preventDefault() {} });
    },
    setState(next) { state = next; },
    // Deliver a state snapshot the way the server does, over the SSE stream.
    push(snap) { state = snap; for (const es of esInstances) es.onmessage && es.onmessage({ data: JSON.stringify(snap) }); },
    // Re-run the stream-open refresh: exactly the fetchState() path the 2s
    // poll fallback uses, so tests can exercise a polling refresh through the
    // same applyState() code.
    refresh() { for (const es of esInstances) es.onopen && es.onopen(); },
    fireChange(id) { for (const l of byId[id].listeners.change || []) l.fn({}); },
    settle: () => new Promise((r) => setTimeout(r, 30)),
  };
}

const AFTER_E4_E5 = {
  fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
  turn: 'w', claudeColor: 'b', awaitingClaude: false, status: 'playing',
  gameOver: false, resignedBy: null, drawOfferBy: null, drawAgreed: false,
  lastMove: { from: 'e7', to: 'e5', san: 'e5' }, history: ['e4', 'e5'],
};

const FOOLS_MATE = {
  fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3',
  turn: 'w', claudeColor: 'b', awaitingClaude: false, status: 'checkmate',
  gameOver: true, resignedBy: null, drawOfferBy: null, drawAgreed: false,
  lastMove: { from: 'd8', to: 'h4', san: 'Qh4#' }, history: ['f3', 'e5', 'g4', 'Qh4#'],
};

// 1.e4 d5 2.exd5 — white (the human here) is a pawn up.
const AFTER_EXD5 = {
  fen: 'rnbqkbnr/ppp1pppp/8/3P4/8/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2',
  turn: 'b', claudeColor: 'b', awaitingClaude: true, status: 'playing',
  gameOver: false, resignedBy: null, drawOfferBy: null, drawAgreed: false,
  lastMove: { from: 'e4', to: 'd5', san: 'exd5' }, history: ['e4', 'd5', 'exd5'],
};

// ---------------------------------------------------------------- moving

test('drag a legal move posts UCI and cleans up', async () => {
  const t = await boot(AFTER_E4_E5);
  const g1 = t.cell('g1');
  const f3 = t.cell('f3');
  assert.ok(g1 && f3, 'board cells rendered');
  t.pointerDown(g1, 100, 100);
  t.setHover(f3);
  t.pointerMove(140, 60); // past threshold — ghost appears
  const ghost = t.body.children.find((c) => c.classSet.has('drag-ghost'));
  assert.ok(ghost, 'ghost created on drag');
  assert.equal(ghost.tagName, 'IMG');
  assert.match(String(ghost.src), /pieces\/cburnett\/wN\.svg$/);
  assert.ok(t.byId.board.querySelector('.piece.drag-source'), 'origin piece dimmed');
  assert.ok(t.byId.board.querySelector('.square.drop-target'), 'drop target highlighted');
  t.pointerUp(140, 60);
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/move' && p.body.move === 'g1f3'),
    `legal drag POSTs uci move, got ${JSON.stringify(t.posts)}`);
  assert.ok(!t.body.children.some((c) => c.classSet.has('drag-ghost')), 'ghost removed after drop');
  assert.ok(!t.byId.board.querySelector('.square.drop-target'), 'drop highlight cleared');
});

test('drag to an illegal square does not post', async () => {
  const t = await boot(AFTER_E4_E5);
  t.pointerDown(t.cell('g1'), 100, 100);
  t.setHover(t.cell('g4'));
  t.pointerMove(160, 40);
  t.pointerUp(160, 40);
  await t.settle();
  assert.equal(t.posts.length, 0, `no POST expected, got ${JSON.stringify(t.posts)}`);
  assert.ok(!t.byId.board.querySelector('.piece.drag-source'), 'drag state cleaned up');
});

test('sub-threshold press stays a click; click-click move posts', async () => {
  const t = await boot(AFTER_E4_E5);
  const d2 = t.cell('d2');
  t.pointerDown(d2, 100, 100);
  t.pointerUp(101, 101); // < threshold — click handler takes it
  t.click(d2);
  await t.settle();
  assert.ok(t.cell('d2').classSet.has('selected'), 'square selected via click');
  assert.equal(t.posts.length, 0, 'no POST from bare selection');
  t.click(t.cell('d4'));
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/move' && p.body.move === 'd2d4'),
    'click-click move POSTs');
});

test('click on a non-target square deselects without posting', async () => {
  const t = await boot(AFTER_E4_E5);
  t.click(t.cell('g1'));
  await t.settle();
  assert.ok(t.cell('g1').classSet.has('selected'));
  t.click(t.cell('g4')); // knight cannot reach g4
  await t.settle();
  assert.equal(t.posts.length, 0, 'illegal click-click never round-trips');
  assert.ok(!t.cell('g1').classSet.has('selected'), 'selection cleared');
});

test('last move squares are highlighted', async () => {
  const t = await boot(AFTER_E4_E5);
  assert.ok(t.cell('e7').classSet.has('last-move'));
  assert.ok(t.cell('e5').classSet.has('last-move'));
});

test('square colors follow chess parity', async () => {
  const t = await boot(AFTER_E4_E5);
  assert.ok(t.cell('a1').classSet.has('dark'), 'a1 is a dark square');
  assert.ok(t.cell('h1').classSet.has('light'), 'h1 is a light square');
  assert.ok(t.cell('a8').classSet.has('light'), 'a8 is a light square');
  assert.ok(t.cell('e4').classSet.has('light'), 'e4 is a light square');
  assert.ok(t.cell('d4').classSet.has('dark'), 'd4 is a dark square');
});

// ---------------------------------------------------------------- rendering

test('pieces render as cburnett SVG images, not glyph text', async () => {
  const t = await boot(AFTER_E4_E5);
  const king = t.cell('e1').querySelector('.piece');
  assert.ok(king, 'piece element on e1');
  assert.equal(king.tagName, 'IMG');
  assert.match(String(king.src), /pieces\/cburnett\/wK\.svg$/);
  assert.ok(king.classSet.has('white'));
  assert.equal(king.textContent, '', 'no glyph text');
  const pawn = t.cell('e5').querySelector('.piece');
  assert.match(String(pawn.src), /pieces\/cburnett\/bP\.svg$/);
});

test('captured pieces render as minis on a chip with the material lead', async () => {
  const t = await boot(AFTER_EXD5);
  // Top bar = pieces I captured (opponent-colored minis), bottom bar = pieces
  // the opponent captured — matching the aria-labels in index.html.
  const chip = t.byId['captured-top'].querySelector('.captured-chip');
  assert.ok(chip, 'chip rendered above the board for my captures');
  const mini = chip.querySelector('.captured-piece');
  assert.ok(mini, 'captured mini inside the chip');
  assert.equal(mini.tagName, 'IMG');
  assert.match(String(mini.src), /pieces\/cburnett\/bP\.svg$/);
  const lead = t.byId['captured-top'].querySelector('.material-lead');
  assert.ok(lead && lead.textContent === '+1', 'material lead follows the side ahead');
  assert.ok(!t.byId['captured-bottom'].querySelector('.captured-chip'),
    'no chip when that side has captured nothing');
});

test('accent variable and title follow the announced agent', async () => {
  const codex = await boot({ ...AFTER_E4_E5, agent: 'codex' });
  assert.equal(codex.root.style['--accent'], '#10a37f');
  const claude = await boot({ ...AFTER_E4_E5, agent: 'claude' });
  assert.equal(claude.root.style['--accent'], '#d97757');
  const gemini = await boot({ ...AFTER_E4_E5, agent: 'gemini' });
  assert.equal(gemini.root.style['--accent'], '#4285f4');
  const stranger = await boot({ ...AFTER_E4_E5, agent: 'somebot' });
  assert.equal(stranger.root.style['--accent'], '#8a8a8a', 'unknown agent gets the neutral accent');
  const proto = await boot({ ...AFTER_E4_E5, agent: 'constructor' });
  assert.equal(proto.root.style['--accent'], '#8a8a8a',
    'inherited object keys must not resolve to an accent');
  const unknown = await boot(AFTER_E4_E5);
  assert.equal(unknown.root.style['--accent'], '#8a8a8a');
});

test('sound toggle flips the muted class and aria-pressed', async () => {
  const t = await boot(AFTER_E4_E5);
  const btn = t.byId['sound-toggle'];
  assert.equal(btn.getAttribute('aria-pressed'), 'true', 'sounds on by default');
  assert.ok(!btn.classSet.has('muted'));
  assert.equal(btn.textContent, '', 'icon comes from markup, not glyph text');
  t.clickButton('sound-toggle');
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.ok(btn.classSet.has('muted'));
  t.clickButton('sound-toggle');
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.ok(!btn.classSet.has('muted'));
});

test('move list rows carry a move-number gutter', async () => {
  const t = await boot(AFTER_E4_E5);
  const row = t.byId.history.children[0];
  assert.ok(row, 'history row rendered');
  const no = row.querySelector('.move-no');
  assert.ok(no && no.textContent === '1.', 'gutter shows the move number');
  const first = row.querySelector('.move');
  assert.ok(first && first.textContent === 'e4', 'moves still render after the gutter');
});

// ---------------------------------------------------------------- status

test('checkmate wording — human mated sees Claude wins', async () => {
  const t = await boot(FOOLS_MATE);
  assert.equal(t.byId['status-bar'].textContent, 'Checkmate — Claude wins.');
});

test('checkmate wording — Claude mated sees you win', async () => {
  const t = await boot({ ...FOOLS_MATE, claudeColor: 'w' });
  assert.equal(t.byId['status-bar'].textContent, 'Checkmate — you win!');
});

test('stalemate and bare-draw wording', async () => {
  const t = await boot({ ...AFTER_E4_E5, status: 'stalemate', gameOver: true });
  assert.equal(t.byId['status-bar'].textContent, 'Draw — stalemate.');
  const d = await boot({ ...AFTER_E4_E5, status: 'draw', gameOver: true });
  assert.equal(d.byId['status-bar'].textContent, 'Draw.');
});

test('resignation wording names who resigned', async () => {
  const you = await boot({ ...AFTER_E4_E5, status: 'resigned', gameOver: true, resignedBy: 'w' });
  assert.equal(you.byId['status-bar'].textContent, 'Game over — you resigned. Claude wins.');
  const claude = await boot({ ...AFTER_E4_E5, status: 'resigned', gameOver: true, resignedBy: 'b' });
  assert.equal(claude.byId['status-bar'].textContent, 'Game over — Claude resigned. You win!');
});

// ----------------------------------------------------------------- clocks

// delayLeftMs is set to the full delay so local ticking cannot drain anything
// during the test — the per-move delay absorbs it, keeping the readings exact.
const CLOCK = (over = {}) => ({
  baseMs: 600000, delayMs: 5000, wMs: 512000, bMs: 488000,
  running: 'w', delayLeftMs: 5000, flaggedBy: null, ...over,
});

test('an untimed game shows no clocks', async () => {
  const t = await boot(AFTER_E4_E5);
  assert.equal(t.byId['clock-top'].hidden, true);
  assert.equal(t.byId['clock-bottom'].hidden, true);
});

test('clocks show both sides with only the running one lit', async () => {
  // claudeColor is 'b', so the human is white: bottom clock is white's.
  const t = await boot({ ...AFTER_E4_E5, clock: CLOCK() });
  assert.equal(t.byId['clock-bottom'].hidden, false);
  assert.equal(t.byId['clock-bottom'].textContent, '8:32');
  assert.equal(t.byId['clock-top'].textContent, '8:08');
  assert.match(t.byId['clock-bottom'].className, /\bactive\b/);
  assert.doesNotMatch(t.byId['clock-top'].className, /\bactive\b/);
});

test('a clock inside the last eighth goes to the emergency style', async () => {
  // 12.5% of ten minutes is 75s, clamped to the 60s ceiling.
  const t = await boot({ ...AFTER_E4_E5, clock: CLOCK({ wMs: 45000 }) });
  assert.equal(t.byId['clock-bottom'].textContent, '0:45');
  assert.match(t.byId['clock-bottom'].className, /\bemerg\b/);
  assert.doesNotMatch(t.byId['clock-top'].className, /\bemerg\b/);
});

test('tenths appear under ten seconds', async () => {
  const t = await boot({ ...AFTER_E4_E5, clock: CLOCK({ wMs: 9400 }) });
  assert.equal(t.byId['clock-bottom'].textContent, '9.4');
});

test('a fallen flag is struck through and not lit', async () => {
  const t = await boot({
    ...AFTER_E4_E5,
    status: 'timeout',
    gameOver: true,
    clock: CLOCK({ wMs: 0, running: null, flaggedBy: 'w' }),
  });
  assert.equal(t.byId['clock-bottom'].textContent, '0.0');
  assert.match(t.byId['clock-bottom'].className, /\bflagged\b/);
  assert.doesNotMatch(t.byId['clock-bottom'].className, /\bactive\b/);
  assert.doesNotMatch(t.byId['clock-bottom'].className, /\bemerg\b/);
});

test('timeout wording names who ran out', async () => {
  const lost = await boot({
    ...AFTER_E4_E5, status: 'timeout', gameOver: true,
    clock: CLOCK({ wMs: 0, running: null, flaggedBy: 'w' }),
  });
  assert.equal(lost.byId['status-bar'].textContent, 'Out of time — Claude wins.');
  const won = await boot({
    ...AFTER_E4_E5, status: 'timeout', gameOver: true,
    clock: CLOCK({ bMs: 0, running: null, flaggedBy: 'b' }),
  });
  assert.equal(won.byId['status-bar'].textContent, 'Claude ran out of time — you win!');
});

test('new game posts the chosen time control', async () => {
  const t = await boot(AFTER_E4_E5);
  t.byId['time-control'].value = 'classical';
  t.clickButton('new-white');
  await t.settle();
  const sent = t.posts.filter((p) => p.url === '/api/new').pop();
  assert.deepEqual(sent.body, { claudeColor: 'b', clock: 'classical' });

  t.byId['time-control'].value = ''; // untimed
  t.clickButton('new-black');
  await t.settle();
  const untimed = t.posts.filter((p) => p.url === '/api/new').pop();
  assert.deepEqual(untimed.body, { claudeColor: 'w', clock: null });
});

test('index.html hardcodes the clock options with Untimed first', () => {
  // The default is whatever option comes first — there is no script or saved
  // preference behind it, so untimed-by-default is a property of the markup.
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  const select = html.match(/<select id="time-control">([\s\S]*?)<\/select>/)[1];
  const options = [...select.matchAll(/<option value="([^"]*)">/g)].map((m) => m[1]);
  assert.deepEqual(options, ['', 'rapid', 'classical'], 'Untimed is the first option, so it is the default');
});

// --------------------------------------------- markup/script consistency
// The DOM shim above autovivifies ids — getElementById returns a fresh stub
// for anything — so a board.js lookup of an element deleted from index.html
// can never fail a shim test. These two tests check the REAL files against
// each other instead: they are what fails when someone hand-edits the UI and
// removes an element the script still uses (or leaves an orphan behind).

// Ids board.js reaches through a variable rather than a literal lookup
// (fillCapturedBar('captured-top'|'captured-bottom') → getElementById(id)).
const DYNAMIC_IDS = ['captured-top', 'captured-bottom'];
// Real markup no script needs to touch (the PGN download is a plain <a href>).
const MARKUP_ONLY_IDS = ['download-pgn'];

test('every id board.js looks up exists in index.html', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const lookedUp = [...BOARD_SRC.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  assert.ok(lookedUp.length >= 15,
    `sanity: board.js should have many literal getElementById calls, found ${lookedUp.length} — did the lookup style change?`);
  const missing = [...new Set([...lookedUp, ...DYNAMIC_IDS])].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [],
    `board.js looks up ids that index.html no longer has: ${missing.join(', ')}`);
});

test('every id in index.html is referenced by script, style, or markup', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'web', 'style.css'), 'utf8');
  const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const orphans = htmlIds.filter((id) =>
    !BOARD_SRC.includes(`'${id}'`) && !css.includes(`#${id}`)
    && !html.includes(`for="${id}"`) && !MARKUP_ONLY_IDS.includes(id));
  assert.deepEqual(orphans, [],
    `ids in index.html that nothing references (dead markup?): ${orphans.join(', ')}`);
});

test('the dropdown tracks the game on the board', async () => {
  // An untimed game must read Untimed…
  const untimed = await boot(AFTER_E4_E5);
  assert.equal(untimed.byId['time-control'].value, '');
  // …and a timed game must read as its own control, however it was started
  // (CLOCK() is the rapid base; the agent CLI produces exactly this state).
  const rapid = await boot({ ...AFTER_E4_E5, clock: CLOCK() });
  assert.equal(rapid.byId['time-control'].value, 'rapid');
  const classical = await boot({ ...AFTER_E4_E5, clock: CLOCK({ baseMs: 1800000 }) });
  assert.equal(classical.byId['time-control'].value, 'classical');
});

test("the user's next-game choice is not clobbered mid-game, resyncs at a new game", async () => {
  const t = await boot({ ...AFTER_E4_E5, clock: CLOCK() });
  assert.equal(t.byId['time-control'].value, 'rapid');
  t.byId['time-control'].value = 'classical';
  t.fireChange('time-control');
  // A mid-game frame (same game, one more move) must leave the choice alone.
  t.push({ ...AFTER_E4_E5, history: ['e4', 'e5', 'Nf3'], turn: 'b', clock: CLOCK() });
  assert.equal(t.byId['time-control'].value, 'classical');
  // A new game snaps the dropdown back to the truth of the board.
  t.push({ ...AFTER_E4_E5, history: [], lastMove: null, clock: null });
  assert.equal(t.byId['time-control'].value, '');
});

test('picking a pace before anyone has moved applies it right away', async () => {
  // The reported failure: fresh board, pick Rapid, nothing happens and no
  // button is obviously "start". A booted server already reports status
  // 'playing' with an empty history, so ply 0 has to be treated as setup.
  const t = await boot({ ...AFTER_E4_E5, history: [], lastMove: null, turn: 'w', clock: null });
  t.byId['time-control'].value = 'rapid';
  t.fireChange('time-control');
  await t.settle();
  const sent = t.posts.filter((p) => p.url === '/api/new').pop();
  assert.ok(sent, 'the pick posts a game at the chosen pace');
  assert.equal(sent.body.clock, 'rapid');
  // Colors must survive: setting a clock is not a request to swap sides.
  assert.equal(sent.body.claudeColor, 'b');
});

test('picking a pace once a move exists is held for the next game, not applied', async () => {
  const t = await boot(AFTER_E4_E5); // two moves played, untimed
  t.byId['time-control'].value = 'rapid';
  t.fireChange('time-control');
  await t.settle();
  assert.equal(t.posts.filter((p) => p.url === '/api/new').length, 0,
    'a game in progress keeps its clock — nothing is posted');
  // The held choice still rides the next explicit New.
  t.clickButton('new-white');
  await t.settle();
  assert.equal(t.posts.filter((p) => p.url === '/api/new').pop().body.clock, 'rapid');
});

test('in-check status and king highlight', async () => {
  // 1.f3 e5 2.g4 Qh4+ but with Ke2 escape available? Use a simple check: after
  // 1.e4 e5 2.Qh5 Nc6 3.Qxf7+ is mate-ish; instead use a known non-mate check.
  const t = await boot({
    ...AFTER_E4_E5,
    fen: 'rnb1kbnr/pppp1ppp/8/4p3/4PP1q/8/PPPP2PP/RNBQKBNR w KQkq - 1 3',
    status: 'check', history: ['e4', 'e5', 'f4', 'Qh4+'],
    lastMove: { from: 'd8', to: 'h4', san: 'Qh4+' },
  });
  assert.equal(t.byId['status-bar'].textContent, 'Your move — you are in check!');
  assert.ok(t.cell('e1').classSet.has('in-check'), 'checked king square highlighted');
});

// ---------------------------------------------------------------- controls

test('control buttons mirror server guards', async () => {
  const fresh = await boot({ ...AFTER_E4_E5, history: [], lastMove: null, fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' });
  assert.equal(fresh.byId.takeback.disabled, true, 'takeback disabled with empty history');
  const waiting = await boot({ ...AFTER_E4_E5, awaitingClaude: true, turn: 'b' });
  assert.equal(waiting.byId.takeback.disabled, true, 'takeback disabled while awaiting Claude');
  const over = await boot(FOOLS_MATE);
  assert.equal(over.byId.takeback.disabled, true, 'takeback disabled after game over');
  assert.equal(over.byId.resign.disabled, true, 'resign disabled after game over');
  assert.equal(over.byId['offer-draw'].disabled, true, 'offer-draw disabled after game over');
  const live = await boot(AFTER_E4_E5);
  assert.equal(live.byId.takeback.disabled, false);
  assert.equal(live.byId.resign.disabled, false);
  assert.equal(live.byId['offer-draw'].disabled, false);
});

test('takeback posts to /api/undo; resign confirms then posts', async () => {
  const t = await boot(AFTER_E4_E5);
  t.clickButton('takeback');
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/undo'));
  t.clickButton('resign');
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/resign' && p.body.by === 'human'));
});

test('resign is aborted when the confirm dialog is declined', async () => {
  const t = await boot(AFTER_E4_E5, { confirmAnswer: false });
  t.clickButton('resign');
  await t.settle();
  assert.ok(!t.posts.some((p) => p.url === '/api/resign'), 'no resign POST after cancel');
});

// ---------------------------------------------------------------- draw UI

test('offer-draw posts an offer and the sent-offer note appears', async () => {
  const t = await boot(AFTER_E4_E5);
  t.clickButton('offer-draw');
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/draw' && p.body.action === 'offer' && p.body.by === 'human'));
  const pending = await boot({ ...AFTER_E4_E5, drawOfferBy: 'w' });
  assert.match(pending.byId['status-bar'].textContent, /draw offer sent/);
  assert.equal(pending.byId['offer-draw'].disabled, true, 'no double offers');
  assert.equal(pending.byId['draw-banner'].hidden, true, 'own offer shows no banner');
});

test("Claude's pending offer shows the banner; accept/decline post", async () => {
  const t = await boot({ ...AFTER_E4_E5, drawOfferBy: 'b' });
  assert.equal(t.byId['draw-banner'].hidden, false, 'banner visible for claude offer');
  assert.equal(t.byId['offer-draw'].disabled, true);
  t.clickButton('draw-accept');
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/draw' && p.body.action === 'accept' && p.body.by === 'human'));
  t.clickButton('draw-decline');
  await t.settle();
  assert.ok(t.posts.some((p) => p.url === '/api/draw' && p.body.action === 'decline' && p.body.by === 'human'));
});

test('agreed draw wording and banner hidden after game over', async () => {
  const t = await boot({ ...AFTER_E4_E5, status: 'draw', gameOver: true, drawAgreed: true, drawOfferBy: 'b' });
  assert.equal(t.byId['status-bar'].textContent, 'Draw agreed.');
  assert.equal(t.byId['draw-banner'].hidden, true, 'banner suppressed once game is over');
});

// ------------------------------------------------------------ history review

test('arrow keys review past positions without posting', async () => {
  const t = await boot(AFTER_E4_E5);
  t.keydown('ArrowLeft');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 1 of 2/);
  // e5 not yet played at ply 1 — black pawn back home on e7.
  assert.ok(t.cell('e7').querySelector('.piece'), 'reviewed position shows earlier board');
  t.click(t.cell('e2'));
  t.click(t.cell('e3'));
  await t.settle();
  assert.equal(t.posts.length, 0, 'no POST while reviewing');
  t.keydown('End');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Your move/);
});

test('board click returns from review to live', async () => {
  const t = await boot(AFTER_E4_E5);
  t.keydown('Home');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 0 of 2/);
  t.click(t.cell('a1'));
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Your move/);
});

// --- review lifecycle: review is a state with a lifetime, not a momentary
// view that any push may tear down. The fixtures below give the live game a
// few plies so a push can extend the history while the user sits in review.

// 1.e4 e5 2.Nf3 Nc6 3.Bc4 Bc5 — six plies, white to move.
const AFTER_BC5 = {
  fen: 'r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4',
  turn: 'w', claudeColor: 'b', awaitingClaude: false, status: 'playing',
  gameOver: false, resignedBy: null, drawOfferBy: null, drawAgreed: false,
  lastMove: { from: 'f8', to: 'c5', san: 'Bc5' },
  history: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'],
};
// The same game plus 3...d4? (an illegal-looking but legal pawn push) — used
// as an SSE frame that extends the live history while reviewing.
const AFTER_BC5_D4 = {
  ...AFTER_BC5,
  fen: 'r1bqk1nr/pppp1ppp/2n5/2b1p3/2BPP3/5N2/PPP2PPP/RNBQK2R b KQkq - 0 4',
  turn: 'b', awaitingClaude: true,
  lastMove: { from: 'd2', to: 'd4', san: 'd4' },
  history: [...AFTER_BC5.history, 'd4'],
};

test('SSE push during review keeps the reviewed ply and selection', async () => {
  const t = await boot(AFTER_BC5);
  // Select a piece in the live game, then step into review: the selection
  // rides along so the reviewed board keeps showing it.
  t.click(t.cell('d2'));
  await t.settle();
  assert.ok(t.cell('d2').classSet.has('selected'));
  t.keydown('ArrowLeft');
  t.keydown('ArrowLeft'); // review ply 4 (after Nc6)
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 4 of 6/);
  assert.ok(t.cell('d2').classSet.has('selected'), 'selection survives entering review');

  t.push(AFTER_BC5_D4); // a live frame arrives mid-review
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 4 of 7/,
    'a push must not move the review cursor (only the live total grows)');
  // The board still shows ply 4: black bishop is home on f8, not c5 yet.
  assert.ok(t.cell('f8').querySelector('.piece'), 'reviewed board is the older position');
  assert.ok(!t.cell('c5').querySelector('.piece'), 'the pushed newer move is not shown');
  assert.ok(t.cell('d2').classSet.has('selected'), 'push must not clear the selection');

  t.push({ ...AFTER_BC5_D4, awaitingClaude: false });
  await t.settle();
  assert.ok(t.cell('d2').classSet.has('selected'), 'second push still keeps the selection');
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 4 of 7/);
  assert.equal(t.posts.length, 0, 'no move posted while reviewing');
});

test('polling refresh during review also keeps the cursor', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('ArrowLeft'); // ply 5
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 5 of 6/);
  t.setState(AFTER_BC5_D4);
  t.refresh(); // the stream-open/poll path, which calls fetchState()
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 5 of 7/,
    'a polling refresh updates the underlying data but not the reviewed ply');
});

test('End leaves review; only a live target does', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('Home');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 0 of 6/);
  t.keydown('ArrowRight');
  t.keydown('ArrowRight');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 2 of 6/);
  t.keydown('End');
  await t.settle();
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/,
    'End returns to the live position');
  // ArrowRight past the end is a no-op, not a stuck "review" state.
  t.keydown('ArrowRight');
  await t.settle();
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/);
});

test('review renders a read-only board: no click, drag, or promotion move posts', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('ArrowLeft');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 5 of 6/);
  assert.equal(t.byId.board.getAttribute('aria-readonly'), 'true',
    'board advertises read-only while reviewing');
  assert.ok(t.byId.board.classSet.has('reviewing'));

  // Click-click on two squares that would be a legal live move (e2/e4): the
  // first click leaves review, so nothing is posted from the past position.
  t.click(t.cell('e2'));
  await t.settle();
  assert.equal(t.posts.length, 0, 'click leaves review without posting');
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/);

  // Re-enter review, then try a drag: the board is read-only, so no ghost and
  // no POST.
  t.keydown('ArrowLeft');
  await t.settle();
  t.pointerDown(t.cell('g1'), 100, 100);
  t.setHover(t.cell('f3'));
  t.pointerMove(140, 60);
  assert.ok(!t.body.children.some((c) => c.classSet.has('drag-ghost')),
    'no drag ghost while reviewing');
  t.pointerUp(140, 60);
  await t.settle();
  assert.equal(t.posts.length, 0, 'drag during review never posts');
});

test('promotion dialog opened before review is dismissed, not sent', async () => {
  // Position where White's pawn on b7 can promote: 1.a4 h5 2.a5 h4 3.a6 h3
  // 4.axb7 hxg2 — white to move with promotions available.
  const PROMO = {
    fen: 'rnbqkbnr/pPppppp1/8/8/8/8/1PPPPPpP/RNBQKBNR w KQkq - 0 5',
    turn: 'w', claudeColor: 'b', awaitingClaude: false, status: 'playing',
    gameOver: false, resignedBy: null, drawOfferBy: null, drawAgreed: false,
    lastMove: { from: 'h2', to: 'g2', san: 'hxg2' },
    history: ['a4', 'h5', 'a5', 'h4', 'a6', 'h3', 'axb7', 'hxg2'],
  };
  const t = await boot(PROMO);
  t.click(t.cell('b7'));
  await t.settle();
  t.click(t.cell('c8')); // opens the promotion overlay and awaits a choice
  await t.settle();
  assert.equal(t.byId['promo-overlay'].hidden, false, 'promotion dialog is open');
  // Step back into review while the dialog waits; then resolve it via End.
  t.keydown('ArrowLeft');
  await t.settle();
  assert.equal(t.byId['promo-overlay'].hidden, true, 'review dismisses the dialog');
  await t.settle();
  assert.equal(t.posts.length, 0, 'no move posted for the abandoned promotion');
});

test('a push that shortens history below the cursor ends review on live', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('ArrowLeft'); // ply 5 of 6
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 5 of 6/);
  // Undo trims the history to 3 plies; the reviewed ply 5 no longer exists.
  const shorter = {
    ...AFTER_BC5,
    fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
    turn: 'b', awaitingClaude: true,
    history: ['e4', 'e5', 'Nf3'],
    lastMove: { from: 'g1', to: 'f3', san: 'Nf3' },
  };
  t.push(shorter);
  await t.settle();
  // Converges to the last legal ply, which is now the live position.
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/,
    'a cursor past the shortened history converges to live, never a phantom ply');
  assert.ok(t.cell('f3').querySelector('.piece'), 'board shows the shortened live position');
  assert.ok(t.cell('c6').querySelector('.piece') === null, 'Nc6 has not been played at this ply');
  assert.equal(t.byId.board.getAttribute('aria-readonly'), 'false', 'board is live again');
});

test('a history shrink above the cursor keeps reviewing the same ply', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('ArrowLeft');
  t.keydown('ArrowLeft');
  t.keydown('ArrowLeft');
  t.keydown('ArrowLeft'); // ply 2 of 6
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 2 of 6/);
  // Undo removes the last two plies: still more than the cursor, which must
  // stay exactly where it was, only the total shrinks.
  t.push({
    ...AFTER_BC5,
    fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
    turn: 'w',
    history: ['e4', 'e5', 'Nf3', 'Nc6'],
    lastMove: { from: 'b8', to: 'c6', san: 'Nc6' },
  });
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 2 of 4/,
    'a still-valid cursor is not moved by a shorter push');
  // Ply 2 is after 1.e4 e5: the e5 pawn is out, the e7 pawn is home.
  assert.ok(t.cell('e5').querySelector('.piece'), 'reviewed board still shows ply 2');
  assert.ok(!t.cell('e7').querySelector('.piece'), 'the reviewed position is behind the live one');
});

test('history shrinking to empty ends review on the live start position', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('Home');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 0 of 6/);
  // A new game arrives: empty history, start position.
  t.push({ ...AFTER_BC5, history: [], lastMove: null, turn: 'w',
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', awaitingClaude: false });
  await t.settle();
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/,
    'empty live history cannot leave the view in review');
  assert.ok(t.cell('e2').querySelector('.piece'), 'start position shown');
});

test('a failed local replay does not trap the view in read-only review', async () => {
  const t = await boot(AFTER_BC5);
  t.keydown('ArrowLeft');
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 5 of 6/);
  // A push whose SAN history cannot be replayed by local chess.js (the server
  // disagrees with the vendored build): replay is dropped to null.
  const corrupt = { ...AFTER_BC5, history: [...AFTER_BC5.history, 'NotAMove'] };
  t.push(corrupt);
  await t.settle();
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/,
    'a lost replay engine must fall back to the live view, not freeze');
  assert.equal(t.byId.board.getAttribute('aria-readonly'), 'false');
  // And the board is playable again (d2 still holds a pawn in this position).
  t.click(t.cell('d2'));
  await t.settle();
  assert.ok(t.cell('d2').classSet.has('selected'), 'board selectable after fallback');
});

test('clicking a move in the list enters review and the panel marks it', async () => {
  const t = await boot(AFTER_BC5);
  // Move list: row 0 = "1. e4 e5", so its first .move is ply 1.
  const row = t.byId.history.children[0];
  const firstMove = row.querySelector('.move');
  assert.ok(firstMove && firstMove.textContent === 'e4');
  for (const l of firstMove.listeners.click || []) l.fn({});
  await t.settle();
  assert.match(t.byId['status-bar'].textContent, /Reviewing move 1 of 6/);
  assert.ok(t.byId.history.classSet.has('reviewing'), 'list is flagged as a review');
  assert.match(t.byId['history-hint'].textContent, /Reviewing move 1 of 6/,
    'the move-list hint also reports the position');
  // Clicking the board returns to live and clears the review marking.
  t.click(t.cell('a1'));
  await t.settle();
  assert.doesNotMatch(t.byId['status-bar'].textContent, /Reviewing/);
  assert.ok(!t.byId.history.classSet.has('reviewing'));
  assert.match(t.byId['history-hint'].textContent, /Click a move/);
});

// ---------------------------------------------------------- SSE reconnection
// Fake timers and a scripted EventSource are injected as function parameters
// (they shadow the globals inside board.js), so backoff schedules can be
// advanced deterministically without real waiting or global monkey-patching.
async function bootNet() {
  const byId = {};
  const body = new El('body');
  const doc = {
    body,
    documentElement: makeRoot(),
    getElementById: (id) => byId[id] || (byId[id] = new El('div')),
    createElement: (t) => new El(t),
    addEventListener() {},
    elementFromPoint: () => null,
  };
  const win = { addEventListener() {}, removeEventListener() {} };

  let now = 0;
  const timers = [];
  let nextId = 1;
  const fakeSetTimeout = (fn, ms = 0) => { timers.push({ at: now + ms, fn, interval: null, id: nextId }); return nextId++; };
  const fakeSetInterval = (fn, ms) => { timers.push({ at: now + ms, fn, interval: ms, id: nextId }); return nextId++; };
  const fakeClear = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at;
      if (due.interval) due.at = now + due.interval;
      else timers.splice(timers.indexOf(due), 1);
      due.fn();
      await Promise.resolve(); await Promise.resolve(); // let fetch promises settle
    }
    now = end;
  }

  const net = { up: true, stateFetches: 0 };
  const fetchStub = async (url) => {
    if (!net.up) throw new Error('ECONNREFUSED');
    if (url === '/api/state') { net.stateFetches++; return { ok: true, json: async () => ({ ...AFTER_E4_E5 }) }; }
    return { ok: true, json: async () => ({}) };
  };

  const sources = [];
  class ScriptedES {
    static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
    constructor(url) { this.url = url; this.readyState = 0; sources.push(this); }
    close() { this.readyState = 2; }
    emitOpen() { this.readyState = 1; this.onopen && this.onopen(); }
    emitError(closed) { if (closed) this.readyState = 2; this.onerror && this.onerror(); }
    emitState() { this.onmessage && this.onmessage({ data: JSON.stringify(AFTER_E4_E5) }); }
  }

  // The vendor engine is not under test here; strip its dynamic import so the
  // boot is fully deterministic under the fake clock.
  const src = BOARD_SRC.replace(/import\('\.\/vendor\/chess\.js'\)[\s\S]*?\.catch\(\(\) => \{\}\);/, '');
  const run = new Function(
    'document', 'window', 'fetch', 'EventSource', 'confirm',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', src,
  );
  run(doc, win, fetchStub, ScriptedES, () => true,
    fakeSetTimeout, fakeSetInterval, fakeClear, fakeClear);
  await advance(1);

  // Count only the poll interval (2000ms). board.js also runs a permanent
  // module-scope nudge clock (setInterval 5000ms); it's always active and is
  // not what these SSE/polling assertions are measuring.
  const activeIntervals = () => timers.filter((t) => t.interval === 2000).length;
  return { sources, advance, activeIntervals, net, statusEl: byId['status-bar'] };
}

test('SSE drop while browser auto-retries starts polling; reopen stops it', async (t) => {
  const n = await bootNet();
  assert.equal(n.sources.length, 1, 'one EventSource on boot');
  n.sources[0].emitOpen();
  n.sources[0].emitState();
  await n.advance(1);
  assert.equal(n.statusEl.textContent, 'Your move');
  assert.equal(n.activeIntervals(), 0, 'no polling while the stream is open');
  // Stream drops but the browser keeps retrying (readyState CONNECTING):
  // we poll in the meantime and must NOT stack a manual reconnect on top.
  n.sources[0].readyState = 0;
  n.sources[0].emitError(false);
  await n.advance(1);
  assert.equal(n.activeIntervals(), 1, 'polling started');
  assert.equal(n.sources.length, 1, 'no manual reconnect while browser retries');
  n.sources[0].emitOpen();
  await n.advance(1);
  assert.equal(n.activeIntervals(), 0, 'polling stopped when the stream reopened');
});

test('CLOSED stream reconnects with doubling backoff and honest status', async () => {
  const n = await bootNet();
  n.sources[0].emitOpen();
  await n.advance(1);
  n.net.up = false;
  n.sources[0].emitError(true); // browser gave up — manual backoff takes over
  await n.advance(1);
  assert.equal(n.activeIntervals(), 1, 'polling while disconnected');
  await n.advance(2100); // one failed poll tick (2s) + first retry (1s)
  assert.equal(n.statusEl.textContent, 'Connection lost — retrying…');
  assert.equal(n.sources.length, 2, 'reconnect attempted after 1s backoff');
  n.sources[1].emitError(true);
  await n.advance(2100);
  assert.equal(n.sources.length, 3, 'backoff doubled to 2s before the next attempt');
});

test('reopen after an outage refreshes state and resets the backoff', async () => {
  const n = await bootNet();
  n.sources[0].emitOpen();
  await n.advance(1);
  n.net.up = false;
  n.sources[0].emitError(true);
  await n.advance(3200); // outage long enough for one failed poll + one retry
  const es = n.sources.at(-1);
  n.net.up = true;
  const before = n.net.stateFetches;
  es.emitOpen();
  es.emitState();
  await n.advance(1);
  assert.equal(n.activeIntervals(), 0, 'polling stopped after reconnect');
  assert.ok(n.net.stateFetches > before, 'state refetched on reopen (server may have changed)');
  assert.equal(n.statusEl.textContent, 'Your move');
  // Backoff must reset after a successful open: next death retries at ~1s.
  const count = n.sources.length;
  es.emitError(true);
  await n.advance(1100);
  assert.equal(n.sources.length, count + 1, 'backoff reset to 1s after a successful open');
});

test('game-over board blocks selection and drags', async () => {
  const t = await boot(FOOLS_MATE);
  t.click(t.cell('e2'));
  await t.settle();
  assert.ok(!t.cell('e2').classSet.has('selected'), 'no selection after game over');
  t.pointerDown(t.cell('e2'), 100, 100);
  t.pointerMove(160, 40);
  assert.ok(!t.body.children.some((c) => c.classSet.has('drag-ghost')), 'no drag after game over');
  t.pointerUp(160, 40);
});
