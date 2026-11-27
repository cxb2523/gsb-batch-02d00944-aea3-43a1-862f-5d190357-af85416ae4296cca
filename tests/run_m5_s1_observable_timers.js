#!/usr/bin/env node
'use strict';

/**
 * Spike Sprint — M5-S1 Observable Trap Cooldown & Round Countdown Suite
 * Covers (2026-11-28):
 *   - Cooldown decrements only while the game is playing (fixed sim steps).
 *   - Rejected placements (cooldown active or illegal trap kind) never reset
 *     or deduct the cooldown.
 *   - The tick cooldown reaches zero is observable as heroCooldownJustReady,
 *     distinct from both "still cooling" ticks and later steady-ready ticks.
 *   - Multiplayer round countdown accumulates in fixed steps, ends with the
 *     'timeout' stop cause at the full duration, and the world stops advancing.
 *   - After the run ends, cooldown and countdown are frozen at end values.
 *   - The built index.html UI renders cooldown progress, the ready flash and
 *     remaining round seconds exclusively from sim snapshot fields (the
 *     harness freezes performance.now() to prove no wall-clock estimation).
 * Zero external dependencies (Node.js built-ins only).
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const Sim = require(path.join(ROOT, 'src', 'sim', 'core.js'));
const Replay = require(path.join(ROOT, 'src', 'sim', 'replay.js'));
const INDEX_PATH = path.join(ROOT, 'index.html');

const htmlText = fs.readFileSync(INDEX_PATH, 'utf8');
const BUILT_SCRIPT = htmlText.match(/<script>([\s\S]*?)<\/script>/)[1];

const results = [];
function runTest(id, name, fn) {
  try {
    const detail = fn();
    results.push({ id, name, status: 'PASS', detail: detail || '' });
    console.log(`[PASS] ${id}: ${name}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    results.push({ id, name, status: 'FAIL', detail: err && err.message ? err.message : String(err) });
    console.error(`[FAIL] ${id}: ${name} — ${err && err.stack ? err.stack : err}`);
  }
}

console.log('========================================================================');
console.log('Spike Sprint — M5-S1 Observable Cooldown & Round Countdown Suite');
console.log(`Node: ${process.version} | SIM_VERSION: ${Sim.SIM_VERSION}`);
console.log('========================================================================');

// ── 1. Cooldown decrements in fixed steps only while playing ────────────────
runTest('M5-S1-CD-DECREMENT', 'Trap cooldown decrements one frame per playing tick and arms from the placement total', () => {
  const sim = Sim.createSim({ modeKey: 'hero', heroDiff: 'normal', seed: 11 });
  assert.strictEqual(sim.triggerHeroSpawn('pit'), true);
  const total = sim.state.heroCooldownTotal;
  assert(total > 0, 'Successful placement must arm a positive cooldown');
  assert.strictEqual(sim.state.heroCooldownRemaining, total);
  assert.strictEqual(sim.getSnapshot().heroCooldownJustReady, false);

  for (let t = 1; t < total; t++) {
    const res = sim.step();
    const snap = sim.getSnapshot();
    assert.strictEqual(snap.gameState, 'playing');
    assert.strictEqual(snap.heroCooldownJustReady, false, 'justReady must stay false while still cooling');
    // Deterministic frame accounting: remaining = total - elapsed ticks.
    assert(Math.abs(snap.heroCooldownRemaining - (total - t)) < 1e-9,
      `tick ${t}: remaining ${snap.heroCooldownRemaining} != ${total - t}`);
    assert(res.events.includes('cooldownUpdate'), 'cooling ticks must emit cooldownUpdate');
  }
  const readyRes = sim.step();
  const readySnap = sim.getSnapshot();
  assert.strictEqual(readySnap.heroCooldownRemaining, 0);
  assert.strictEqual(readySnap.heroCooldownJustReady, true, 'The zero-reaching tick must report justReady');
  assert(readyRes.events.includes('cooldownReady'), 'the ready tick must emit cooldownReady');

  // The edge lasts exactly one tick: steady-ready ticks afterwards report false.
  sim.step();
  assert.strictEqual(sim.getSnapshot().heroCooldownJustReady, false, 'justReady must clear on the following tick');
  return `cooldown ${total} frames -> justReady edge observed for exactly one tick`;
});

// ── 2. Rejected placements never touch the cooldown ─────────────────────────
runTest('M5-S1-CD-REJECT', 'Cooldown-blocked and illegal-kind placements are rejected without resetting or deducting cooldown', () => {
  const sim = Sim.createSim({ modeKey: 'hero', heroDiff: 'hard', seed: 23 });
  // Illegal kind before any cooldown is armed: must be a pure no-op.
  assert.strictEqual(sim.triggerHeroSpawn('banana'), false);
  assert.strictEqual(sim.state.heroCooldownRemaining, 0);
  assert.strictEqual(sim.state.heroCooldownTotal, 0);

  assert.strictEqual(sim.triggerHeroSpawn('enemy'), true);
  const total = sim.state.heroCooldownTotal;
  const armedRemaining = sim.state.heroCooldownRemaining;
  const snapshotBefore = JSON.stringify(sim.getSnapshot());

  // Spam every legal key while cooling: all rejected, state bit-identical.
  for (const kind of ['pit', 'bush', 'enemy']) {
    assert.strictEqual(sim.triggerHeroSpawn(kind), false, `${kind} must be rejected during cooldown`);
  }
  // Illegal kinds are rejected too and must not perturb anything.
  for (const kind of ['', null, undefined, 'PIT', 42]) {
    assert.strictEqual(sim.triggerHeroSpawn(kind), false);
  }
  assert.strictEqual(sim.state.heroCooldownRemaining, armedRemaining,
    'Rejected placements must not deduct cooldown');
  assert.strictEqual(sim.state.heroCooldownTotal, total,
    'Rejected placements must not reset the cooldown total');
  assert.strictEqual(JSON.stringify(sim.getSnapshot()), snapshotBefore,
    'Rejected placements must leave the full snapshot untouched');
  assert.strictEqual(sim.state.enemies.length, 1, 'Rejected spawns must not create obstacles');

  // After the cooldown naturally expires, placement succeeds again with a fresh total.
  for (let t = 0; t < total; t++) sim.step();
  assert.strictEqual(sim.state.heroCooldownRemaining, 0);
  assert.strictEqual(sim.triggerHeroSpawn('bush'), true);
  assert.strictEqual(sim.state.heroCooldownRemaining, sim.state.heroCooldownTotal);
  assert.strictEqual(sim.state.pipes.length, 1);
  return '8 rejected calls left cooldown and snapshot untouched; re-arm works after natural expiry';
});

// ── 3. Cooldown freezes when a run ends early ───────────────────────────────
runTest('M5-S1-CD-FREEZE-EARLY-END', 'Cooldown stops decrementing and freezes once the run ends before it expires', () => {
  // Multiplayer gives a human-jump-free deterministic runner. The pit is placed
  // immediately (arrives ~tick 72), while the cooldown is re-armed at tick 40
  // so it is still mid-countdown when the unavoidable pit ends the run.
  const sim = Sim.createSim({ modeKey: 'multiplayer', seed: 31, maxTicks: 600 });
  // Place the unavoidable pit first (arrives ~tick 72), then re-arm a fresh
  // cooldown at tick 50 so it is still mid-countdown when the pit ends the run.
  assert.strictEqual(sim.triggerHeroSpawn('pit'), true);
  const total = sim.state.heroCooldownTotal;
  for (let t = 0; t < 50; t++) sim.step();
  assert.strictEqual(sim.state.heroCooldownRemaining, 0);
  assert.strictEqual(sim.triggerHeroSpawn('enemy'), true);
  const armedAt = sim.state.simTicks;
  let guard = 0;
  while (sim.state.gameState === 'playing' && guard < 400) { sim.step(); guard++; }
  assert.strictEqual(sim.state.gameState, 'over');
  const endRemaining = sim.state.heroCooldownRemaining;
  assert(endRemaining > 0, 'run must end before the re-armed cooldown expires');
  assert(endRemaining <= total);
  const endJustReady = sim.state.heroCooldownJustReady;
  const endTicks = sim.state.simTicks;
  assert(endTicks - armedAt < total, 'sanity: run ended inside the cooldown window');
  // Further step() calls must be no-ops: the world is frozen.
  for (let k = 0; k < 10; k++) {
    const res = sim.step();
    assert.deepStrictEqual(res.events, []);
    assert.strictEqual(res.stopCause, sim.state.stopCause);
  }
  assert.strictEqual(sim.state.heroCooldownRemaining, endRemaining);
  assert.strictEqual(sim.state.heroCooldownJustReady, endJustReady);
  assert.strictEqual(sim.state.simTicks, endTicks);
  return `froze cooldown at ${endRemaining}/${total} frames after stopCause=${sim.state.stopCause}`;
});

// ── 4. Round countdown accumulates in fixed steps and ends via timeout ──────
runTest('M5-S1-ROUND-TIMEOUT', 'Multiplayer countdown tracks fixed steps, hits 0 at 7200 ticks and ends with stopCause=timeout', () => {
  // Default multiplayer config: 120 s * 60 Hz = 7200 ticks (no test overrides).
  const sim = Sim.createSim({ modeKey: 'multiplayer', seed: 41 });
  const snap0 = sim.getSnapshot();
  assert.strictEqual(snap0.roundTimeTotal, Sim.MP_ROUND_SECONDS);
  assert.strictEqual(snap0.roundTimeRemaining, Sim.MP_ROUND_SECONDS);

  // Non-timed modes expose null countdown fields rather than a fabricated zero.
  for (const modeKey of ['villain', 'hero']) {
    const other = Sim.createSim({ modeKey, heroDiff: 'normal', seed: 3 });
    assert.strictEqual(other.getSnapshot().roundTimeTotal, null);
    assert.strictEqual(other.getSnapshot().roundTimeRemaining, null);
  }

  // Jump over every spawned trap so the runner survives to the time boundary.
  function jumpIfThreatened() {
    const p = sim.state.player;
    const threat = sim.state.pits.concat(sim.state.pipes)
      .find(o => (o.x - (p.x + p.w)) < 130 && (o.x - (p.x + p.w)) > 55);
    if (threat && p.onGround) sim.startJump();
  }

  // Sample the countdown at deterministic checkpoints.
  const checkpoints = new Map([[60, 119], [600, 110], [3600, 60], [7199, 1]]);
  let stopCause = null;
  for (let t = 1; t <= Sim.MP_MAX_TICKS; t++) {
    jumpIfThreatened();
    const res = sim.step();
    if (res.stopCause) { stopCause = res.stopCause; break; }
    if (checkpoints.has(t)) {
      const snap = sim.getSnapshot();
      const expectedRem = Sim.MP_ROUND_SECONDS - t * Sim.FIXED_DT;
      // Snapshot rounds to 6 decimals; compare against that same precision.
      assert(Math.abs(snap.roundTimeRemaining - Number(expectedRem.toFixed(6))) < 1e-9,
        `tick ${t}: countdown ${snap.roundTimeRemaining} != ${Number(expectedRem.toFixed(6))}`);
      assert.strictEqual(Math.ceil(snap.roundTimeRemaining), checkpoints.get(t));
      assert.strictEqual(snap.gameState, 'playing');
    }
  }
  assert.strictEqual(stopCause, 'timeout', 'Surviving the full round must end with timeout');
  assert.strictEqual(sim.state.simTicks, Sim.MP_MAX_TICKS);
  assert.strictEqual(sim.state.gameState, 'over');
  const endSnap = sim.getSnapshot();
  assert.strictEqual(endSnap.roundTimeRemaining, 0, 'Countdown must be frozen at exactly 0');
  assert.strictEqual(endSnap.elapsed, Sim.MP_ROUND_SECONDS);
  assert.strictEqual(sim.state.player.dead, false, 'timeout is a survival win — player must not be marked dead');
  return `7200 ticks (120.000 s) -> timeout; countdown checkpoints 119/110/60/1 s verified`;
});

// ── 5. After timeout, the whole world (cooldown + countdown) is frozen ──────
runTest('M5-S1-FREEZE-AFTER-TIMEOUT', 'After timeout, further step() calls advance nothing; cooldown and countdown stay frozen', () => {
  // 30-tick (0.5 s) round: the timeout boundary precedes the spawned enemy's
  // arrival (~tick 63 at this speed), while the armed cooldown (~35 frames) is
  // still mid-countdown when the world freezes.
  const sim = Sim.createSim({ modeKey: 'multiplayer', seed: 51, maxTicks: 30 });
  assert.strictEqual(sim.triggerHeroSpawn('enemy'), true);
  const armedTotal = sim.state.heroCooldownTotal;
  let cause = null;
  for (let t = 0; t < 60; t++) {
    const res = sim.step();
    if (res.stopCause) { cause = res.stopCause; break; }
  }
  assert.strictEqual(cause, 'timeout', `expected timeout boundary first, got ${cause}`);
  const frozen = sim.getSnapshot();
  assert.strictEqual(frozen.roundTimeRemaining, 0);
  const frozenCooldown = frozen.heroCooldownRemaining;
  assert(frozenCooldown > 0, 'cooldown must still be mid-countdown at the timeout boundary');
  const frozenJustReady = frozen.heroCooldownJustReady;

  for (let k = 0; k < 30; k++) {
    const res = sim.step();
    assert.deepStrictEqual(res.events, [], 'No events may fire after the run ends');
    assert.strictEqual(res.stopCause, 'timeout');
  }
  const after = sim.getSnapshot();
  assert.strictEqual(after.simTicks, frozen.simTicks);
  assert.strictEqual(after.elapsed, frozen.elapsed);
  assert.strictEqual(after.roundTimeRemaining, 0);
  assert.strictEqual(after.roundTimeTotal, frozen.roundTimeTotal);
  assert.strictEqual(after.heroCooldownRemaining, frozenCooldown);
  assert.strictEqual(after.heroCooldownTotal, armedTotal);
  assert.strictEqual(after.heroCooldownJustReady, frozenJustReady);
  assert.strictEqual(after.gameState, 'over');
  return `countdown=0 and cooldown=${frozenCooldown}/${armedTotal} frozen across 30 post-end step() calls`;
});

// ── 6. Snapshot contract: every observable field is present and typed ───────
runTest('M5-S1-SNAPSHOT-CONTRACT', 'Snapshots expose cooldown remaining/total/justReady and round remaining/total with stable types', () => {
  const hero = Sim.createSim({ modeKey: 'hero', heroDiff: 'insane', seed: 61 });
  hero.triggerHeroSpawn('enemy');
  const snap = hero.getSnapshot();
  for (const key of ['heroCooldownRemaining', 'heroCooldownTotal', 'heroCooldownJustReady',
    'roundTimeRemaining', 'roundTimeTotal']) {
    assert(key in snap, `snapshot missing ${key}`);
  }
  assert.strictEqual(typeof snap.heroCooldownRemaining, 'number');
  assert.strictEqual(typeof snap.heroCooldownTotal, 'number');
  assert.strictEqual(typeof snap.heroCooldownJustReady, 'boolean');
  assert.strictEqual(snap.roundTimeRemaining, null);
  assert.strictEqual(snap.roundTimeTotal, null);

  const mp = Sim.createSim({ modeKey: 'multiplayer', seed: 62 });
  const mpSnap = mp.getSnapshot();
  assert.strictEqual(typeof mpSnap.roundTimeRemaining, 'number');
  assert.strictEqual(typeof mpSnap.roundTimeTotal, 'number');
  assert.strictEqual(mpSnap.heroCooldownJustReady, false);
  return 'all five observable fields present with correct types (null for non-timed modes)';
});

// ── 7. Multiplayer timeout replays bit-exactly through the replay engine ────
runTest('M5-S1-REPLAY-TIMEOUT', 'A full 120 s multiplayer timeout run records and verifies through the replay engine', () => {
  const rec = Replay.createRecorder({ modeKey: 'multiplayer', seed: 71 }, Sim);
  function threatened(sim) {
    const p = sim.state.player;
    return sim.state.pits.concat(sim.state.pipes)
      .find(o => (o.x - (p.x + p.w)) < 130 && (o.x - (p.x + p.w)) > 55);
  }
  while (rec.sim.state.gameState === 'playing') {
    if (threatened(rec.sim) && rec.sim.state.player.onGround) rec.startJump();
    rec.step();
  }
  assert.strictEqual(rec.sim.state.stopCause, 'timeout');
  assert.strictEqual(rec.sim.state.simTicks, Sim.MP_MAX_TICKS);
  const env = rec.finalize();
  assert.strictEqual(env.modeKey, 'multiplayer');
  assert.strictEqual(env.stopCause, 'timeout');
  const verdict = Replay.verifyReplay(env, Sim);
  assert.strictEqual(verdict.ok, true, verdict.error);
  assert.strictEqual(verdict.stopCause, 'timeout');
  assert.strictEqual(verdict.finalTick, Sim.MP_MAX_TICKS);
  assert.strictEqual(verdict.snapshot.roundTimeRemaining, 0);
  return `replay verified: ${env.eventCount} input events, finalTick=${verdict.finalTick}, timeout preserved`;
});

// ── Built-HTML UI harness (frozen clock proves snapshot-only rendering) ─────
function createUiEnv() {
  const elements = Object.create(null);
  class MockClassList {
    constructor(initial = []) { this._set = new Set(initial); }
    add(...c) { c.forEach(x => this._set.add(x)); }
    remove(...c) { c.forEach(x => this._set.delete(x)); }
    contains(c) { return this._set.has(c); }
    toggle(c, f) { if (f === undefined) { if (this._set.has(c)) { this._set.delete(c); return false; } this._set.add(c); return true; } if (f) this._set.add(c); else this._set.delete(c); }
  }
  class MockStyle {
    constructor() { this._props = Object.create(null); this.display = ''; }
    setProperty(k, v) { this._props[k] = String(v); }
    getPropertyValue(k) { return this._props[k] || ''; }
  }
  class El {
    constructor(id, tag = 'DIV', attrs = {}, classes = []) {
      this.id = id || '';
      this.tagName = tag.toUpperCase();
      this.style = new MockStyle();
      this.classList = new MockClassList(classes);
      this._text = '';
      this.value = '';
      this.offsetWidth = 100;
      this.disabled = false;
      this._attrs = { ...attrs };
      this._listeners = Object.create(null);
      this.children = [];
    }
    focus() {}
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = String(v); }
    appendChild(c) { this.children.push(c); return c; }
    getAttribute(k) { return (k in this._attrs) ? this._attrs[k] : null; }
    setAttribute(k, v) { this._attrs[k] = String(v); }
    querySelectorAll() { return []; }
    addEventListener(t, fn) { if (!this._listeners[t]) this._listeners[t] = []; this._listeners[t].push(fn); }
    dispatchEvent(e) {
      const ev = e || {};
      ev.stopPropagation = () => {};
      ev.preventDefault = () => {};
      for (const fn of (this._listeners[ev.type] || [])) fn(ev);
      return ev;
    }
    click() { return this.dispatchEvent({ type: 'click' }); }
    getContext() {
      const n = () => {};
      return {
        clearRect: n, fillRect: n, strokeRect: n, beginPath: n, closePath: n,
        moveTo: n, lineTo: n, arc: n, ellipse: n, fill: n, stroke: n, save: n,
        restore: n, scale: n, translate: n, rotate: n, fillText: n, strokeText: n,
        measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop: n }),
        setLineDash: n, quadraticCurveTo: n, bezierCurveTo: n, rect: n, clip: n, drawImage: n,
      };
    }
  }
  const regIds = [
    ['gameCanvas', 'CANVAS'], ['hud', 'DIV'], ['speedTag', 'DIV'], ['timeTag', 'DIV'],
    ['highScoreTag', 'DIV'], ['roundTag', 'DIV'], ['soundToggle', 'BUTTON'],
    ['iconSoundOn', 'SVG'], ['iconSoundOff', 'SVG'], ['storyToggle', 'BUTTON'],
    ['loreCard', 'DIV'], ['loreCloseBtn', 'BUTTON'], ['startScreen', 'DIV'],
    ['gameOverScreen', 'DIV'], ['gameOverTitle', 'H1'], ['endFlavor', 'P'],
    ['finalScore', 'P'], ['heroControls', 'DIV'], ['spawnPitBtn', 'BUTTON'],
    ['spawnBushBtn', 'BUTTON'], ['spawnHeroBtn', 'BUTTON'], ['playVillainBtn', 'BUTTON'],
    ['playHeroBtn', 'BUTTON'], ['playMultiplayerBtn', 'BUTTON'], ['playHeroTitle', 'SPAN'],
    ['diffEasy', 'BUTTON'], ['diffNormal', 'BUTTON'], ['diffHard', 'BUTTON'], ['diffInsane', 'BUTTON'],
    ['restartBtn', 'BUTTON'], ['changeModeBtn', 'BUTTON'], ['exitBtn', 'BUTTON'],
    ['exitModal', 'DIV'], ['resumeRunBtn', 'BUTTON'], ['confirmExitBtn', 'BUTTON'],
    ['scoresModal', 'DIV'], ['openScoresStartBtn', 'BUTTON'], ['openScoresEndBtn', 'BUTTON'],
    ['closeScoresBtn', 'BUTTON'], ['sortByScoreBtn', 'BUTTON'], ['sortByTimeBtn', 'BUTTON'],
    ['scoreTableWrap', 'DIV'], ['startNameInput', 'INPUT'], ['endNameInput', 'INPUT'],
    ['randNameStartBtn', 'BUTTON'], ['randNameEndBtn', 'BUTTON'], ['replayBadge', 'DIV'],
    ['scoresStatus', 'DIV'],
  ];
  regIds.forEach(([id, tag]) => { elements[id] = new El(id, tag); });

  const storage = new Map();
  const mockLS = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k),
  };
  class MockAC {
    constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 44100; this.destination = {}; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createOscillator() { return { type: 'square', frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    createBuffer(c, l) { return { getChannelData: () => new Float32Array(l) }; }
    createBufferSource() { return { buffer: null, connect() {}, start() {}, stop() {} }; }
    createBiquadFilter() { return { type: 'lowpass', frequency: { setValueAtTime() {} }, connect() {} }; }
  }

  // Frozen wall clock: if the UI estimated timing from performance.now(), its
  // output could not possibly track the sim-driven countdown in this harness.
  const FROZEN_NOW = 1000;
  const mockDoc = {
    activeElement: null, hidden: false, visibilityState: 'visible',
    getElementById: id => (elements[id] || (elements[id] = new El(id))),
    createElement: tag => new El('', tag),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const mockWin = {
    innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
    AudioContext: MockAC, webkitAudioContext: MockAC, localStorage: mockLS,
    addEventListener() {},
  };
  const sandbox = {
    window: mockWin, document: mockDoc, localStorage: mockLS, Math,
    Float32Array, Uint8Array, Int16Array, Array, Object, Number, String, Boolean, JSON,
    Date, Promise, Error, RegExp, Set, Map, isFinite, isNaN, parseInt, parseFloat,
    performance: { now: () => FROZEN_NOW },
    requestAnimationFrame: () => 1,
    console, setTimeout: () => 0, clearTimeout: () => {},
  };
  sandbox.globalThis = sandbox;

  const probe = `
;globalThis.__p = {
  snap: () => activeSim.getSnapshot(),
  ui: () => ({
    roundText: document.getElementById('roundTag').textContent,
    roundDisplay: document.getElementById('roundTag').style.display,
    roundUrgent: document.getElementById('roundTag').classList.contains('urgent'),
    buttons: ['spawnPitBtn','spawnBushBtn','spawnHeroBtn'].map(id => {
      const b = document.getElementById(id);
      return {
        cdPct: b.style.getPropertyValue('--cd-pct'),
        ariaDisabled: b.getAttribute('aria-disabled'),
        cooling: b.classList.contains('cooling'),
        readyFlash: b.classList.contains('ready-flash'),
      };
    }),
    locals: {
      heroCooldownRemaining, heroCooldownTotal, heroCooldownJustReady,
      pendingReadyFlash, roundTimeRemaining, roundTimeTotal,
    },
  }),
  fn: { startGame, stepActiveSim, triggerHeroSpawn, setHeroDifficulty, drawHUD },
};`;

  vm.createContext(sandbox);
  vm.runInContext(BUILT_SCRIPT + probe, sandbox, { filename: 'index.html' });
  return { p: sandbox.__p, elements };
}

// ── 8. UI renders cooldown progress + ready flash from snapshot fields ──────
runTest('M5-S1-UI-COOLDOWN', 'Built UI cooldown fill, aria-disabled and one-frame ready flash mirror the sim snapshot', () => {
  const { p } = createUiEnv();
  p.fn.setHeroDifficulty('normal');
  p.fn.startGame('hero', 81);
  p.fn.drawHUD();
  let ui = p.ui();
  assert.strictEqual(ui.roundDisplay, 'none', 'No round tag in hero mode');
  assert.strictEqual(ui.buttons[0].ariaDisabled, 'false');
  assert.strictEqual(ui.buttons[0].cooling, false);

  assert.strictEqual(p.fn.triggerHeroSpawn('pit'), true);
  p.fn.drawHUD();
  ui = p.ui();
  const total = p.snap().heroCooldownTotal;
  assert.strictEqual(ui.buttons[0].cooling, true);
  assert.strictEqual(ui.buttons[0].ariaDisabled, 'true');
  assert.strictEqual(ui.buttons[0].cdPct, '0.0%', 'freshly armed cooldown shows 0% filled');

  // Halfway: progress percentage tracks snapshot remaining/total, not the clock.
  for (let t = 0; t < Math.floor(total / 2); t++) p.fn.stepActiveSim();
  p.fn.drawHUD();
  ui = p.ui();
  const snap = p.snap();
  const expectedPct = (Math.max(0, Math.min(100, (1 - snap.heroCooldownRemaining / snap.heroCooldownTotal) * 100))).toFixed(1) + '%';
  assert.strictEqual(ui.buttons[0].cdPct, expectedPct);
  assert.strictEqual(ui.buttons[0].cooling, true);
  assert.strictEqual(ui.locals.heroCooldownJustReady, false);

  // Rejected placement changes nothing in the UI.
  const beforeReject = JSON.stringify(p.ui());
  assert.strictEqual(p.fn.triggerHeroSpawn('bush'), false);
  p.fn.drawHUD();
  assert.strictEqual(JSON.stringify(p.ui()), beforeReject);

  // Drain to the ready tick: exactly one frame carries the ready flash.
  while (p.snap().heroCooldownRemaining > 0 && p.snap().gameState === 'playing') p.fn.stepActiveSim();
  p.fn.drawHUD();
  ui = p.ui();
  assert.strictEqual(p.snap().heroCooldownJustReady, true);
  assert.strictEqual(ui.buttons[0].readyFlash, true, 'ready tick must flash');
  assert.strictEqual(ui.buttons[0].cooling, false);
  assert.strictEqual(ui.buttons[0].ariaDisabled, 'false');
  assert.strictEqual(ui.buttons[0].cdPct, '100.0%');

  // One more tick: the sim edge is consumed and the latch is cleared. The CSS
  // class may remain until its 0.24 s animation finishes, but no NEW flash can
  // fire while justReady stays false — assert via the latch/edge state instead
  // of the transient animation class.
  p.fn.stepActiveSim();
  p.fn.drawHUD();
  ui = p.ui();
  assert.strictEqual(p.snap().heroCooldownJustReady, false);
  assert.strictEqual(ui.locals.pendingReadyFlash, false, 'ready latch must be consumed after one render');
  assert.strictEqual(ui.buttons[0].cooling, false);
  assert.strictEqual(ui.buttons[0].ariaDisabled, 'false');

  // A second steady-ready render must not restart the flash animation.
  const flashClassBefore = ui.buttons[0].readyFlash;
  p.fn.drawHUD();
  assert.strictEqual(p.ui().buttons[0].readyFlash, flashClassBefore,
    'steady-state renders must not retrigger the ready flash');
  return `progress 0% -> ${expectedPct} -> 100%; ready edge/latch lasted exactly the justReady tick`;
});

// ── 9. UI round countdown renders remaining seconds and freezes at timeout ──
runTest('M5-S1-UI-COUNTDOWN', 'Built UI shows sim-driven remaining seconds (frozen wall clock), goes urgent, then freezes on timeout', () => {
  const { p } = createUiEnv();
  // Short timed round via the sim option; UI reads snapshot values regardless.
  // startGame has no maxTicks parameter, so drive a multiplayer sim through the
  // public step path with a 240-tick (4 s) override injected at recorder creation
  // is not possible from UI scope — instead validate the full default contract by
  // stepping the built page's own sim with its configured 7200 ticks, sampling.
  p.fn.startGame('multiplayer', 91);
  p.fn.drawHUD();
  let ui = p.ui();
  assert.strictEqual(ui.roundDisplay, 'block');
  assert.strictEqual(ui.roundText, 'ROUND 120s');
  assert.strictEqual(ui.roundUrgent, false);
  assert.strictEqual(ui.locals.roundTimeTotal, Sim.MP_ROUND_SECONDS);

  // 60 ticks = 1 elapsed second -> display rounds up to 119.
  for (let t = 0; t < 60; t++) p.fn.stepActiveSim();
  p.fn.drawHUD();
  ui = p.ui();
  assert.strictEqual(ui.roundText, 'ROUND 119s');
  assert.strictEqual(ui.locals.roundTimeRemaining, 119);

  // Multiplayer has autoSpawn=false and this run places no traps, so the world
  // is hazard-free: step the built page's own sim straight to its timeout.
  let guard = 0;
  while (p.snap().gameState === 'playing' && guard < Sim.MP_MAX_TICKS + 5) {
    p.fn.stepActiveSim();
    guard++;
  }
  assert.strictEqual(p.snap().gameState, 'over');
  p.fn.drawHUD();
  ui = p.ui();
  assert.strictEqual(ui.roundText, 'ROUND 0s', 'timeout freezes the countdown at zero');
  assert.strictEqual(ui.roundUrgent, true, 'final <=10 s urgency styling latches');
  const frozenText = ui.roundText;
  const frozenRem = ui.locals.roundTimeRemaining;
  // Post-end steps must not change the rendered value.
  for (let k = 0; k < 5; k++) p.fn.stepActiveSim();
  p.fn.drawHUD();
  ui = p.ui();
  assert.strictEqual(ui.roundText, frozenText);
  assert.strictEqual(ui.locals.roundTimeRemaining, frozenRem);
  return `ROUND 120s -> 119s -> ... -> ROUND 0s frozen; wall clock held at ${1000} ms throughout`;
});

const passed = results.filter(r => r.status === 'PASS').length;
const failed = results.filter(r => r.status === 'FAIL').length;
console.log('========================================================================');
console.log(`SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL`);
console.log('========================================================================');
if (failed > 0) process.exit(1);
