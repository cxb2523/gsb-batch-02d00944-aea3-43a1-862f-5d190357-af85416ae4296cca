/*
 * Acceptance test core for the EightBallGame state chain.
 *
 * ES3-style so the exact same file runs under:
 *   - Windows JScript (cscript //E:jscript tests/run-jscript.js)
 *   - any modern browser (open tests/acceptance.html, or include in console)
 *
 * It builds a deterministic fake table + fake clock, loads the REAL source
 * files (Ball.js, WhiteBall.js, Game.js, EightBallGame.js) and drives the real
 * EightBallGame state machine. No WebGL / physics engine is required.
 */
var globalScope = (typeof globalThis !== 'undefined') ? globalThis
                 : (typeof window !== 'undefined') ? window
                 : (typeof self !== 'undefined') ? self
                 : this;

globalScope.Acceptance = (function () {

// ---------------------------------------------------------------------------
// Minimal assert framework
// ---------------------------------------------------------------------------

function AssertionLog() {
  this.passed = 0;
  this.failed = 0;
  this.failures = [];
}
AssertionLog.prototype.ok = function (cond, message) {
  if (cond) {
    this.passed++;
  } else {
    this.failed++;
    this.failures.push(message);
    this.print('  FAIL: ' + message);
  }
};
AssertionLog.prototype.eq = function (actual, expected, message) {
  this.ok(actual === expected,
    message + ' (expected: ' + expected + ', got: ' + actual + ')');
};
AssertionLog.prototype.print = function (msg) {
  if (typeof WScript !== 'undefined') {
    WScript.Echo(msg);
  } else if (typeof console !== 'undefined' && console.log) {
    console.log(msg);
  }
};
AssertionLog.prototype.suite = function (name, fn) {
  this.print('');
  this.print('[suite] ' + name);
  fn();
};
AssertionLog.prototype.summary = function () {
  this.print('');
  this.print('--------------------------------------------------');
  this.print('PASSED: ' + this.passed + '   FAILED: ' + this.failed);
  if (this.failed === 0) {
    this.print('ALL ACCEPTANCE CHECKS PASSED');
  } else {
    this.print('FAILURES:');
    for (var i = 0; i < this.failures.length; i++) {
      this.print('  - ' + this.failures[i]);
    }
  }
  return this.failed === 0;
};

// ---------------------------------------------------------------------------
// Deterministic clock: replaces setTimeout / setInterval / clear*
// ---------------------------------------------------------------------------

// Globally monotonic timer id, shared by every FakeClock. A per-clock counter
// would collide across harnesses (each would start at 1), so clearing a new
// game's timer could silently hit a different clock's entry while a stale
// ticker on the active clock was never removed and kept rescheduling itself.
var fakeTimerIdSeq = 1;

function FakeClock() {
  this.now = 0;
  this.entries = []; // {id, at, interval, fn}
}
FakeClock.prototype.setTimeout = function (fn, delay) {
  var entry = { id: fakeTimerIdSeq++, at: this.now + delay, interval: 0, fn: fn };
  this.entries.push(entry);
  return entry.id;
};
FakeClock.prototype.setInterval = function (fn, period) {
  var entry = { id: fakeTimerIdSeq++, at: this.now + period, interval: period, fn: fn };
  this.entries.push(entry);
  return entry.id;
};
FakeClock.prototype.clear = function (id) {
  for (var i = 0; i < this.entries.length; i++) {
    if (this.entries[i].id === id) {
      // Remove outright (mirrors a real timer that can never fire again).
      this.entries.splice(i, 1);
      return;
    }
  }
};
/** Advance virtual time by `ms`, firing every due (possibly recurring) timer. */
FakeClock.prototype.tick = function (ms) {
  var deadline = this.now + ms;
  // Bound the loop so a misbehaving interval can never hang the runner.
  var guard = 100000;
  while (guard-- > 0) {
    var dueIdx = -1;
    var due = null;
    for (var i = 0; i < this.entries.length; i++) {
      var e = this.entries[i];
      if (e.at <= deadline && (due === null || e.at < due.at)) {
        due = e;
        dueIdx = i;
      }
    }
    if (due === null) {
      break;
    }
    this.now = due.at;
    var fn = due.fn;
    if (due.interval > 0) {
      due.at = this.now + due.interval; // recurring: reschedule in place
    } else {
      this.entries.splice(dueIdx, 1);   // one-shot: drop before firing
    }
    fn();
  }
  // Always reach the requested deadline even if nothing was due, so the next
  // timer keeps a correct relative time base.
  this.now = deadline;
};
/** Number of currently registered timers (all entries are live by design). */
FakeClock.prototype.liveCount = function () {
  return this.entries.length;
};

// ---------------------------------------------------------------------------
// Minimal THREE / CANNON stubs, just enough for the real source files
// ---------------------------------------------------------------------------

function FakeVec3(x, y, z) {
  this.x = typeof x === 'undefined' ? 0 : x;
  this.y = typeof y === 'undefined' ? 0 : y;
  this.z = typeof z === 'undefined' ? 0 : z;
}
FakeVec3.prototype.copy = function (other) {
  this.x = other.x;
  this.y = other.y;
  this.z = other.z;
  return this;
};
FakeVec3.prototype.set = function (x, y, z) {
  this.x = x;
  this.y = y;
  this.z = z;
  return this;
};
FakeVec3.prototype.normalize = function () {
  var len = Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z) || 1;
  this.x /= len;
  this.y /= len;
  this.z /= len;
  return this;
};
FakeVec3.prototype.scale = function (s, target) {
  var t = target || this;
  t.x = this.x * s;
  t.y = this.y * s;
  t.z = this.z * s;
  return t;
};
FakeVec3.prototype.vsub = function (other, target) {
  var t = target || this;
  t.x = this.x - other.x;
  t.y = this.y - other.y;
  t.z = this.z - other.z;
  return t;
};

function FakeBody() {
  this.velocity = new FakeVec3();
  this.angularVelocity = new FakeVec3();
  this.position = new FakeVec3();
  this.sleepState = 2; // CANNON.Body.SLEEPING by default (balls start at rest)
}
FakeBody.prototype.wakeUp = function () {
  this.sleepState = 0; // AWAKE
};
FakeBody.prototype.sleep = function () {
  this.sleepState = 2; // SLEEPING
  this.velocity.set(0, 0, 0);
  this.angularVelocity.set(0, 0, 0);
};
FakeBody.prototype.applyImpulse = function () {};

function FakeMaterial(name) {
  this.name = name;
}

var fakeCannon = {
  Vec3: FakeVec3,
  Body: function () { return new FakeBody(); },
  Material: FakeMaterial,
  Sphere: function (r) { this.radius = r; },
  World: function () {
    this.bodies = [];
    this.addBody = function (b) { this.bodies.push(b); };
    this.removeBody = function (b) {
      for (var i = 0; i < this.bodies.length; i++) {
        if (this.bodies[i] === b) {
          this.bodies.splice(i, 1);
          return;
        }
      }
    };
  },
  ContactMaterial: function () {},
  Quaternion: function () {
    this.setFromAxisAngle = function () {};
  }
};
fakeCannon.Body.SLEEPING = 2;
fakeCannon.Body.AWAKE = 0;
fakeCannon.Body.SLEEPY = 1;

var fakeThree = {
  Vector3: function (x, y, z) {
    this.x = typeof x === 'undefined' ? 0 : x;
    this.y = typeof y === 'undefined' ? 0 : y;
    this.z = typeof z === 'undefined' ? 0 : z;
  },
  Sphere: function (r) { this.radius = r; },
  SphereGeometry: function () {},
  MeshPhongMaterial: function () {},
  MeshBasicMaterial: function () {},
  Mesh: function () {
    this.position = new FakeVec3();
    this.quaternion = { copy: function () {} };
  },
  Geometry: function () {
    this.vertices = [];
    this.computeLineDistances = function () {};
    this.verticesNeedUpdate = false;
  },
  LineDashedMaterial: function () {},
  Line: function () {
    this.position = new FakeVec3();
    this.geometry = {
      vertices: [new FakeVec3(), new FakeVec3()],
      computeLineDistances: function () {},
      verticesNeedUpdate: false
    };
  },
  Color: function () {},
  AddOperation: 0,
  SmoothShading: 0,
  Ray: function (origin, dir) {
    this.origin = origin;
    this.direction = dir;
    this.isIntersectionSphere = function () { return false; };
    this.intersectBox = function () { return new FakeVec3(); };
    this.intersectSphere = function (sphere) { return sphere.center; };
  },
  Box3: function (min, max) { this.min = min; this.max = max; },
  CubeTextureLoader: function () {
    this.load = function (urls, cb) { return {}; };
  },
  TextureLoader: function () {
    this.load = function (url, cb) { if (cb) { cb({}); } };
  },
  DefaultLoadingManager: { onProgress: null },
  Scene: function () { this.add = function () {}; }
};
fakeThree.Vector3.prototype.set = function (x, y, z) {
  this.x = x; this.y = y; this.z = z;
  return this;
};
fakeThree.Vector3.prototype.copy = function (other) {
  this.x = other.x; this.y = other.y; this.z = other.z;
  return this;
};
fakeThree.Vector3.prototype.normalize = function () {
  var len = Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z) || 1;
  this.x /= len; this.y /= len; this.z /= len;
  return this;
};
fakeThree.Vector3.prototype.distanceTo = function (other) {
  return Math.sqrt(this.distanceToSquared(other));
};
fakeThree.Vector3.prototype.distanceToSquared = function (other) {
  var dx = this.x - other.x, dy = this.y - other.y, dz = this.z - other.z;
  return dx * dx + dy * dy + dz * dz;
};

