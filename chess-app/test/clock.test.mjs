// Game-clock tests for chess-app/server (see server/clock.mjs).
// Run: node --test chess-app/test/clock.test.mjs
//
// Covers the things the clock has to get right and the app could not do before
// it existed: charging each side from the opponent's move with the per-move
// delay absorbing the plumbing, treating an implausible time jump as machine
// suspension rather than thinking, and noticing a flag fall on its own — every
// other termination is worked out lazily inside a request handler, but nobody
// asks the server anything while a clock runs down.
//
// Time controls here are deliberately tiny (2–4s) so a flag really falls; the
// assertions allow wide margins because a full parallel `npm test` run is busy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import {
  parseTimeControl, perMoveBudgetMs, formatClock, formatSeconds, createClock, PRESETS,
} from '../server/clock.mjs';
import { clockAdvice } from '../server/prompts.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = join(__dirname, '..', 'server', 'server.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}
const PORT = Number(process.env.CHESS_TEST_PORT || (await freePort()));
const GAME_FILE = join(__dirname, '..', '.run', `game-${PORT}.json`);
const BASE = `http://127.0.0.1:${PORT}`;

let proc;
let savedGame = null;

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const get = (p) => api('GET', p);
const post = (p, b) => api('POST', p, b ?? {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll state until `pred` holds. Used after the nominal flag time so a busy
 * machine (a full `npm test` runs several servers at once) cannot fail a test
 * that is merely late — the assertion still fails if the flag never falls.
 */
async function until(pred, ms = 12000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = (await get('/api/state')).body;
    if (pred(last)) return last;
    await sleep(60);
  }
  throw new Error(`condition not met within ${ms}ms; last status: ${last && last.status}`);
}

async function startServer(extraEnv = {}) {
  const p = spawn(process.execPath, [SERVER], {
    env: { ...process.env, CHESS_PORT: String(PORT), CHESS_TMUX_TARGET: '', ...extraEnv },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i += 1) {
    try {
      await fetch(`${BASE}/api/state`);
      return p;
    } catch {
      await sleep(100);
    }
  }
  p.kill('SIGKILL');
  throw new Error(`server did not start on :${PORT}`);
}

/** Start a timed game as Claude=black and play into the timed phase.
 *  After this, white (the human) is on the clock: move one is free on both
 *  sides, exactly as it is on lichess and chess.com. */
async function intoTimedPhase(clock) {
  await post('/api/new', { claudeColor: 'b', clock });
  await post('/api/move', { move: 'e4' }); // ply 1 — free
  return (await post('/api/claude/move', { move: 'e5' })).body; // ply 2 — white's clock starts
}

before(async () => {
  savedGame = await readFile(GAME_FILE, 'utf8').catch(() => null);
  await rm(GAME_FILE, { force: true });
  proc = await startServer();
});

after(async () => {
  proc?.kill('SIGKILL');
  if (savedGame !== null) {
    await mkdir(dirname(GAME_FILE), { recursive: true });
    await writeFile(GAME_FILE, savedGame);
  } else {
    await rm(GAME_FILE, { force: true });
  }
});

// ----------------------------------------------------------------- pure units

test('parseTimeControl accepts presets, explicit configs, and nothing else', () => {
  assert.deepEqual(parseTimeControl('rapid'), { baseMs: PRESETS.rapid.baseMs, delayMs: PRESETS.rapid.delayMs });
  assert.deepEqual(parseTimeControl('CLASSICAL'), { baseMs: PRESETS.classical.baseMs, delayMs: PRESETS.classical.delayMs });
  assert.deepEqual(parseTimeControl({ baseMs: 5000, delayMs: 250 }), { baseMs: 5000, delayMs: 250 });
  assert.deepEqual(parseTimeControl({ baseMs: 5000 }), { baseMs: 5000, delayMs: 0 });
  // An unusable time control means untimed, never a broken game.
  for (const bad of [null, undefined, '', 'blitz', 0, {}, { baseMs: -1 }, { baseMs: 'x' }, 'nonsense']) {
    assert.equal(parseTimeControl(bad), null, `should be untimed: ${JSON.stringify(bad)}`);
  }
  // Ceilings are clamped rather than rejected.
  assert.equal(parseTimeControl({ baseMs: 1e12, delayMs: 1e9 }).baseMs, 6 * 60 * 60_000);
  assert.equal(parseTimeControl({ baseMs: 1000, delayMs: 1e9 }).delayMs, 60_000);
});

test('perMoveBudgetMs divides by a shrinking horizon', () => {
  // Early on the horizon is long, so a move gets a small slice.
  assert.ok(perMoveBudgetMs(1_800_000, 0) < 1_800_000 / 40);
  // The horizon shrinks with the game...
  assert.ok(perMoveBudgetMs(600_000, 40) > perMoveBudgetMs(600_000, 0));
  // ...and floors at 15 moves, so a long game keeps a usable slice.
  assert.equal(perMoveBudgetMs(600_000, 200), 600_000 / 15);
  assert.equal(perMoveBudgetMs(600_000, 60), 600_000 / 15);
  // That floor is also what bounds a single move, so no separate cap is needed:
  // never more than a fifteenth of what is left.
  for (const [left, plies] of [[1000, 200], [60_000, 10], [500, 0]]) {
    assert.ok(perMoveBudgetMs(left, plies) <= left / 15 + 1e-9, `${left}/${plies}`);
  }
  assert.equal(perMoveBudgetMs(0, 10), 0);
});

test('formatters read as clocks and as prose', () => {
  assert.equal(formatClock(600_000), '10:00');
  assert.equal(formatClock(65_000), '1:05');
  assert.equal(formatClock(9_400), '9.4'); // tenths appear under ten seconds
  assert.equal(formatClock(0), '0.0');
  assert.equal(formatClock(-50), '0.0');
  assert.equal(formatClock(3_600_000), '1:00:00');
  assert.equal(formatSeconds(600_000), '10m');
  assert.equal(formatSeconds(90_000), '1m 30s');
  assert.equal(formatSeconds(45_000), '45s');
});

test('the delay is a simple delay: it covers a move but is never banked', () => {
  const c = createClock({ onFlag: () => {} });
  c.reset({ baseMs: 10_000, delayMs: 1_000 });
  // Get past the free first move: black's reply puts white on the clock.
  c.moveMade('w', 1, 0);
  c.moveMade('b', 2, 0);
  // Moving inside the delay costs nothing at all...
  c.moveMade('w', 3, 900);
  assert.equal(c.remaining('w', 900), 10_000);
  // ...and the unused 100ms is gone rather than added to the budget.
  c.moveMade('b', 4, 900);
  c.moveMade('w', 5, 900 + 1_600); // 1.6s: 1s delay + 0.6s main time
  assert.equal(c.remaining('w', 2_500), 9_400);
});

test('an implausible time jump is suspension, not thinking', () => {
  // Time is accumulated from ticks, and a gap no busy event loop could
  // produce means the machine was asleep — so a laptop that sleeps mid-move
  // wakes with the clock where it left off instead of flagged.
  const c = createClock({ onFlag: () => { throw new Error('must not flag'); } });
  c.reset({ baseMs: 10_000, delayMs: 0 });
  c.moveMade('w', 1, 0);
  c.moveMade('b', 2, 0); // white on the clock from t=0
  // Two hours pass in a single jump: a closed lid, not a long think.
  assert.equal(c.remaining('w', 2 * 60 * 60_000), 10_000);
  // A plausible gap is charged in full.
  assert.equal(c.remaining('w', 2_000), 8_000);
});

test('an untimed clock reports nothing and charges nothing', () => {
  const c = createClock({ onFlag: () => {} });
  c.reset(null);
  assert.equal(c.payload(), null);
  assert.equal(c.snapshot(), null);
  assert.equal(c.remaining('w'), null);
  c.moveMade('w', 5, 0);
  assert.equal(c.running, null);
});

test('clockAdvice has two bands: think properly, or move fast', () => {
  const advise = (mineMs, plies) => clockAdvice({
    mineMs, theirsMs: mineMs, delayMs: 10_000, perMoveMs: perMoveBudgetMs(mineMs, plies),
  });
  // Both presets open in the thinking band — a fresh clock is not an emergency.
  assert.match(advise(600_000, 1), /think properly/);
  assert.match(advise(1_800_000, 1), /think properly/);
  // Genuinely low: answer from pattern and move.
  assert.match(advise(40_000, 71), /low on time/);
  assert.match(advise(120_000, 39), /move fast/);
  // The stakes ride along either way.
  assert.match(advise(600_000, 1), /Run out and you lose the game\./);
  assert.match(advise(40_000, 71), /Run out and you lose the game\./);
  assert.equal(clockAdvice(null), null, 'untimed games get no clock sentence');
});

// ------------------------------------------------------------- server, timing

test('an untimed game reports clock: null and is unaffected', async () => {
  const { body } = await post('/api/new', { claudeColor: 'b' });
  assert.equal(body.clock, null);
  const moved = await post('/api/move', { move: 'e4' });
  assert.equal(moved.body.clock, null);
  assert.equal(moved.body.status, 'playing');
});

test('the first move is free on both sides', async () => {
  const fresh = await post('/api/new', { claudeColor: 'b', clock: { baseMs: 4000, delayMs: 0 } });
  assert.equal(fresh.body.clock.baseMs, 4000);
  assert.equal(fresh.body.clock.running, null, 'nothing runs before a move');

  const afterE4 = await post('/api/move', { move: 'e4' });
  assert.equal(afterE4.body.clock.wMs, 4000, 'white paid nothing for move one');
  assert.equal(afterE4.body.clock.running, null, 'black is not charged for move one either');

  // Once both have played, the clocks are live: black's reply puts white
  // straight on the clock, no pickup required.
  const afterE5 = await post('/api/claude/move', { move: 'e5' });
  assert.equal(afterE5.body.clock.running, 'w');
});

test("charging runs from the opponent's move, not from any pickup", async () => {
  await intoTimedPhase({ baseMs: 4000, delayMs: 0 });
  // White is on the clock and spends a little.
  await sleep(400);
  const afterD4 = await post('/api/move', { move: 'd4' });
  assert.ok(afterD4.body.clock.wMs < 4000, 'white was charged for thinking');
  assert.equal(afterD4.body.clock.running, 'b', "white's move put black on the clock");

  // Nobody has to pick the move up — the thinker's clock is already draining;
  // the per-move delay, not a handoff, is what covers delivery.
  await sleep(400);
  const ticking = await get('/api/state');
  assert.ok(ticking.body.clock.bMs < 4000, `black drains while the move sits undelivered (${ticking.body.clock.bMs})`);
});

test('a pending draw offer does not stop the clock of the side on move', async () => {
  // The old handoff model froze this: a wait resolving with 'draw-offer' never
  // started the agent's clock, so the agent could think for free while the
  // offer sat there. Charging from the opponent's move closes the hole.
  await intoTimedPhase({ baseMs: 60_000, delayMs: 0 });
  await post('/api/move', { move: 'd4' }); // black on the clock
  await post('/api/draw', { by: 'human', action: 'offer' });
  const { body: waited } = await get('/api/wait?timeout=2000');
  assert.equal(waited.reason, 'draw-offer', 'the offer outranks the owed move');
  await sleep(500);
  const { body } = await get('/api/state');
  assert.equal(body.clock.running, 'b');
  assert.ok(body.clock.bMs < 60_000, `black is still being charged (${body.clock.bMs})`);
});

test('the advice rides the pull channel too, not just the injected prompt', async () => {
  await intoTimedPhase({ baseMs: 600_000, delayMs: 0 });
  await post('/api/move', { move: 'd4' });
  const { body } = await get('/api/wait?timeout=1000');
  assert.equal(body.reason, 'your-turn');
  assert.match(body.advice, /^Clock — you have /);
  assert.match(body.advice, /Run out and you lose the game\./);
});

test('a flag falls with nobody watching, and locks the game', async () => {
  await intoTimedPhase({ baseMs: 2000, delayMs: 0 });
  await post('/api/move', { move: 'd4' }); // black on the clock

  // Nothing talks to the server across the flag. It has to notice by itself:
  // every other termination is derived inside a request handler.
  await sleep(2600);
  const body = await until((s) => s.gameOver);
  assert.equal(body.status, 'timeout');
  assert.equal(body.statusDetail, 'Black ran out of time — White wins');
  assert.equal(body.gameOver, true);
  assert.equal(body.clock.flaggedBy, 'b');
  assert.equal(body.clock.bMs, 0);
  assert.equal(body.clock.running, null, 'no clock runs after the game ends');
  assert.equal(body.awaitingClaude, false);

  // Locked, like a resignation.
  assert.equal((await post('/api/claude/move', { move: 'Nf6' })).status, 409);
  assert.equal((await post('/api/move', { move: 'd5' })).status, 409);
  assert.equal((await post('/api/undo')).status, 409);
  assert.equal((await post('/api/draw', { action: 'offer' })).status, 409);
  assert.equal((await get('/api/wait?timeout=1000')).body.reason, 'game-over');

  const pgn = await (await fetch(`${BASE}/api/pgn`)).text();
  assert.match(pgn, /\[Result "1-0"\]/);
  assert.match(pgn, /\[TimeControl "2"\]/);
});

test('a pending long poll is woken by the opponent flagging', async () => {
  // The failure this guards against: waiters only ever resolved inside
  // broadcast(), so a long poll could sleep straight through a flag fall and
  // then cheerfully report 'your-turn' in an ended game.
  await intoTimedPhase({ baseMs: 1500, delayMs: 0 });
  const started = Date.now();
  const { body } = await get('/api/wait?timeout=20000');
  const waited = Date.now() - started;
  assert.equal(body.reason, 'game-over', 'woken with the right reason');
  assert.ok(waited < 15000, `woken by the flag, not the poll timeout (${waited}ms)`);
  assert.equal(body.clock.flaggedBy, 'w');
  assert.equal(body.statusDetail, 'White ran out of time — Black wins');
});

test('a takeback rewinds the clocks to what they read before', async () => {
  await intoTimedPhase({ baseMs: 60_000, delayMs: 0 });
  await sleep(400);
  const afterNf3 = await post('/api/move', { move: 'Nf3' });
  const spent = afterNf3.body.clock.wMs;
  assert.ok(spent < 60_000, 'white spent time on move two');

  await post('/api/claude/move', { move: 'Nc6' });
  const undone = await post('/api/undo');
  assert.equal(undone.status, 200);
  assert.equal(undone.body.turn, 'w');
  assert.ok(undone.body.clock.wMs > 59_500, `white got the time back (${undone.body.clock.wMs})`);
  assert.equal(undone.body.clock.running, 'w', 'and is on the clock again straight away');
});

test('a restart resumes the running clock without charging the downtime', async () => {
  await post('/api/new', { claudeColor: 'b', clock: { baseMs: 30_000, delayMs: 0 } });
  await post('/api/move', { move: 'e4' });
  await post('/api/claude/move', { move: 'e5' }); // white (the human) on the clock
  await sleep(300);
  const before = (await get('/api/state')).body.clock.wMs;
  assert.ok(before < 30_000);

  proc.kill('SIGKILL');
  await new Promise((r) => proc.once('exit', r));
  await sleep(1200); // real time passes with the server down
  proc = await startServer({ CHESS_RESUME: '1' }); // restore is opt-in — the chess-ctl restart path

  const after = (await get('/api/state')).body.clock;
  assert.ok(after, 'the clock survived the restart');
  // The side on move goes straight back on the clock — the same for the human
  // as for the agent, so bouncing the server is never a free think...
  assert.equal(after.running, 'w', 'the restored side resumes, not pauses');
  // ...but the 1.2s the server spent down was not charged (the margin covers
  // startup latency on a busy machine; a charged restart would cost the full
  // downtime and land far below it).
  assert.ok(after.wMs > before - 700, `downtime was not charged (${before} -> ${after.wMs})`);
  assert.ok(after.wMs <= 30_000);
  await sleep(400);
  const later = (await get('/api/state')).body.clock;
  assert.ok(later.wMs < after.wMs, `the resumed clock drains on its own (${after.wMs} -> ${later.wMs})`);
});

test('snapshots written before clocks existed restore as untimed', async () => {
  proc.kill('SIGKILL');
  await new Promise((r) => proc.once('exit', r));
  await writeFile(GAME_FILE, JSON.stringify({
    pgn: '1. e4 e5', claudeColor: 'b', awaitingClaude: false, resignedBy: null, drawAgreed: false,
  }));
  proc = await startServer({ CHESS_RESUME: '1' }); // restore is opt-in — the chess-ctl restart path
  const { body } = await get('/api/state');
  assert.equal(body.clock, null, 'no clock field means untimed, not a crash');
  assert.equal(body.history.join(' '), 'e4 e5');
  assert.equal((await post('/api/move', { move: 'Nf3' })).status, 200);
});
