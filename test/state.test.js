/* eslint-disable */
/**
 * Local verification of the cancelable state-convergence chain. Runs in
 * plain Node (no browser, no dependencies):
 *
 *   node test/state.test.js
 *
 * Covered scenarios:
 *  1. After a new game, a worker reply from the old round must not touch
 *     the new board, and the loading indicator is released.
 *  2. While paused, clicks must neither deal the first mines nor start
 *     the stopwatch (both worker and synchronous branches).
 *  3. After resume, the stopwatch continues from the pre-pause value and
 *     no duplicate interval is ever stacked.
 *  4. The synchronous (no Worker) branch honors the same round constraints.
 *  5. Difficulty levels, custom size caps and best-time records still work.
 */
'use strict';

const assert = require('assert');
const { createEnv, jQuery } = require('./env');

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log('  ✓ ' + name);
    });
}

function cell($, x, y) {
  return $('#minesweeper').find('.cell[data-coord="' + x + ',' + y + '"]');
}

function leftClickCell(env, x, y) {
  let target = cell(env.$, x, y);
  let root = env.$('#minesweeper');
  root.trigger('mousedown', { target: target._first(), which: 1 });
  root.trigger('mouseup', { target: target._first(), which: 1 });
  env.clock.fireTimeouts();
}

function clickButton(env, selector) {
  env.$(selector).trigger('click', { which: 1 });
}

function setLevel(env, value) {
  let select = env.$('#level');
  select.val(value);
  select.trigger('change');
}

function setCustomInputs(env, dimX, dimY, numMines) {
  env.$('#dim_x').val(dimX);
  env.$('#dim_y').val(dimY);
  env.$('#numMines').val(numMines);
}

function timerValue(env) {
  return parseInt(env.$('#timer').val(), 10);
}

// Whether the game's stopwatch interval is currently registered with the
// fake clock (the unrelated 150ms cleanup interval is ignored).
function stopwatchRunning(env) {
  return env.ms.timer !== null && env.clock.intervals.has(env.ms.timer);
}

function countCells(env) {
  return env.$('#minesweeper').find('.cell').length;
}

// Arrays returned across the VM boundary have a different prototype, so
// compare their contents explicitly instead of deepStrictEqual.
function assertBoardSize(env, expected, message) {
  let actual = env.ms.options.boardSize;
  assert.strictEqual(actual.length, expected.length, message);
  expected.forEach((v, i) => {
    assert.strictEqual(actual[i], v, message);
  });
}

