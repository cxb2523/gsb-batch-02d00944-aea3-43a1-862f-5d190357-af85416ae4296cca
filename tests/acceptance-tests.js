/*
 * Acceptance scenarios for the re-entrant EightBallGame state chain.
 * Runs on top of acceptance-core.js (browser) or run-jscript.js (cscript).
 *
 * Every suite gets a fresh game via freshGame(), so a game-over in one suite
 * can never leak state into another.
 */
var globalScope = (typeof globalThis !== 'undefined') ? globalThis
                 : (typeof window !== 'undefined') ? window
                 : (typeof self !== 'undefined') ? self
                 : this;

globalScope.AcceptanceTests = (function () {

var A = Acceptance;

function runAll() {
  var h = new A.Harness();
  var t = h.assert;

  /** Fresh harness state: new game with the first turn already open. */
  function freshGame() {
    h.newGame();
    h.openFirstTurn();
    t.eq(h.eg.state, 'turn', 'fresh game opens its first turn');
    return h.eg;
  }

  /** Drives a shot to the settled state. */
  function shootAndSettle(pocketNumbers, scratch) {
    h.shoot();
    t.eq(h.eg.state, 'turnwaiting', 'shot moves state to turnwaiting');
    h.setBallsMoving();
    for (var i = 0; i < pocketNumbers.length; i++) {
      h.pocketColored(pocketNumbers[i]);
    }
    if (scratch) {
      h.scratchWhite();
    }
    h.setBallsResting();
    h.pumpWatcher(); // single settlement point
  }

  // -------------------------------------------------------------------------
  t.suite('1. Multiple balls pocketed in one shot settle exactly once; first legal ball assigns sides', function () {
    var eg = freshGame();

    h.shoot();
    t.eq(eg.state, 'turnwaiting', 'shot moves state to turnwaiting');
    h.setBallsMoving();

    // Two balls drop during the same shot. The 1-ball drops first, so the
    // shooter becomes 'solid' regardless of the later striped ball.
    h.pocketColored(1);
    h.pocketColored(10);
    t.eq(eg.shot.pocketed.length, 2, 'both pockets recorded in the shot ledger');
    t.eq(eg.sides.player1, '?', 'sides not assigned while balls still rolling');

    h.setBallsResting();
    h.pumpWatcher(); // single settlement point

    t.eq(eg.shot.settled, true, 'shot marked settled');
    t.eq(eg.sides.player1, 'solid', 'first legal ball (1) gives player1 solids');
    t.eq(eg.sides.player2, 'striped', 'player2 gets the opposite group');
    t.eq(eg.numbered_balls_on_table.indexOf(1), -1, 'ball 1 removed from table once');
    t.eq(eg.numbered_balls_on_table.indexOf(10), -1, 'ball 10 removed from table once');
    t.eq(eg.numbered_balls_on_table.length, 13, 'exactly two balls removed (single settlement)');

    // Re-entering settlement must be a no-op.
    eg.settleShot();
    t.eq(eg.numbered_balls_on_table.length, 13, 'second settleShot() does not re-settle');

    // Same player continues after the transition.
    t.eq(eg.state, 'turnswitching', 'clean shot schedules continuation, not a switch');
    h.pumpTransition();
    t.eq(eg.state, 'turn', 'next turn opens');
    t.eq(eg.turn, 'player1', 'same player keeps the turn after legal pot');
  });

  // -------------------------------------------------------------------------
  t.suite('2. Pocketing an opponent ball changes the turn (exactly once)', function () {
    var eg = freshGame();
    // Pre-assign groups directly, as a previous shot would have.
    eg.sides.player1 = 'solid';
    eg.sides.player2 = 'striped';

    shootAndSettle([10]); // striped = opponent group for player1

    t.eq(eg.state, 'turnswitching', 'opponent-ball foul triggers the switch transition');
    t.eq(h.gui.lastLog(), "player1 pocketed opponent's ball!", 'foul is logged');
    h.pumpTransition();
    t.eq(eg.turn, 'player2', 'turn handed to opponent');
    t.eq(eg.state, 'turn', 'opponent turn open');
    t.eq(h.clock.liveCount(), 1, 'only the new countdown timer is live');
  });

  // -------------------------------------------------------------------------
  t.suite('3. White ball scratch: turn changes, ball respots, assigned sides unchanged', function () {
    var eg = freshGame();
    eg.sides.player1 = 'solid';
    eg.sides.player2 = 'striped';
    var headSpot = game.balls[0].defaultPosition;

    h.shoot();
    h.setBallsMoving();
    h.pocketColored(2); // own group, would otherwise keep the turn
    h.scratchWhite();

    t.eq(eg.shot.whiteScratched, true, 'scratch recorded in ledger');
    var white = game.balls[0];
    t.eq(white.fallen, false, 'cue ball fallen flag reset after respot');
    t.eq(white.rigidBody.position.x, headSpot.x, 'cue ball returned to head spot x');
    t.eq(white.rigidBody.sleepState, A.fakeCannon.Body.SLEEPING, 'respotted cue ball is at rest');

    h.setBallsResting();
    h.pumpWatcher();
    t.eq(eg.sides.player1, 'solid', 'assigned sides unchanged after scratch');
    t.eq(eg.sides.player2, 'striped', 'assigned sides unchanged after scratch');
    h.pumpTransition();
    t.eq(eg.turn, 'player2', 'scratch always changes the turn');
    t.eq(eg.state, 'turn', 'next turn opens after scratch');

    // A later scratch must still be detected (fallen flag was reset).
    h.shoot();
    h.setBallsMoving();
    h.scratchWhite();
    t.eq(eg.shot.whiteScratched, true, 'second scratch in a later shot is detected again');
    h.setBallsResting();
    h.pumpWatcher();
    h.pumpTransition();
    t.eq(eg.turn, 'player1', 'turn changes back after the second scratch');
  });

  // -------------------------------------------------------------------------
  t.suite('4. Scratch on an open table does not assign sides', function () {
    var eg = freshGame();

    shootAndSettle([3], true);

    t.eq(eg.sides.player1, '?', 'no group assigned when the first pot came with a scratch');
    t.eq(eg.sides.player2, '?', 'table stays open');
    h.pumpTransition();
    t.eq(eg.turn, 'player2', 'turn still changes on scratch');
  });

  // -------------------------------------------------------------------------
  t.suite('5. Early 8 ball ends the match immediately and the shooter loses', function () {
    var eg = freshGame();
    eg.sides.player1 = 'solid';
    eg.sides.player2 = 'striped';

    h.shoot();
    h.setBallsMoving();
    h.pocketColored(8); // other numbered balls remain -> early 8

    t.eq(eg.state, 'gameover', 'game ends the moment the 8 ball drops');
    t.eq(h.gui.endGameShown, 'Player 2', 'shooter of the early 8 ball loses');
    t.eq(h.clock.liveCount(), 0, 'all timers cleared on immediate game over');

    // The rest watcher must not resurrect the game once balls stop.
    h.setBallsResting();
    h.pumpWatcher();
    t.eq(eg.state, 'gameover', 'watcher does not restart a finished game');
    t.eq(h.gui.endGameShown, 'Player 2', 'winner not overwritten by stale watcher');

    // Entry points become no-ops.
    eg.startTurn();
    eg.beginTurnSwitch();
    eg.settleShot();
    t.eq(eg.state, 'gameover', 'state chain entry points are inert after game over');
  });

  // -------------------------------------------------------------------------
  t.suite('6. Scratch on the game-winning 8 ball loses; legal 8 ball wins', function () {
    var solids = [1, 2, 3, 4, 5, 6, 7];

    // 6a: legal 8 with own group cleared -> shooter wins.
    // Every scenario uses the single main harness (the production game is a
    // global singleton, so a second harness would fight it for the same
    // eightballgame reference). freshGame() gives a clean rack and a fresh GUI.
    var eg2 = freshGame();
    eg2.sides.player1 = 'solid';
    eg2.sides.player2 = 'striped';
    for (var i = 0; i < solids.length; i++) {
      var idx = eg2.numbered_balls_on_table.indexOf(solids[i]);
      eg2.numbered_balls_on_table.splice(idx, 1);
    }
    h.shoot();
    h.setBallsMoving();
    h.pocketColored(8);
    h.setBallsResting();
    h.pumpWatcher();
    t.eq(eg2.state, 'gameover', 'legal 8 ball ends the game');
    t.eq(h.gui.endGameShown, 'Player 1', 'shooter wins on a legal 8 ball');

    // 6b: 8 ball plus white ball in the same shot -> shooter loses
    var eg3 = freshGame();
    eg3.sides.player1 = 'solid';
    eg3.sides.player2 = 'striped';
    for (var j = 0; j < solids.length; j++) {
      var k = eg3.numbered_balls_on_table.indexOf(solids[j]);
      eg3.numbered_balls_on_table.splice(k, 1);
    }
    h.shoot();
    h.setBallsMoving();
    h.pocketColored(8);
    h.scratchWhite();
    h.setBallsResting();
    h.pumpWatcher();
    t.eq(eg3.state, 'gameover', '8 ball + scratch ends the game');
    t.eq(h.gui.endGameShown, 'Player 2', 'scratching on the 8 ball loses the match');

    // 6c: legal 8 even when an opponent ball drops in the same shot.
    var eg4 = freshGame();
    eg4.sides.player1 = 'solid';
    eg4.sides.player2 = 'striped';
    for (var m = 0; m < solids.length; m++) {
      var mi = eg4.numbered_balls_on_table.indexOf(solids[m]);
      eg4.numbered_balls_on_table.splice(mi, 1);
    }
    h.shoot();
    h.setBallsMoving();
    h.pocketColored(9); // incidental opponent striped ball
    h.pocketColored(8); // then the game-winning 8
    h.setBallsResting();
    h.pumpWatcher();
    t.eq(eg4.state, 'gameover', 'legal 8 ends the game despite an incidental opponent ball');
    t.eq(h.gui.endGameShown, 'Player 1', 'shooter still wins; opponent ball does not force a switch');
  });

  // -------------------------------------------------------------------------
  t.suite('7. Turn timeout switches the turn exactly once via shared cleanup', function () {
    var eg = freshGame();
    t.eq(eg.turn, 'player1', 'player1 starts');
    t.eq(eg.state, 'turn', 'countdown runs in turn state');

    h.runCountdownToTimeout();

    t.eq(eg.turn, 'player2', 'timeout hands the turn over once');
    t.eq(eg.state, 'turn', 'new turn open after timeout');
    t.eq(h.gui.lastLog(), 'player1 ran out of time', 'timeout logged once');
    var timeoutLogs = 0;
    for (var i = 0; i < h.gui.logs.length; i++) {
      if (h.gui.logs[i].indexOf('ran out of time') > -1) {
        timeoutLogs++;
      }
    }
    t.eq(timeoutLogs, 1, 'exactly one timeout log (no double switch)');
    t.eq(h.clock.liveCount(), 1, 'old countdown replaced by a single new countdown');
  });

  // -------------------------------------------------------------------------
  t.suite('8. Balls still rolling: no new turn can start early', function () {
    var eg = freshGame();
    h.shoot();
    h.setBallsMoving();
    h.pocketColored(1);

    // Pump the watcher many times while balls are still moving.
    for (var i = 0; i < 10; i++) {
      h.pumpWatcher();
    }
    t.eq(eg.state, 'turnwaiting', 'state stays turnwaiting while balls roll');
    t.eq(eg.sides.player1, '?', 'no settlement while balls roll');

    // startTurn must refuse to open a turn mid-shot.
    eg.startTurn();
    t.eq(eg.state, 'turnwaiting', 'startTurn is blocked during turnwaiting');

    h.setBallsResting();
    h.pumpWatcher();
    t.eq(eg.state, 'turnswitching', 'settlement happens only after rest');
    h.pumpTransition();
    t.eq(eg.state, 'turn', 'next turn opens after rest + transition');
  });

  // -------------------------------------------------------------------------
  t.suite('9. All timers are cleared on switch, game over and restart', function () {
    var eg = freshGame();
    t.eq(h.clock.liveCount(), 1, 'exactly one countdown timer per turn');

    h.shoot();
    t.eq(h.clock.liveCount(), 1, 'countdown replaced by one rest watcher (no overlap)');
    h.setBallsMoving();
    h.scratchWhite();
    h.setBallsResting();
    h.pumpWatcher();
    t.eq(h.clock.liveCount(), 1, 'switch leaves only the transition timer');
    h.pumpTransition();
    t.eq(h.clock.liveCount(), 1, 'new turn starts one fresh countdown');

    // Restart wipes everything, re-racks and re-arms a single start timer.
    eg.restart();
    t.eq(eg.state, 'notstarted', 'restart resets logical state');
    t.eq(eg.turn, 'player1', 'restart restores first player');
    t.eq(eg.sides.player1, '?', 'restart clears assigned groups');
    t.eq(h.clock.liveCount(), 1, 'restart leaves only the start timer');
    var fallen = 0;
    for (var b = 0; b < game.balls.length; b++) {
      if (game.balls[b].fallen) {
        fallen++;
      }
    }
    t.eq(fallen, 0, 'restart re-racks every ball');
    h.openFirstTurn();
    t.eq(eg.state, 'turn', 'game playable again after restart');
  });

  // -------------------------------------------------------------------------
  t.suite('10. New game construction tears down the previous game timers', function () {
    // Single main harness: start a game and leave a live rest watcher.
    var oldGame = freshGame();
    h.shoot(); // leaves a live rest watcher on the old game
    t.eq(h.clock.liveCount(), 1, 'old game has a live watcher');
    var oldGeneration = oldGame._generation;

    h.newGame(); // constructor must destroy the previous game's timers
    t.eq(h.clock.liveCount(), 1, 'only the new game start timer survives');
    // The constructor bumped the old game's generation, invalidating any
    // callback it had queued (the new instance starts its own generation at 0).
    t.eq(oldGame.state, 'destroyed', 'the previous game is marked destroyed');
    t.ok(oldGame._generation > oldGeneration,
      'destroying the old game invalidated its timer generation');
    // A fresh GUI is wired in, so it has no end-game result from prior suites.
    t.eq(h.gui.endGameShown, null, 'new game GUI starts with no result');
    // Advance well past the 2s start delay so the new game's own turn opens,
    // but stay under the 30s countdown so the only activity possible is the
    // legitimate turn opening — never a stale watcher settling the old game.
    h.clock.tick(EightBallGame.START_DELAY + 5000);
    t.eq(h.gui.endGameShown, null, 'stale timers do not end the new game');
    t.eq(h.eg.state, 'turn', 'new game opens its first turn normally');
    t.eq(h.eg.turn, 'player1', 'stale timers never swap the new game player');
    // The old game's watcher is gone: one live timer = the new countdown only.
    t.eq(h.clock.liveCount(), 1, 'no leftover watcher from the destroyed game');
  });

  // -------------------------------------------------------------------------
  t.suite('11. Stale pocket events outside a shot are ignored', function () {
    var eg = freshGame();
    var before = eg.numbered_balls_on_table.length;

    // No shot in flight: pocket callbacks must not mutate game state.
    eg.coloredBallEnteredHole('5ball');
    eg.whiteBallEnteredHole();
    t.eq(eg.numbered_balls_on_table.length, before, 'pocket events ignored outside turnwaiting');
    t.eq(eg.shot.whiteScratched, false, 'stray white-ball event ignored');
  });

  // -------------------------------------------------------------------------
  t.suite('12. Dry break (no ball potted, no foul) changes the turn', function () {
    var eg = freshGame();
    h.shoot();
    h.setBallsMoving();
    // Nothing drops; every ball just comes to rest.
    h.setBallsResting();
    h.pumpWatcher();

    t.eq(eg.shot.pocketed.length, 0, 'no pocket recorded');
    t.eq(eg.state, 'turnswitching', 'dry break schedules a turn switch');
    h.pumpTransition();
    t.eq(eg.turn, 'player2', 'turn changes after a dry break');
    t.eq(eg.state, 'turn', 'next player turn opens');
  });

  // -------------------------------------------------------------------------
  t.suite('13. Legal pot of own ball lets the same player continue', function () {
    var eg = freshGame();
    // First shot assigns solids to player1.
    shootAndSettle([1]);
    h.pumpTransition();
    t.eq(eg.turn, 'player1', 'player1 keeps the turn after potting a solid');
    t.eq(eg.state, 'turn', 'a fresh turn opens for the same player');
    t.eq(h.clock.liveCount(), 1, 'exactly one countdown timer re-armed');

    // Second legal solid pot keeps them at the table again.
    shootAndSettle([2]);
    t.eq(eg.shot.settled, true, 'second shot also settles exactly once');
    h.pumpTransition();
    t.eq(eg.turn, 'player1', 'still player1 after a second legal pot');
  });

  // -------------------------------------------------------------------------
  t.suite('14. Mixed pot (own + opponent ball in one shot) changes the turn once', function () {
    var eg = freshGame();
    eg.sides.player1 = 'solid';
    eg.sides.player2 = 'striped';

    shootAndSettle([1, 9]); // own solid first, then opponent striped
    t.eq(eg.shot.settled, true, 'mixed shot settles a single time');
    h.pumpTransition();
    t.eq(eg.turn, 'player2', 'opponent ball in the shot forces the switch');
    t.eq(h.clock.liveCount(), 1, 'only one countdown after the mixed shot');
  });

  var ok = t.summary();
  return ok;
}

return { runAll: runAll };

})();
