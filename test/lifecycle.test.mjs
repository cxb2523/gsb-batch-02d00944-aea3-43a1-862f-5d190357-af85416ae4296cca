/**
 * Local lifecycle tests for <midi-player> / <midi-visualizer>.
 *
 * The built UMD bundle is loaded into jsdom and Magenta's audio/rendering
 * classes are replaced by controllable fakes (see `FakeCore` below). This makes
 * every asynchronous step deterministic — MIDI fetches and SoundFont sample
 * loads resolve only when the test says so — so the three race scenarios from
 * the bug report can be reproduced locally without a browser, network or audio
 * device:
 *
 *   1. rapidly switching `src` while requests are in flight;
 *   2. changing `sound-font` while content is still loading (and while old
 *      sample loads are still pending);
 *   3. a player bound to a visualizer that then switches songs.
 *
 * Run with `npm test` (builds the bundle first) and look for the PASS/FAIL
 * lines. A failing check prints the expected and actual values.
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {JSDOM} from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const bundleSource = readFileSync(path.join(repoRoot, 'dist', 'midi-player.js'), 'utf8');


// ---------------------------------------------------------------------------
// Controllable Magenta core replacement
// ---------------------------------------------------------------------------

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

const core = {
  requestsByUrl: new Map(),     // url -> [{promise, resolve, reject, settled}]
  playersCreated: [],           // every fake player instance, in creation order
  sampleLoads: [],              // [{player, url, seq, promise, resolve, settled}]
};

class FakePlayer {
  constructor(_playClick, callbackObject) {
    this.callbackObject = callbackObject;
    this._state = 'stopped';
    this.ended = deferred();
    core.playersCreated.push(this);
  }
  isPlaying() { return this._state !== 'stopped'; }
  getPlayState() { return this._state; }
  start(seq) {
    this._state = 'started';
    this.startedSequence = seq;
    return this.ended.promise;
  }
  stop() { this._state = 'stopped'; }
  pause() { this._state = 'paused'; }
  resume() { this._state = 'started'; }
  seekTo() {}
}

class FakeSoundFontPlayer extends FakePlayer {
  constructor(soundFontURL, _output, _programs, _drums, callbackObject) {
    super(false, callbackObject);
    this.soundFontURL = soundFontURL;
  }
  loadSamples(seq) {
    const d = deferred();
    const entry = {player: this, url: this.soundFontURL, seq, promise: d.promise,
                   resolve: d.resolve, settled: false};
    core.sampleLoads.push(entry);
    return d.promise;
  }
}

class FakeVisualizer {
  constructor(sequence) {
    this.noteSequence = sequence;
    this.redrawCalls = 0;
    this.clearCalls = 0;
    core.visualizersCreated.push(this);
  }
  redraw() { this.redrawCalls++; return 0; }
  clearActiveNotes() { this.clearCalls++; }
}

// Magenta's three SVG visualizer classes are constructed differently, but our
// element only cares that construction succeeds and that the instance exposes
// `redraw` / `clearActiveNotes` / `noteSequence`.
class FakePianoRollSVGVisualizer extends FakeVisualizer {}
class FakeWaterfallSVGVisualizer extends FakeVisualizer {}
class FakeStaffSVGVisualizer extends FakeVisualizer {}

core.Player = FakePlayer;
core.SoundFontPlayer = FakeSoundFontPlayer;
core.PianoRollSVGVisualizer = FakePianoRollSVGVisualizer;
core.WaterfallSVGVisualizer = FakeWaterfallSVGVisualizer;
core.StaffSVGVisualizer = FakeStaffSVGVisualizer;
core.visualizersCreated = [];

core.urlToNoteSequence = (url) => {
  const d = deferred();
  const entry = {url, promise: d.promise, resolve: d.resolve, reject: d.reject, settled: false};
  if (!core.requestsByUrl.has(url)) {
    core.requestsByUrl.set(url, []);
  }
  core.requestsByUrl.get(url).push(entry);
  return d.promise;
};

function pendingRequests(url) {
  return core.requestsByUrl.get(url) || [];
}

function resolveUrl(url, ns) {
  const pending = pendingRequests(url).filter((r) => !r.settled);
  if (!pending.length) {
    throw new Error(`No pending MIDI request for ${url}`);
  }
  const entry = pending.shift();
  entry.settled = true;
  entry.resolve(ns);
}

function resolveSamples(url) {
  const pending = core.sampleLoads.filter((s) => s.url === url && !s.settled);
  if (!pending.length) {
    throw new Error(`No pending sample load for ${url}`);
  }
  const entry = pending[pending.length - 1];
  entry.settled = true;
  entry.resolve();
}

function resetCore() {
  core.requestsByUrl.clear();
  core.playersCreated.length = 0;
  core.sampleLoads.length = 0;
  core.visualizersCreated.length = 0;
}


// ---------------------------------------------------------------------------
// DOM + bundle setup
// ---------------------------------------------------------------------------

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  runScripts: 'outside-only',
  url: 'http://localhost/',
});
const {window} = dom;
const {document} = window;

// The UMD bundle takes Magenta from this global.
window.core = core;
window.eval(bundleSource);
const {PlayerElement, VisualizerElement} = window.midiPlayer;

function makeNs(totalTime, tag) {
  return {
    tag,
    totalTime,
    notes: [{startTime: 0, endTime: Math.min(1, totalTime), pitch: 60, velocity: 100}],
    tempos: [{time: 0, qpm: 120}],
  };
}

function createPlayer() {
  const element = document.createElement('midi-player');
  document.body.appendChild(element);
  return element;
}

function createVisualizer(type = 'piano-roll') {
  const element = document.createElement('midi-visualizer');
  element.setAttribute('type', type);
  document.body.appendChild(element);
  return element;
}

function controlsOf(player) {
  return player.shadowRoot.querySelector('.controls');
}

function loadEventsOf(player) {
  const events = [];
  player.addEventListener('load', () => events.push(player.noteSequence));
  return events;
}

// Let pending window timeouts (the coalescing timers) and promise chains run.
async function flush() {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}


// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------

let failures = 0;
let currentTest = '';

function check(description, fn) {
  try {
    fn();
    console.log(`  PASS  ${description}`);
  } catch (error) {
    failures++;
    console.log(`  FAIL  ${description}`);
    console.log(`        ${String(error.message).split('\n').join('\n        ')}`);
  }
}

async function scenario(name, fn) {
  currentTest = name;
  console.log(`\n${name}`);
  resetCore();
  document.body.innerHTML = '';
  try {
    await fn();
  } catch (error) {
    failures++;
    console.log(`  FAIL  scenario crashed: ${error && error.stack ? error.stack : error}`);
  }
}


// ---------------------------------------------------------------------------
// Scenario 1: rapidly switching src
// ---------------------------------------------------------------------------
await scenario('1. Rapid src switching only commits the latest request', async () => {
  const player = createPlayer();
  const loads = loadEventsOf(player);
  const nsA = makeNs(10, 'A');
  const nsB = makeNs(20, 'B');
  const nsC = makeNs(30, 'C');

  player.src = 'a.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));   // request A starts
  player.src = 'b.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));   // request B starts
  player.src = 'c.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));   // request C starts

  check('only one request is made per distinct src', () => {
    assert.equal(pendingRequests('a.mid').length, 1);
    assert.equal(pendingRequests('b.mid').length, 1);
    assert.equal(pendingRequests('c.mid').length, 1);
  });

  // Resolve out of order: the newest first, then the superseded ones.
  resolveUrl('c.mid', nsC);
  await flush();
  check('newest request is committed', () => {
    assert.equal(player.noteSequence, nsC);
    assert.equal(controlsOf(player).classList.contains('loading'), false);
    assert.equal(controlsOf(player).classList.contains('frozen'), false);
    assert.equal(player.shadowRoot.querySelector('.seek-bar').max, '30');
    assert.equal(player.shadowRoot.querySelector('.total-time').textContent, '0:30');
  });

  resolveUrl('b.mid', nsB);
  resolveUrl('a.mid', nsA);
  await flush();

  check('late results from superseded requests do not overwrite the content', () => {
    assert.equal(player.noteSequence, nsC);
    assert.equal(player.shadowRoot.querySelector('.seek-bar').max, '30');
    assert.equal(player.shadowRoot.querySelector('.total-time').textContent, '0:30');
    assert.equal(controlsOf(player).classList.contains('loading'), false);
    assert.equal(controlsOf(player).classList.contains('error'), false);
  });

  check('only the winning load dispatches `load`', () => {
    assert.equal(loads.length, 1);
    assert.equal(loads[0], nsC);
  });

  check('only one player is installed for the final content', () => {
    assert.equal(core.playersCreated.length, 1);
    assert.equal(player.player, core.playersCreated[0]);
  });
});


// ---------------------------------------------------------------------------
// Scenario 1b: synchronous burst of src assignments
// ---------------------------------------------------------------------------
await scenario('1b. A synchronous burst of src assignments collapses to one load', async () => {
  const player = createPlayer();
  const loads = loadEventsOf(player);
  const nsLast = makeNs(42, 'last');

  player.src = 'one.mid';
  player.src = 'two.mid';
  player.src = 'three.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));

  check('only the final URL is fetched', () => {
    assert.equal(pendingRequests('one.mid').length, 0);
    assert.equal(pendingRequests('two.mid').length, 0);
    assert.equal(pendingRequests('three.mid').length, 1);
  });

  resolveUrl('three.mid', nsLast);
  await flush();

  check('final content, duration and loaded state are correct', () => {
    assert.equal(player.noteSequence, nsLast);
    assert.equal(player.shadowRoot.querySelector('.seek-bar').max, '42');
    assert.equal(controlsOf(player).classList.contains('loading'), false);
    assert.equal(loads.length, 1);
  });
});


// ---------------------------------------------------------------------------
// Scenario 2a: sound-font change while content is loading
// ---------------------------------------------------------------------------
await scenario('2a. Changing sound-font while src is loading keeps the content', async () => {
  const player = createPlayer();
  const loads = loadEventsOf(player);
  const ns = makeNs(12, 'sf-while-loading');

  player.soundFont = 'sf-original';
  player.src = 'sf-load.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));    // fetch starts
  player.soundFont = 'sf-changed';
  await new Promise((resolve) => setTimeout(resolve, 2));    // rebuild scheduled

  check('the in-flight content request is reused, not restarted', () => {
    assert.equal(pendingRequests('sf-load.mid').length, 1);
  });

  resolveUrl('sf-load.mid', ns);
  await flush();

  check('samples are loaded once for the latest SoundFont', () => {
    assert.equal(core.sampleLoads.length, 1);
    assert.equal(core.sampleLoads[0].url, 'sf-changed');
    assert.equal(controlsOf(player).classList.contains('loading'), true,
                 'still loading while samples are pending');
  });

  resolveSamples('sf-changed');
  await flush();

  check('content is retained and the player is usable', () => {
    assert.equal(player.noteSequence, ns);
    assert.equal(player.duration, 12);
    assert.equal(controlsOf(player).classList.contains('loading'), false);
    assert.equal(controlsOf(player).classList.contains('frozen'), false);
    assert.equal(loads.length, 1);
    assert.equal(player.player.soundFontURL, 'sf-changed');
  });

  check('no SoundFont player was built for the superseded setting', () => {
    const urls = core.playersCreated
        .filter((p) => p instanceof FakeSoundFontPlayer)
        .map((p) => p.soundFontURL);
    assert.deepEqual(urls, ['sf-changed']);
  });
});


// ---------------------------------------------------------------------------
// Scenario 2b: stale sample loads must not replace the new player
// ---------------------------------------------------------------------------
await scenario('2b. A stale SoundFont sample load cannot replace the new player', async () => {
  const player = createPlayer();
  const loads = loadEventsOf(player);
  const ns = makeNs(15, 'samples');

  player.soundFont = 'sf-slow';
  player.noteSequence = ns;
  await new Promise((resolve) => setTimeout(resolve, 2));    // sf-slow load starts

  player.soundFont = 'sf-fast';
  await new Promise((resolve) => setTimeout(resolve, 2));    // sf-fast load starts

  check('both sample loads are pending, newest last', () => {
    assert.deepEqual(core.sampleLoads.map((s) => s.url), ['sf-slow', 'sf-fast']);
  });

  // The new SoundFont finishes first, then the old one finishes late.
  resolveSamples('sf-fast');
  await flush();

  const installed = player.player;
  const loadsAfterNewest = loads.length;
  check('the newest player is installed and content is retained', () => {
    assert.ok(installed);
    assert.equal(installed.soundFontURL, 'sf-fast');
    assert.equal(player.noteSequence, ns);
    assert.equal(loads.length, 1);
  });

  resolveSamples('sf-slow');
  await flush();

  check('the late old sample load does not replace the installed player', () => {
    assert.equal(player.player, installed);
    assert.equal(player.player.soundFontURL, 'sf-fast');
    assert.equal(loads.length, loadsAfterNewest);
    assert.equal(controlsOf(player).classList.contains('loading'), false);
  });

  check('the superseded player was stopped', () => {
    const old = core.playersCreated.find((p) => p.soundFontURL === 'sf-slow');
    assert.ok(old);
    assert.notEqual(player.player, old);
    assert.equal(old.isPlaying(), false);
  });
});


// ---------------------------------------------------------------------------
// Scenario 3: player bound to a visualizer, then switching songs
// ---------------------------------------------------------------------------
await scenario('3. A bound visualizer follows the new song after switching', async () => {
  const player = createPlayer();
  const visualizer = createVisualizer();
  const loads = loadEventsOf(player);
  player.addVisualizer(visualizer);

  const nsA = makeNs(5, 'song-A');
  const nsB = makeNs(25, 'song-B');

  player.noteSequence = nsA;
  await flush();

  check('the visualizer displays the first song', () => {
    assert.equal(visualizer.noteSequence, nsA);
    assert.equal(visualizer.visualizer.noteSequence, nsA);
    assert.ok(visualizer.visualizer instanceof FakePianoRollSVGVisualizer);
  });

  const firstPlayer = player.player;
  const firstRenderedVisualizer = visualizer.visualizer;

  player.noteSequence = nsB;
  await flush();

  check('the visualizer is refreshed to the new song, not left on the old one', () => {
    assert.equal(player.noteSequence, nsB);
    assert.equal(visualizer.noteSequence, nsB);
    assert.equal(visualizer.visualizer.noteSequence, nsB);
    assert.notEqual(visualizer.visualizer, firstRenderedVisualizer);
    assert.equal(loads.length, 2);
    assert.equal(loads[1], nsB);
  });

  check('the old player instance was released and stopped', () => {
    assert.notEqual(player.player, firstPlayer);
    assert.equal(firstPlayer.isPlaying(), false);
  });

  // A late note callback from the released player must neither redraw nor
  // clear the new score.
  check('a stale player callback cannot touch the new visualization', () => {
    const redrawsBefore = visualizer.visualizer.redrawCalls;
    const clearsBefore = visualizer.visualizer.clearCalls;
    firstPlayer.callbackObject.run({startTime: 1, endTime: 2, pitch: 62, velocity: 90});
    assert.equal(visualizer.visualizer.redrawCalls, redrawsBefore);
    assert.equal(visualizer.visualizer.clearCalls, clearsBefore);
    assert.equal(visualizer.noteSequence, nsB);
  });

  check('the first rendered visualizer instance is no longer referenced', () => {
    assert.notEqual(visualizer.visualizer, firstRenderedVisualizer);
  });
});


// ---------------------------------------------------------------------------
// Scenario 4: the visualizer itself discards stale src requests
// ---------------------------------------------------------------------------
await scenario('4. The visualizer discards stale src requests', async () => {
  const visualizer = createVisualizer('waterfall');
  const nsX = makeNs(7, 'X');
  const nsY = makeNs(11, 'Y');

  visualizer.src = 'viz-x.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));
  visualizer.src = 'viz-y.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));

  resolveUrl('viz-y.mid', nsY);
  await flush();
  check('the newest src renders', () => {
    assert.equal(visualizer.noteSequence, nsY);
    assert.equal(visualizer.visualizer.noteSequence, nsY);
    assert.ok(visualizer.visualizer instanceof FakeWaterfallSVGVisualizer);
  });

  const rendered = visualizer.visualizer;
  resolveUrl('viz-x.mid', nsX);
  await flush();

  check('a late stale src result does not replace the rendered score', () => {
    assert.equal(visualizer.noteSequence, nsY);
    assert.equal(visualizer.visualizer, rendered);
    assert.equal(visualizer.visualizer.noteSequence, nsY);
  });
});


// ---------------------------------------------------------------------------
// Scenario 5: stopping while SoundFont samples are still preloading
// ---------------------------------------------------------------------------
await scenario('5. Stop during SoundFont sample preload cancels playback', async () => {
  const player = createPlayer();
  const ns = makeNs(6, 'preload');

  player.soundFont = 'sf-preload';
  player.noteSequence = ns;
  await new Promise((resolve) => setTimeout(resolve, 2));
  resolveSamples('sf-preload');
  await flush();

  const installed = player.player;
  check('the player is ready before playback', () => {
    assert.ok(installed);
    assert.equal(player.playing, false);
  });

  // Starting triggers another sample preload in `_start`; stop before it
  // resolves. Playback must not begin afterwards.
  player.start();
  await new Promise((resolve) => setTimeout(resolve, 2));
  player.stop();
  resolveSamples('sf-preload');
  await flush();

  check('playback never starts after the sample load resolves', () => {
    assert.equal(installed.isPlaying(), false);
    assert.equal(player.playing, false);
    assert.equal(controlsOf(player).classList.contains('playing'), false);
  });

  check('the player instance was released', () => {
    assert.equal(installed.isPlaying(), false);
  });
});


// ---------------------------------------------------------------------------
// Scenario 6: detaching and reattaching releases and re-acquires resources
// ---------------------------------------------------------------------------
await scenario('6. Detach releases the player; reattach rebuilds it', async () => {
  const player = createPlayer();
  const visualizer = createVisualizer();
  const loads = loadEventsOf(player);
  player.addVisualizer(visualizer);

  const ns = makeNs(9, 'detach');
  player.noteSequence = ns;
  await flush();

  const installed = player.player;
  check('player and visualizer are built while attached', () => {
    assert.ok(installed);
    assert.equal(visualizer.noteSequence, ns);
  });

  player.remove();
  check('removing the player stops and releases the instance', () => {
    assert.equal(installed.isPlaying(), false);
    assert.equal(player.player, null);
  });

  check('a stale callback from the released player is ignored', () => {
    const redraws = visualizer.visualizer.redrawCalls;
    const clears = visualizer.visualizer.clearCalls;
    installed.callbackObject.run({startTime: 0, endTime: 1, pitch: 60, velocity: 80});
    assert.equal(visualizer.visualizer.redrawCalls, redraws);
    assert.equal(visualizer.visualizer.clearCalls, clears);
  });

  const loadsBefore = loads.length;
  document.body.appendChild(player);
  await flush();

  check('reattaching rebuilds a player for the retained content', () => {
    assert.ok(player.player);
    assert.notEqual(player.player, installed);
    assert.equal(player.noteSequence, ns);
  });

  check('no extra network load is performed for retained content', () => {
    assert.equal(loads.length, loadsBefore + 1);
    assert.equal(loads[loads.length - 1], ns);
  });
});


// ---------------------------------------------------------------------------
// Scenario 7: assigning noteSequence while a src request is in flight
// ---------------------------------------------------------------------------
await scenario('7. Assigning noteSequence supersedes an in-flight src load', async () => {
  const player = createPlayer();
  const loads = loadEventsOf(player);
  const lateSrc = makeNs(40, 'late-src');
  const direct = makeNs(3, 'direct');

  player.src = 'slow.mid';
  await new Promise((resolve) => setTimeout(resolve, 2));

  player.noteSequence = direct;
  await flush();

  check('the directly assigned content wins immediately', () => {
    assert.equal(player.noteSequence, direct);
    assert.equal(player.duration, 3);
    assert.equal(controlsOf(player).classList.contains('loading'), false);
    assert.equal(loads.length, 1);
    assert.equal(loads[0], direct);
  });

  resolveUrl('slow.mid', lateSrc);
  await flush();

  check('the stale src response does not overwrite the assigned content', () => {
    assert.equal(player.noteSequence, direct);
    assert.equal(player.duration, 3);
    assert.equal(player.shadowRoot.querySelector('.seek-bar').max, '3');
    assert.equal(loads.length, 1);
  });
});


// ---------------------------------------------------------------------------
// Scenario 8: sound-font change after the content has loaded
// ---------------------------------------------------------------------------
await scenario('8. Changing sound-font after load keeps content and position', async () => {
  const player = createPlayer();
  const loads = loadEventsOf(player);
  const ns = makeNs(18, 'sf-after-load');

  player.soundFont = 'sf-first';
  player.noteSequence = ns;
  await new Promise((resolve) => setTimeout(resolve, 2));
  resolveSamples('sf-first');
  await flush();

  const first = player.player;
  player.currentTime = 0;   // not playing, just parks the seek bar
  check('content is loaded with the first SoundFont', () => {
    assert.ok(first instanceof FakeSoundFontPlayer);
    assert.equal(first.soundFontURL, 'sf-first');
    assert.equal(player.noteSequence, ns);
    assert.equal(loads.length, 1);
  });

  player.soundFont = 'sf-second';
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('loading state is shown while the new SoundFont samples load', () => {
    assert.equal(controlsOf(player).classList.contains('loading'), true);
    assert.equal(player.noteSequence, ns, 'content is retained during rebuild');
  });
  resolveSamples('sf-second');
  await new Promise((resolve) => setTimeout(resolve, 20));

  check('the player is rebuilt for the new SoundFont but content is kept', () => {
    assert.notEqual(player.player, first);
    assert.equal(player.player.soundFontURL, 'sf-second');
    assert.equal(player.noteSequence, ns);
    assert.equal(player.duration, 18);
    assert.equal(loads.length, 2);
    assert.equal(loads[1], ns);
    assert.equal(controlsOf(player).classList.contains('loading'), false);
  });

  player.soundFont = null;
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('switching to the oscillator synth also keeps the content', () => {
    assert.ok(player.player instanceof FakePlayer);
    assert.equal(player.noteSequence, ns);
    assert.equal(player.duration, 18);
  });
});


// ---------------------------------------------------------------------------
// Scenario 9: a deferred `visualizer` selector must not clear manual bindings
// ---------------------------------------------------------------------------
await scenario('9. A DOMContentLoaded-deferred binding keeps manual visualizers', async () => {
  // In a real browser the element is connected while `document.readyState` is
  // still "loading", so the (empty) visualizer selector is applied later, on
  // DOMContentLoaded. That must not wipe visualizers added via addVisualizer.
  const originalReadyState = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(document), 'readyState');
  Object.defineProperty(document, 'readyState', {
    configurable: true, get: () => 'loading',
  });
  try {
    const player = createPlayer();          // connected while "loading"
    const visualizer = createVisualizer();
    player.addVisualizer(visualizer);
    const ns = makeNs(6, 'deferred-binding');
    player.noteSequence = ns;
    await flush();

    check('the manual binding is applied', () => {
      assert.equal(visualizer.noteSequence, ns);
    });

    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await flush();

    check('DOMContentLoaded does not unbind manual visualizers', () => {
      assert.equal(player.visualizerListeners.has(visualizer), true);
      assert.equal(visualizer.noteSequence, ns);
    });

    player.noteSequence = makeNs(7, 'after-domcontentloaded');
    await flush();
    check('the binding still follows later song changes', () => {
      assert.equal(visualizer.noteSequence, player.noteSequence);
    });
  } finally {
    if (originalReadyState) {
      Object.defineProperty(document, 'readyState', originalReadyState);
    }
  }
});


// ---------------------------------------------------------------------------

console.log('');
if (failures) {
  console.log(`${failures} check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log('All lifecycle checks passed.');
}
