/*
 * Local verification harness for game.js.
 *
 * game.js is a browser script, so this test runs it inside a small fake DOM
 * (Node's vm module) and then drives the real pause/resume/restart/game-over
 * and ball-reset code paths with fake hand-tracking results.
 *
 * Run with:  node tests/run-tests.js
 * (No dependencies, no network, no browser.)
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* ------------------------------------------------------------------ */
/* Minimal DOM stubs                                                   */
/* ------------------------------------------------------------------ */

const noop = () => {};

function makeClassList() {
  const classes = new Set();
  return {
    add: (...names) => names.forEach((n) => classes.add(n)),
    remove: (...names) => names.forEach((n) => classes.delete(n)),
    contains: (name) => classes.has(name),
    toggle: (name) => (classes.has(name) ? classes.delete(name) : classes.add(name)),
  };
}

function makeContext2D() {
  const ctx = {};
  const methods = [
    'clearRect', 'fillRect', 'strokeRect', 'save', 'restore', 'beginPath',
    'closePath', 'rect', 'arc', 'fill', 'stroke', 'moveTo', 'lineTo',
    'fillText', 'strokeText', 'translate', 'rotate', 'scale', 'drawImage',
  ];
  methods.forEach((m) => { ctx[m] = noop; });
  ctx.measureText = () => ({ width: 0 });
  return ctx;
}

function makeElement(tagName = 'div') {
  const el = {
    tagName: String(tagName).toUpperCase(),
    id: '',
    className: '',
    style: {},
    children: [],
    parentNode: null,
    textContent: '',
    innerHTML: '',
    width: 0,
    height: 0,
    autoplay: false,
    playsInline: false,
    muted: false,
    srcObject: null,
    onloadedmetadata: null,
    onerror: null,
    classList: makeClassList(),
    appendChild(child) {
      if (child && child.parentNode) child.remove();
      this.children.push(child);
      if (child) child.parentNode = this;
      return child;
    },
    insertBefore(child, reference) {
      const index = reference ? this.children.indexOf(reference) : -1;
      if (index >= 0) this.children.splice(index, 0, child);
      else this.children.push(child);
      if (child) child.parentNode = this;
      return child;
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      if (child) child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getContext() { return makeContext2D(); },
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    getAttribute() { return null; },
    focus() {},
    play() { return Promise.resolve(); },
  };
  return el;
}

function createDocumentStub() {
  const byId = new Map();
  const container = makeElement('div');
  container.className = 'game-container';

  return {
    body: makeElement('body'),
    getElementById(id) {
      if (!byId.has(id)) {
        const el = makeElement('div');
        el.id = id;
        byId.set(id, el);
      }
      return byId.get(id);
    },
    createElement(tag) { return makeElement(tag); },
    querySelector(selector) {
      if (selector === '.game-container') return container;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
    _container: container,
  };
}

/* ------------------------------------------------------------------ */
/* Load game.js into a vm context                                      */
/* ------------------------------------------------------------------ */

function loadGame() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'game.js'), 'utf8');

  // Expose the module-level bindings the tests need. `let`/`const` at the top
  // level of a vm script are not attached to the global object, so the bridge
  // has to be evaluated in the same scope.
  const bridge = `
;globalThis.__game = {
  gameState,
  GameStatus,
  HAND_LOST_THRESHOLD,
  bricks,
  updateGame,
  restartGame,
  handleGameOver,
  handleBallMiss,
  createHandGestureProcessor,
  setGameStatus,
  syncPauseOverlay,
  initBricks,
  resetBall,
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
  BALL_RADIUS,
  PADDLE_BOTTOM_OFFSET,
  BRICK_WIDTH,
  BRICK_HEIGHT,
  BRICK_ROW_COUNT,
  BRICK_COLUMN_COUNT,
  get pauseOverlay() { return pauseOverlay; },
  get container() { return document.querySelector('.game-container'); }
};
`;

  const documentStub = createDocumentStub();
  const context = {
    console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
    document: documentStub,
    performance: { now: () => Date.now() },
    navigator: {},           // setupHandTracking fails gracefully without a camera
    requestAnimationFrame: () => 1, // the loop is driven manually via updateGame()
    cancelAnimationFrame: noop,
    setTimeout,
    clearTimeout,
    prompt: () => null,
    fetch: () => Promise.reject(new Error('network disabled in tests')),
    window: {
      innerWidth: 700,
      config: { HIGHSCORE_URL: 'https://example.invalid/scores' },
      Hands: function Hands() {},
    },
  };
  context.globalThis = context;
  context.self = context;

  vm.createContext(context);
  vm.runInContext(source + bridge, context, { filename: 'game.js' });
  return { game: context.__game, document: documentStub };
}