// ---------------------------------------------------------------------------
// Fake DOM-backed GUI (same method names / HUD contract as js/Gui.js)
// ---------------------------------------------------------------------------

function FakeGui() {
  this.logs = [];
  this.timerUpdates = [];
  this.turnUpdates = [];
  this.ballUpdates = [];
  this.endGameShown = null;
  this.setupCount = 0;
}
FakeGui.prototype.setupGameHud = function () { this.setupCount++; };
FakeGui.prototype.log = function (str) { this.logs.push(str); };
FakeGui.prototype.UpdateTimer = function (v) { this.timerUpdates.push(v); };
FakeGui.prototype.updateTurn = function (str) { this.turnUpdates.push(str); };
FakeGui.prototype.updateBalls = function (arr, p1, p2) {
  this.ballUpdates.push({ onTable: arr.slice(0), p1: p1, p2: p2 });
};
FakeGui.prototype.showEndGame = function (str) { this.endGameShown = str; };
FakeGui.prototype.lastLog = function () {
  return this.logs.length ? this.logs[this.logs.length - 1] : null;
};
/** Clears every recorded HUD value, so a new match starts from a clean slate. */
FakeGui.prototype.reset = function () {
  this.logs = [];
  this.timerUpdates = [];
  this.turnUpdates = [];
  this.ballUpdates = [];
  this.endGameShown = null;
  this.setupCount = 0;
};