async function main() {
  // ---------------------------------------------------------------------
  console.log('1. Stale worker replies after a new game are discarded');
  await test('new game increments the round id and clears pending jobs', () => {
    let env = createEnv();
    let firstRound = env.ms.roundId;
    assert.strictEqual(firstRound, 1, 'initial board is round 1');
    setLevel(env, 'intermediate');
    assert.strictEqual(env.ms.roundId, firstRound + 1);
    assert.strictEqual(
      Object.keys(env.ms.pendingJobs).length,
      0,
      'new game clears all in-flight jobs'
    );
  });

  await test('held old-round reply cannot overwrite the new board', () => {
    let env = createEnv();
    let worker = env.worker;
    worker.autoDeliver = false;

    // First click on the beginner board: mines dealt, job held in flight.
    leftClickCell(env, 4, 4);
    assert.strictEqual(env.ms.minesDealt, true);
    let heldJobs = worker.sent.filter((j) => j.type === 'touch_adjacent');
    assert.strictEqual(heldJobs.length, 1);
    let oldRound = heldJobs[0].roundId;
    assert.strictEqual(oldRound, 1);
    assert.ok(
      env.$('.ajax-loading').hasClass('invisible') === false,
      'spinner visible while a job is in flight'
    );

    // Player switches game before the worker answers. From here on the
    // worker is responsive again; only the round-1 reply is deliberately
    // held back to arrive late.
    worker.autoDeliver = true;
    setLevel(env, 'intermediate');
    assert.strictEqual(env.ms.roundId, 2);
    assert.strictEqual(
      env.ms.minesDealt,
      false,
      'minesDealt reset on new game'
    );
    assert.strictEqual(env.ms.timer, null, 'stopwatch torn down on new game');
    assert.strictEqual(env.ms.paused, false);
    assertBoardSize(env, [16, 16]);

    // Now the stale round-1 reply arrives.
    worker.deliverHeld();

    assert.strictEqual(env.ms.roundId, 2, 'round id unchanged by stale reply');
    assertBoardSize(
      env,
      [16, 16],
      'stale reply did not restore the old board size'
    );
    assert.strictEqual(
      env.ms.minesDealt,
      false,
      'stale reply did not paint/mutate the new grid'
    );
    let unknownCells = env.$('#minesweeper').find('.cell.unknown').length;
    assert.strictEqual(
      unknownCells,
      countCells(env),
      'new board still untouched'
    );
    assert.ok(
      env.$('.ajax-loading').hasClass('invisible'),
      'loading animation released when stale reply is dropped'
    );
  });

  await test('fresh round-2 replies still apply after stale ones were dropped', () => {
    let env = createEnv();
    let worker = env.worker;
    worker.autoDeliver = false;
    leftClickCell(env, 4, 4);
    setLevel(env, 'intermediate');
    worker.deliverHeld(); // stale round 1

    worker.autoDeliver = true;
    leftClickCell(env, 8, 8); // round 2 click, auto-delivered
    assert.strictEqual(env.ms.minesDealt, true);
    let opened = env.$('#minesweeper').find('.cell.number, .cell.open').length;
    assert.ok(opened > 0, 'current-round reply still paints cells');
  });

  // ---------------------------------------------------------------------
  console.log('\n2. Pause blocks mine dealing and the stopwatch');
  await test('click while paused deals no mines and starts no timer (worker)', () => {
    let env = createEnv();
    // A running stopwatch is required before pause is possible via the UI.
    leftClickCell(env, 4, 4);
    assert.strictEqual(env.ms.minesDealt, true);
    env.ms.pauseGame();
    assert.strictEqual(env.ms.paused, true);
    assert.strictEqual(env.ms.timer, null);
    assert.ok(env.ms.board.hasClass('paused'));

    let cellsBefore = countCells(env);
    let unknownBefore = env.$('#minesweeper').find('.cell.unknown').length;
    // Clicks on every reachable cell while paused must be no-ops.
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 9; x++) {
        leftClickCell(env, x, y);
      }
    }
    assert.strictEqual(env.ms.timer, null, 'pause never re-armed the timer');
    assert.strictEqual(timerValue(env), 0);
    assert.strictEqual(
      env.$('#minesweeper').find('.cell.unknown').length,
      unknownBefore,
      'no cell changed state while paused'
    );
    assert.strictEqual(countCells(env), cellsBefore);
  });

  await test('pausing a fresh board and clicking leaves mines undealt', () => {
    let env = createEnv();
    // Directly pause before any click, mirroring the internal paused state.
    env.ms.pauseGame();
    assert.strictEqual(env.ms.paused, true);
    leftClickCell(env, 0, 0);
    leftClickCell(env, 8, 8);
    assert.strictEqual(
      env.ms.minesDealt,
      false,
      'first mine placement never happens while paused'
    );
    assert.strictEqual(env.ms.timer, null);

    env.ms.resumeGame();
    assert.strictEqual(env.ms.paused, false);
    leftClickCell(env, 0, 0);
    assert.strictEqual(
      env.ms.minesDealt,
      true,
      'mines are dealt on the first click after resume'
    );
    assert.ok(env.ms.timer !== null, 'stopwatch starts after resume');
  });

  // ---------------------------------------------------------------------
  console.log('\n3. Resume continues the stopwatch without stacking timers');
  await test('timer value survives pause/resume and advances continuously', () => {
    let env = createEnv();
    leftClickCell(env, 4, 4);
    let intervalHandle = env.ms.timer;
    assert.ok(intervalHandle, 'stopwatch started on first click');

    env.clock.tickTimes(3);
    assert.strictEqual(timerValue(env), 3);

    env.ms.pauseGame();
    assert.strictEqual(timerValue(env), 3, 'paused value frozen');
    assert.strictEqual(env.ms.timer, null);
    env.clock.tickTimes(5);
    assert.strictEqual(timerValue(env), 3, 'frozen value does not advance');
    assert.strictEqual(
      stopwatchRunning(env),
      false,
      'no interval left running'
    );

    env.ms.resumeGame();
    assert.strictEqual(timerValue(env), 3, 'resumes from pre-pause value');
    let newHandle = env.ms.timer;
    assert.ok(newHandle, 'new interval armed on resume');
    assert.notStrictEqual(newHandle, intervalHandle);
    assert.strictEqual(stopwatchRunning(env), true);

    // Repeated resume calls must not stack a second interval.
    env.ms.resumeGame();
    env.ms.resumeGame();
    assert.strictEqual(
      env.ms.timer,
      newHandle,
      'resume does not stack intervals'
    );
    assert.strictEqual(
      stopwatchRunning(env),
      true,
      'exactly one timer running'
    );

    env.clock.tickTimes(2);
    assert.strictEqual(timerValue(env), 5, 'continues counting from 3');

    // Pause button toggle follows the same guards.
    env.$('.msPause').trigger('click');
    assert.strictEqual(env.ms.paused, true);
    assert.strictEqual(stopwatchRunning(env), false);
    env.$('.msPause').trigger('click');
    assert.strictEqual(env.ms.paused, false);
    assert.strictEqual(stopwatchRunning(env), true);
  });

  await test('new game while a timer runs leaves exactly zero intervals', () => {
    let env = createEnv();
    leftClickCell(env, 4, 4);
    assert.strictEqual(stopwatchRunning(env), true);
    clickButton(env, '.new-game');
    assert.strictEqual(stopwatchRunning(env), false);
    assert.strictEqual(env.ms.timer, null);
    assert.strictEqual(timerValue(env), 0);
    leftClickCell(env, 4, 4);
    assert.strictEqual(
      stopwatchRunning(env),
      true,
      'new game can still start a single fresh timer'
    );
  });

  // ---------------------------------------------------------------------
  console.log('\n4. Synchronous (no Worker) branch obeys the same constraints');
  await test('sync mode: pause blocks mines and timer', () => {
    let env = createEnv({ sync: true });
    assert.strictEqual(env.ms.worker, null);
    leftClickCell(env, 4, 4);
    assert.strictEqual(env.ms.minesDealt, true);
    assert.ok(
      env.$('#minesweeper').find('.cell.number, .cell.open').length > 0
    );

    env.ms.pauseGame();
    let unknownBefore = env.$('#minesweeper').find('.cell.unknown').length;
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 9; x++) {
        leftClickCell(env, x, y);
      }
    }
    assert.strictEqual(env.ms.timer, null);
    assert.strictEqual(
      env.$('#minesweeper').find('.cell.unknown').length,
      unknownBefore
    );
  });

  await test('sync mode: new round discards stale synchronous replies', () => {
    let env = createEnv({ sync: true });
    // Drive a round-1 click, then start a new game and replay a job that
    // still carries the old round id through the shared reply handler.
    leftClickCell(env, 4, 4);
    assert.strictEqual(env.ms.roundId, 1);
    let staleGrid = env.ms.grid;
    clickButton(env, '.new-game');
    assert.strictEqual(env.ms.roundId, 2);
    assert.strictEqual(env.ms.minesDealt, false);

    env.ms.handleWorkerMessage({
      type: 'touch_adjacent',
      roundId: 1,
      jobId: 999,
      grid: staleGrid,
    });
    assert.strictEqual(env.ms.roundId, 2);
    assert.strictEqual(env.ms.minesDealt, false, 'stale sync reply rejected');
    assert.strictEqual(
      env.$('#minesweeper').find('.cell.unknown').length,
      countCells(env),
      'board untouched by stale sync reply'
    );

    // A current-round job still resolves normally.
    leftClickCell(env, 4, 4);
    assert.strictEqual(env.ms.minesDealt, true);
    assert.ok(
      env.$('#minesweeper').find('.cell.number, .cell.open').length > 0
    );
  });

  await test('sync mode: timer continuity across pause/resume', () => {
    let env = createEnv({ sync: true });
    leftClickCell(env, 4, 4);
    env.clock.tickTimes(4);
    assert.strictEqual(timerValue(env), 4);
    env.ms.pauseGame();
    env.clock.tickTimes(2);
    assert.strictEqual(timerValue(env), 4);
    env.ms.resumeGame();
    env.clock.tickTimes(2);
    assert.strictEqual(timerValue(env), 6);
    assert.strictEqual(stopwatchRunning(env), true);
  });

  // ---------------------------------------------------------------------
  console.log('\n5. Preserved behavior: levels, custom caps, best times');
  await test('difficulty switch resizes the board and keeps mine counts', () => {
    let env = createEnv();
    setLevel(env, 'beginner');
    assertBoardSize(env, [9, 9]);
    assert.strictEqual(env.ms.options.numMines, 10);
    assert.strictEqual(countCells(env), 81);

    setLevel(env, 'intermediate');
    assertBoardSize(env, [16, 16]);
    assert.strictEqual(env.ms.options.numMines, 40);
    assert.strictEqual(countCells(env), 256);

    setLevel(env, 'expert');
    assertBoardSize(env, [30, 16]);
    assert.strictEqual(env.ms.options.numMines, 99);
    assert.strictEqual(countCells(env), 480);
    assert.strictEqual(parseInt(env.$('#mine_flag_display').val(), 10), 99);
  });

  await test('custom dimensions and mine count are capped', () => {
    let env = createEnv();
    setLevel(env, 'custom');
    setCustomInputs(env, 999, 777, 10000);
    clickButton(env, '.new-game');
    assertBoardSize(env, [30, 30], 'MAX_X/MAX_Y cap');
    assert.strictEqual(
      env.ms.options.numMines,
      30 * 30 - 1,
      'mines capped to cells - 1'
    );
    assert.strictEqual(countCells(env), 900);
  });

  await test('zero/blank custom dimensions fall back to 1', () => {
    let env = createEnv();
    setLevel(env, 'custom');
    setCustomInputs(env, 0, '', 0);
    clickButton(env, '.new-game');
    assertBoardSize(env, [1, 1], 'zero dimensions rationalised to 1');
    assert.strictEqual(
      env.ms.options.numMines,
      1,
      'zero mines rationalised to 1'
    );
    assert.strictEqual(countCells(env), 1);
  });

  await test('best time is recorded per level in localStorage', () => {
    let env = createEnv();
    leftClickCell(env, 4, 4);
    env.clock.tickTimes(7);
    env.ms.winGame();
    assert.strictEqual(env.storage.getItem('best_time_beginner'), '7');
    assert.strictEqual(env.storage.getItem('beginner_record_holder'), 'Tester');

    // A slower time does not replace the record.
    clickButton(env, '.new-game');
    leftClickCell(env, 4, 4);
    env.clock.tickTimes(20);
    env.ms.winGame();
    assert.strictEqual(env.storage.getItem('best_time_beginner'), '7');
  });

  await test('custom games do not write best-time records', () => {
    let env = createEnv();
    setLevel(env, 'custom');
    setCustomInputs(env, 5, 5, 3);
    clickButton(env, '.new-game');
    leftClickCell(env, 2, 2);
    env.clock.tickTimes(2);
    env.ms.winGame();
    assert.strictEqual(env.storage.getItem('best_time_custom'), null);
  });

  console.log('\nAll ' + passed + ' assertions passed.');
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('TEST FAILURE');
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