/* ------------------------------------------------------------------ */
/* Tiny test runner                                                    */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    process.stdout.write(`  ok   - ${name}\n`);
  } catch (error) {
    failures.push({ name, error });
    process.stdout.write(`  FAIL - ${name}\n`);
    process.stdout.write(`         ${error && error.message ? error.message : error}\n`);
    if (error && error.stack) {
      const frame = error.stack.split('\n').slice(1, 4).join('\n         ');
      process.stdout.write(`         ${frame}\n`);
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || 'expected condition to be true');
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'value mismatch'}: expected ${expected}, got ${actual}`);
  }
}

function assertClose(actual, expected, epsilon, message) {
  if (Math.abs(actual - expected) > epsilon) {
    throw new Error(`${message || 'value mismatch'}: expected ~${expected}, got ${actual}`);
  }
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const NO_HAND = { multiHandLandmarks: [] };
const HAND_AT_CENTER = { multiHandLandmarks: [[{ x: 0.5, y: 0.5 }]] };

function noHand(n = 1) {
  return Array.from({ length: n }, () => NO_HAND);
}

// Each game.js load is a fresh module instance, so tests are independent.
function freshGame() {
  const { game, document } = loadGame();
  // A deterministic clock keeps the gesture throttle out of the way.
  let clock = 0;
  const processor = game.createHandGestureProcessor({
    processInterval: 0,
    now: () => clock++,
  });
  const overlay = () => game.pauseOverlay;
  const overlayDisplay = () => (game.pauseOverlay ? game.pauseOverlay.style.display : 'none');
  const feed = (results) => processor(results);
  const feedMissing = (n) => {
    let paused = false;
    for (let i = 0; i < n; i += 1) paused = processor(NO_HAND).paused || paused;
    return paused;
  };
  return { game, document, feed, feedMissing, overlay, overlayDisplay };
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

test('pause happens only after the no-hand threshold is exceeded', () => {
  const { game, feedMissing, overlayDisplay } = freshGame();
  game.restartGame();
  assertEqual(game.gameState.status, game.GameStatus.PLAYING, 'restart should start play');

  feedMissing(game.HAND_LOST_THRESHOLD);
  assertEqual(
    game.gameState.status,
    game.GameStatus.PLAYING,
    'at exactly the threshold the game must still be running'
  );
  assertEqual(overlayDisplay(), 'none', 'overlay must stay hidden at the threshold');

  feedMissing(1);
  assertEqual(game.gameState.status, game.GameStatus.PAUSED, 'one frame past threshold must pause');
  assertEqual(overlayDisplay(), 'block', 'overlay must be visible while hand-paused');
});

test('paused game does not advance the ball or bricks', () => {
  const { game } = freshGame();
  game.restartGame();

  // Park the ball inside the first brick and freeze the match.
  const brickX = game.bricks[0];
  const brickY = game.bricks[1];
  game.gameState.ball.x = brickX + game.BRICK_WIDTH / 2;
  game.gameState.ball.y = brickY + game.BRICK_HEIGHT / 2;
  game.gameState.ball.dx = 0;
  game.gameState.ball.dy = 0;

  const ballBefore = { x: game.gameState.ball.x, y: game.gameState.ball.y };
  const scoreBefore = game.gameState.stats.score;
  const bricksBefore = game.gameState.stats.bricksRemaining;

  game.setGameStatus(game.GameStatus.PAUSED);
  for (let i = 0; i < 30; i += 1) game.updateGame();

  assertEqual(game.bricks[2], 1, 'brick must remain intact while paused');
  assertEqual(game.gameState.stats.score, scoreBefore, 'score must not change while paused');
  assertEqual(
    game.gameState.stats.bricksRemaining,
    bricksBefore,
    'brick count must not change while paused'
  );
  assertEqual(game.gameState.ball.x, ballBefore.x, 'ball x must not move while paused');
  assertEqual(game.gameState.ball.y, ballBefore.y, 'ball y must not move while paused');
});

test('hand return resumes automatically and preserves score/level/bricks', () => {
  const { game, feed, feedMissing } = freshGame();
  game.restartGame();

  game.gameState.level = 2;
  game.gameState.stats.score = 12;
  game.gameState.stats.bricksRemaining = 9;
  game.gameState.ball.x = 123;
  game.gameState.ball.y = 456;
  game.gameState.ball.dx = 3;
  game.gameState.ball.dy = -4;

  feedMissing(game.HAND_LOST_THRESHOLD + 1);
  assertEqual(game.gameState.status, game.GameStatus.PAUSED, 'should be paused first');

  const ballBefore = { x: game.gameState.ball.x, y: game.gameState.ball.y };

  feed(HAND_AT_CENTER);
  assertEqual(game.gameState.status, game.GameStatus.PLAYING, 'hand return should resume');
  assertEqual(game.gameState.stats.score, 12, 'score must survive pause/resume');
  assertEqual(game.gameState.level, 2, 'level must survive pause/resume');
  assertEqual(game.gameState.stats.bricksRemaining, 9, 'bricks must survive pause/resume');
  assertEqual(game.gameState.ball.x, ballBefore.x, 'ball x must not teleport on resume');
  assertEqual(game.gameState.ball.y, ballBefore.y, 'ball y must not teleport on resume');

  game.updateGame();
  assert(
    game.gameState.ball.x !== ballBefore.x || game.gameState.ball.y !== ballBefore.y,
    'ball should move again after resuming'
  );
});

test('restart clears the pause overlay and the stale no-hand count', () => {
  const { game, feedMissing, overlayDisplay } = freshGame();
  game.restartGame();

  feedMissing(game.HAND_LOST_THRESHOLD + 1);
  assertEqual(game.gameState.status, game.GameStatus.PAUSED, 'precondition: paused');

  game.restartGame();
  assertEqual(game.gameState.status, game.GameStatus.PLAYING, 'restart must start play');
  assertEqual(overlayDisplay(), 'none', 'restart must hide the pause overlay');
  assertEqual(game.gameState.handLostFrames, 0, 'restart must clear the miss counter');

  // A fresh match must not pause on the very next frame because of old frames.
  feedMissing(1);
  assertEqual(game.gameState.status, game.GameStatus.PLAYING, 'one miss after restart must not pause');
  // The counter must restart from zero: 1 + (threshold - 1) frames is still
  // exactly at the threshold, which must not pause.
  feedMissing(game.HAND_LOST_THRESHOLD - 1);
  assertEqual(
    game.gameState.status,
    game.GameStatus.PLAYING,
    'exactly the threshold since restart is still playing'
  );
  feedMissing(1);
  assertEqual(game.gameState.status, game.GameStatus.PAUSED, 'counter must start from zero after restart');
});

test('game over clears the pause overlay and the no-hand counter', () => {
  const { game, feedMissing, overlayDisplay } = freshGame();
  game.restartGame();

  feedMissing(game.HAND_LOST_THRESHOLD + 1);
  assertEqual(game.gameState.status, game.GameStatus.PAUSED, 'precondition: paused');
  assertEqual(overlayDisplay(), 'block', 'precondition: overlay visible');

  game.handleGameOver();
  assertEqual(game.gameState.status, game.GameStatus.GAME_OVER, 'game over status');
  assertEqual(overlayDisplay(), 'none', 'game over must hide the pause overlay');
  assertEqual(game.gameState.handLostFrames, 0, 'game over must clear the miss counter');

  feedMissing(120);
  assertEqual(
    game.gameState.status,
    game.GameStatus.GAME_OVER,
    'missing hands after game over must not change status'
  );
  assertEqual(overlayDisplay(), 'none', 'overlay must stay hidden after game over');

  game.restartGame();
  assertEqual(game.gameState.status, game.GameStatus.PLAYING, 'play again starts a live match');
  assertEqual(overlayDisplay(), 'none', 'play again keeps the overlay hidden');
  assertEqual(game.gameState.handLostFrames, 0, 'play again clears the counter');
});

test('ball loss resets the ball on the paddle at the current level speed', () => {
  const { game } = freshGame();
  game.restartGame();

  const levelSpeed = 7.7; // speed after one level-up
  game.gameState.ball.speed = levelSpeed;
  game.gameState.ball.dx = 99;   // stale residual velocity
  game.gameState.ball.dy = -99;
  game.gameState.ball.x = 5;     // stale position
  game.gameState.ball.y = 5;
  game.gameState.paddle.x = 300;

  const livesBefore = game.gameState.lives;
  game.handleBallMiss();

  assertEqual(game.gameState.lives, livesBefore - 1, 'a miss costs exactly one life');
  assertClose(
    game.gameState.ball.x,
    game.gameState.paddle.x + game.gameState.paddle.width / 2,
    1e-6,
    'new ball must start at the paddle centre'
  );
  assertClose(
    game.gameState.ball.y,
    game.gameState.paddle.y - game.gameState.ball.radius,
    1e-6,
    'new ball must start just above the paddle'
  );

  const speed = Math.hypot(game.gameState.ball.dx, game.gameState.ball.dy);
  assertClose(speed, levelSpeed, 1e-6, 'new ball must keep the current level speed');
  assert(game.gameState.ball.dy < 0, 'new ball must travel upward');
});

test('ball reset direction is random but speed is constant across resets', () => {
  const { game } = freshGame();
  game.restartGame();

  let sawLeft = false;
  let sawRight = false;
  for (let i = 0; i < 200; i += 1) {
    game.gameState.ball.dx = 42; // poison the residual velocity
    game.gameState.ball.dy = 42;
    game.gameState.paddle.x = 100 + (i % 50);
    game.resetBall();
    const speed = Math.hypot(game.gameState.ball.dx, game.gameState.ball.dy);
    assertClose(speed, game.gameState.ball.speed, 1e-6, 'speed must equal level speed');
    assertClose(
      game.gameState.ball.x,
      game.gameState.paddle.x + game.gameState.paddle.width / 2,
      1e-6,
      'x must follow the paddle'
    );
    if (game.gameState.ball.dx < 0) sawLeft = true;
    if (game.gameState.ball.dx > 0) sawRight = true;
  }
  assert(sawLeft && sawRight, 'reset direction should vary between left and right');
});

test('a missed ball is not advanced on the same frame and cannot double-count', () => {
  const { game } = freshGame();
  game.restartGame();

  game.gameState.paddle.x = 200;
  game.gameState.ball.x = 0;                              // outside the paddle
  game.gameState.ball.y = game.CANVAS_HEIGHT + game.BALL_RADIUS + 10;
  game.gameState.ball.dx = 0;
  game.gameState.ball.dy = game.gameState.ball.speed;

  const livesBefore = game.gameState.lives;
  game.updateGame();

  assertEqual(game.gameState.lives, livesBefore - 1, 'exactly one life lost');
  assertClose(
    game.gameState.ball.y,
    game.gameState.paddle.y - game.gameState.ball.radius,
    1e-6,
    'the fresh ball must not be advanced on the miss frame'
  );

  const livesAfterMiss = game.gameState.lives;
  for (let i = 0; i < 5; i += 1) game.updateGame();
  assertEqual(game.gameState.lives, livesAfterMiss, 'no repeated life loss after a reset');
});

test('game over via the last life freezes the loop and hides the overlay', () => {
  const { game, overlayDisplay } = freshGame();
  game.restartGame();

  game.gameState.lives = 1;
  game.gameState.paddle.x = 200;
  game.gameState.ball.x = 0;
  game.gameState.ball.y = game.CANVAS_HEIGHT + game.BALL_RADIUS + 10;
  game.gameState.ball.dx = 0;
  game.gameState.ball.dy = game.gameState.ball.speed;

  game.updateGame();
  assertEqual(game.gameState.lives, 0, 'last life consumed');
  assertEqual(game.gameState.status, game.GameStatus.GAME_OVER, 'status must become game over');
  assertEqual(overlayDisplay(), 'none', 'pause overlay must not cover the game over screen');

  const ballX = game.gameState.ball.x;
  const ballY = game.gameState.ball.y;
  for (let i = 0; i < 20; i += 1) game.updateGame();
  assertEqual(game.gameState.ball.x, ballX, 'ball must stay frozen after game over');
  assertEqual(game.gameState.ball.y, ballY, 'ball must stay frozen after game over');
});

test('the start screen keeps the game idle until the first palm', () => {
  const { game, feed } = freshGame();
  assertEqual(game.gameState.status, game.GameStatus.IDLE, 'initial status is idle');

  game.gameState.modalDismissed = true;
  feed(HAND_AT_CENTER);
  assertEqual(game.gameState.status, game.GameStatus.PLAYING, 'first palm starts the match');

  const speed = Math.hypot(game.gameState.ball.dx, game.gameState.ball.dy);
  assertClose(speed, game.gameState.ball.speed, 1e-6, 'serve must use the level speed');
});

/* ------------------------------------------------------------------ */

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length > 0) {
  process.exitCode = 1;
}