// ---------------------------------------------------------------------------
// Global timer scheduler
//
// The production code calls the *global* setTimeout/setInterval. We install
// ONE global scheduler that forwards to the active FakeClock. The scenarios
// run on a single Harness (the production game is a global singleton), so the
// clock stays constant; the production game's generation guard is the
// backstop that makes any stale, already-queued callback a no-op once its
// turn or match has been torn down.
// ---------------------------------------------------------------------------

var timerGlobalsInstalled = false;
var activeClock = null;

function installTimerGlobals() {
  if (timerGlobalsInstalled) {
    return;
  }
  timerGlobalsInstalled = true;

  var globalObj = (typeof globalThis !== 'undefined') ? globalThis
                 : (typeof window !== 'undefined') ? window
                 : (typeof self !== 'undefined') ? self
                 : this;

  globalObj.setTimeout = function (fn, delay) {
    return activeClock.setTimeout(fn, delay);
  };
  globalObj.setInterval = function (fn, period) {
    return activeClock.setInterval(fn, period);
  };
  globalObj.clearTimeout = function (id) {
    if (activeClock) { activeClock.clear(id); }
  };
  globalObj.clearInterval = function (id) {
    if (activeClock) { activeClock.clear(id); }
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function Harness() {
  installTimerGlobals();

  // Each harness owns an independent deterministic clock and makes it active.
  this.clock = new FakeClock();
  activeClock = this.clock;

  this.assert = new AssertionLog();
  this.gui = new FakeGui();

  THREE = fakeThree;
  CANNON = fakeCannon;
  scene = new THREE.Scene();
  world = new CANNON.World();
  controls = { getAzimuthalAngle: function () { return 0; } };
  // Game's constructor calls `new Table()`; use a no-op constructor that still
  // carries the static dimensions referenced by balls / WhiteBall.
  Table = function () {};
  Table.LEN_X = 274.32;
  Table.LEN_Z = 137.16;
  gui = this.gui;
  // main.js creates these globals; Ball.createMesh / WhiteBall rely on them.
  textureLoader = new THREE.TextureLoader();
  game = null;
  eightballgame = null;
  debug = false;
}

/** Makes this harness's clock and GUI the active globals again. */
Harness.prototype.activate = function () {
  activeClock = this.clock;
  gui = this.gui;
};

/** Builds the real Game (real Ball/WhiteBall classes) and a real EightBallGame. */
Harness.prototype.newGame = function () {
  this.activate(); // ensure timers created by this game land on our clock
  this.gui.reset(); // each match starts with a clean HUD record
  game = new Game();
  eightballgame = new EightBallGame();
  this.eg = eightballgame;
  return this.eg;
};

/** Runs the initial start-delay so the first turn is open. */
Harness.prototype.openFirstTurn = function () {
  this.clock.tick(EightBallGame.START_DELAY);
};

Harness.prototype.shoot = function () {
  this.eg.hitButtonClicked(50);
};

/** Marks every ball awake (simulating post-strike motion). */
Harness.prototype.setBallsMoving = function () {
  for (var i = 0; i < game.balls.length; i++) {
    game.balls[i].rigidBody.wakeUp();
  }
};

/** Marks every on-table ball sleeping (simulating the end of motion). */
Harness.prototype.setBallsResting = function () {
  for (var i = 0; i < game.balls.length; i++) {
    game.balls[i].rigidBody.sleep();
  }
};

/** Pockets a colored ball through the real Ball.onEnterHole path. */
Harness.prototype.pocketColored = function (number) {
  var ball = this.findBall(number + 'ball');
  if (!ball) {
    throw new Error('ball ' + number + ' not found on table');
  }
  ball.fallen = true;
  ball.onEnterHole();
};

/** Scratches the cue ball through the real WhiteBall.onEnterHole path. */
Harness.prototype.scratchWhite = function () {
  var white = game.balls[0];
  white.fallen = true;
  white.onEnterHole(); // respots and resets fallen
};

Harness.prototype.findBall = function (name) {
  for (var i = 0; i < game.balls.length; i++) {
    if (game.balls[i].name === name) {
      return game.balls[i];
    }
  }
  return null;
};

/** Lets the 30ms rest watcher run (it only settles once balls rest). */
Harness.prototype.pumpWatcher = function () {
  this.clock.tick(EightBallGame.REST_POLL_INTERVAL);
};

/** Runs the 1s transition between two turns. */
Harness.prototype.pumpTransition = function () {
  this.clock.tick(EightBallGame.TRANSITION_DELAY);
};

/** Runs the full 30s turn countdown into the timeout switch + next turn. */
Harness.prototype.runCountdownToTimeout = function () {
  this.clock.tick((EightBallGame.TURN_DURATION + 1) * 1000 +
                  EightBallGame.TRANSITION_DELAY);
};

return {
  Harness: Harness,
  FakeClock: FakeClock,
  fakeCannon: fakeCannon,
  fakeThree: fakeThree
};

})();
