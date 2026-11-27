/**
 * EightBallGame
 *
 * The whole shot-to-next-break judgement is a single re-entrant state chain:
 *
 *   notstarted -> turn -> turnwaiting -> turnswitching -> turn -> ... -> gameover
 *                  ^                                     |
 *                  +-------------------------------------+
 *
 *   turn           the current player may shoot; the shot countdown timer runs
 *   turnwaiting    the cue has been struck; no new turn may start while balls
 *                  are still moving. Pockets are only *recorded* here; the shot
 *                  is settled exactly once when every ball has come to rest
 *   turnswitching  a (re-entrant) one-shot transition that swaps the player and
 *                  schedules the next turn. Re-entering it is a no-op.
 *   gameover       the match has ended; every timer is cleared and every entry
 *                  point of the chain returns immediately
 *
 * Every setTimeout/setInterval handle is registered on this instance through
 * _setTimeout/_setInterval. clearAllTimers() is the single cleanup path used by
 * turn switches, game end and restart, so a stale timer can never fire a second
 * settlement or start a new turn on its own.
 */
var EightBallGame = function () {
  // A previous match may still have pending timers (e.g. the player starts a
  // new game from the menu). Tear them down before they can touch this game.
  if (typeof eightballgame !== 'undefined' && eightballgame && eightballgame.clearAllTimers) {
    eightballgame.state = 'destroyed';
    eightballgame.clearAllTimers();
  }

  this.numbered_balls_on_table = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  this.turn = 'player1';
  this.sides = {
    'player1': '?',
    'player2': '?'
  };

  // Per-shot ledger. Pocket events only write into it while a shot is in
  // flight; settleShot() reads it exactly once and resets it.
  this.shot = EightBallGame.emptyShot();

  this.state = 'notstarted';
  this.timer = 0;

  // Registry of every live timer handle. Nothing is scheduled outside it.
  this._timers = [];

  // Generation guard. clearAllTimers() bumps this on every turn switch, game
  // end and restart. Each scheduled callback captures the generation that was
  // current when it was created and bails out if it is stale. This protects
  // against a callback that was already queued when its handle got cleared
  // (clearTimeout cannot revoke a callback already dequeued by the event
  // loop), so an old timer can never trigger a second settlement or open a
  // turn on a game that has moved on.
  this._generation = 0;

  var self = this;
  gui.setupGameHud();
  this._setTimeout(function () {
    self.startTurn();
  }, EightBallGame.START_DELAY);
};

/** Fresh, empty per-shot ledger. */
EightBallGame.emptyShot = function () {
  return {
    pocketed: [],          // numbers of colored balls pocketed during this shot, in order
    whiteScratched: false, // cue ball went into a pocket during this shot
    settled: false         // guard so a shot can only be settled once
  };
};

EightBallGame.TURN_DURATION = 30;
EightBallGame.TRANSITION_DELAY = 1000;
EightBallGame.START_DELAY = 2000;
EightBallGame.REST_POLL_INTERVAL = 30;

// ---------------------------------------------------------------------------
// Timer registry: the only place setTimeout/setInterval are touched
// ---------------------------------------------------------------------------

/**
 * Wraps a callback so it only runs while the game is still on the generation
 * active when it was scheduled. Every clearAllTimers() bumps the generation,
 * which silently invalidates every callback created before that point — even
 * one the event loop had already dequeued and that clearTimeout could no
 * longer revoke.
 */
EightBallGame.prototype._guarded = function (fn) {
  var self = this;
  var gen = this._generation;
  return function () {
    if (gen !== self._generation) {
      return; // stale timer from a previous turn / a destroyed game
    }
    fn();
  };
};

EightBallGame.prototype._setTimeout = function (fn, delay) {
  var id = setTimeout(this._guarded(fn), delay);
  this._timers.push(id);
  return id;
};

EightBallGame.prototype._setInterval = function (fn, delay) {
  var id = setInterval(this._guarded(fn), delay);
  this._timers.push(id);
  return id;
};

EightBallGame.prototype._clearTimer = function (id) {
  if (id === null || typeof id === 'undefined') {
    return;
  }
  clearTimeout(id);
  clearInterval(id);
  var idx = this._timers.indexOf(id);
  if (idx > -1) {
    this._timers.splice(idx, 1);
  }
};

/** Clears every pending timer and invalidates all in-flight callbacks. */
EightBallGame.prototype.clearAllTimers = function () {
  // Invalidate every callback created before this point, whether or not its
  // handle is still reachable.
  this._generation++;
  for (var i = 0; i < this._timers.length; i++) {
    var id = this._timers[i];
    clearTimeout(id);
    clearInterval(id);
  }
  this._timers = [];
  this.ticker = null;
  this.waitInterval = null;
  this.transitionTimeout = null;
};

// ---------------------------------------------------------------------------
// State chain entry points
// ---------------------------------------------------------------------------

/** Opens a turn for the current player and starts the countdown. */
EightBallGame.prototype.startTurn = function () {
  // Re-entrancy guard: never (re)open a turn once the game is over or while
  // a shot is still being resolved.
  if (this.state === 'gameover' || this.state === 'destroyed' ||
      this.state === 'turn' || this.state === 'turnwaiting') {
    return;
  }

  this.clearAllTimers();

  this.timer = EightBallGame.TURN_DURATION;
  this.state = 'turn';
  gui.updateTurn(this.turn);
  gui.updateBalls(this.numbered_balls_on_table, this.sides.player1, this.sides.player2);

  this._tickTimer();
};

/**
 * One-shot turn switch. Clears all timers, swaps the player and schedules the
 * next turn. Calling it more than once for the same shot has no effect.
 */
EightBallGame.prototype.beginTurnSwitch = function (reason) {
  if (this.state === 'gameover' || this.state === 'destroyed') {
    return;
  }
  if (this.state === 'turnswitching') {
    return; // the switch for this shot is already in flight
  }

  this.state = 'turnswitching';
  this.clearAllTimers();

  if (reason) {
    gui.log(reason);
  }
  this.turn = this.turn === 'player1' ? 'player2' : 'player1';

  var self = this;
  this.transitionTimeout = this._setTimeout(function () {
    self.transitionTimeout = null;
    self.startTurn();
  }, EightBallGame.TRANSITION_DELAY);
};

/** Backwards-compatible alias used by the timeout path. */
EightBallGame.prototype.switchSides = function () {
  this.beginTurnSwitch();
};

/** Ends the match immediately and makes sure no timer can fire afterwards. */
EightBallGame.prototype.endGame = function (loser) {
  if (this.state === 'gameover' || this.state === 'destroyed') {
    return;
  }

  this.clearAllTimers();
  this.state = 'gameover';

  var winner;
  if (loser) {
    winner = loser === 'player1' ? 'Player 2' : 'Player 1';
  } else {
    winner = this.turn === 'player1' ? 'Player 1' : 'Player 2';
  }
  gui.showEndGame(winner);
};

// ---------------------------------------------------------------------------
// Shot countdown (turn state)
// ---------------------------------------------------------------------------

EightBallGame.prototype._tickTimer = function () {
  gui.UpdateTimer(this.timer);
  if (this.timer <= 0) {
    this.ticker = null;
    this._onTurnTimeout();
    return;
  }
  this.timer--;
  var self = this;
  this.ticker = this._setTimeout(function () {
    self.ticker = null;
    self._tickTimer();
  }, 1000);
};

/** Timeout hands the turn over exactly once, through the shared cleanup. */
EightBallGame.prototype._onTurnTimeout = function () {
  if (this.state !== 'turn') {
    return; // a shot already started, or the game ended: nothing to do
  }
  var player = this.turn;
  this.beginTurnSwitch(player + " ran out of time");
};

// ---------------------------------------------------------------------------
// Pocket events: only record into the per-shot ledger
// ---------------------------------------------------------------------------

EightBallGame.prototype.whiteBallEnteredHole = function () {
  // Ignore pocket notifications outside an active shot (e.g. stale callbacks).
  if (this.state !== 'turnwaiting') {
    return;
  }
  this.shot.whiteScratched = true;
  gui.log("White ball pocketed by " + this.turn + "!");
};

EightBallGame.prototype.coloredBallEnteredHole = function (name) {
  if (typeof name === 'undefined') {
    return;
  }
  // Only ledger during a live shot; never mutate game state after the end.
  if (this.state !== 'turnwaiting') {
    return;
  }

  var ballno = 0;
  for (var i = 0; i < this.numbered_balls_on_table.length; i++) {
    if (name === this.numbered_balls_on_table[i] + 'ball') {
      ballno = this.numbered_balls_on_table[i];
      this.numbered_balls_on_table.splice(i, 1);
      break;
    }
  }
  if (ballno === 0) {
    return; // unknown/already-pocketed ball, ignore duplicate notifications
  }

  // Record the pocket in order so the *first* legal one can decide the sides.
  this.shot.pocketed.push(ballno);

  // The 8 ball is "early" only while the shooter still owes balls of their
  // own assigned group. On an open table any 8-ball pocket is early; once
  // groups are assigned, opponent-group balls left on the table do not make a
  // legal 8-ball shot early. An early 8 ends the match immediately and the
  // shooter loses.
  if (ballno === 8 && this._shooterStillOwesGroupBalls()) {
    gui.log("Game over! 8 ball pocketed too early by " + this.turn);
    this.endGame(this.turn);
  }
};

/**
 * True when the current shooter is not yet allowed to play the 8 ball:
 * the table is still open, or at least one ball of the shooter's own group
 * remains on the table.
 */
EightBallGame.prototype._shooterStillOwesGroupBalls = function () {
  var group = this.sides[this.turn];
  if (group === '?' || typeof group === 'undefined') {
    return true; // open table: the 8 ball can never be the game-winner yet
  }
  for (var i = 0; i < this.numbered_balls_on_table.length; i++) {
    var n = this.numbered_balls_on_table[i];
    if (n === 8) {
      continue;
    }
    var ballGroup = n < 8 ? 'solid' : 'striped';
    if (ballGroup === group) {
      return true;
    }
  }
  return false;
};

// ---------------------------------------------------------------------------
// Shot handling and the single settlement point
// ---------------------------------------------------------------------------

EightBallGame.prototype.hitButtonClicked = function (strength) {
  // Shots are only accepted while a turn is open and the cue ball is resting.
  if (this.state !== 'turn' ||
      game.balls[0].rigidBody.sleepState !== CANNON.Body.SLEEPING) {
    return;
  }

  game.ballHit(strength);

  // Countdown and shot-waiting share the same cleanup path: stop the turn
  // timer and arm the single "balls at rest" watcher.
  this.clearAllTimers();
  this.state = 'turnwaiting';
  this.shot = EightBallGame.emptyShot();

  var self = this;
  this.waitInterval = this._setInterval(function () {
    if (self.state !== 'turnwaiting') {
      return; // game ended / shot already settled: wait for cleanup
    }
    if (!game.allBallsResting()) {
      return; // still rolling: never settle, never start a new turn early
    }
    // settleShot() clears this interval itself, exactly once.
    self.settleShot();
  }, EightBallGame.REST_POLL_INTERVAL);
};

/**
 * Settles the current shot exactly once, after every ball has stopped.
 * All turn switches flow through beginTurnSwitch(), so every timer created for
 * this shot is torn down before the next turn opens.
 */
EightBallGame.prototype.settleShot = function () {
  if (this.state !== 'turnwaiting') {
    return;
  }
  if (this.shot.settled) {
    return; // single-settlement guard against duplicate/stale watchers
  }
  this.shot.settled = true;
  this._clearTimer(this.waitInterval);
  this.waitInterval = null;

  // The 8 ball ended the game immediately when it dropped (early 8 rule), or
  // the game ended for another reason while balls were rolling.
  if (this.state === 'gameover') {
    this.clearAllTimers();
    return;
  }

  var shot = this.shot;
  var player = this.turn;
  var other = player === 'player1' ? 'player2' : 'player1';

  // Scratching on the legal, game-winning 8 ball loses the match.
  if (shot.pocketed.indexOf(8) > -1 && shot.whiteScratched) {
    gui.log("Game over! " + player + " scratched on the 8 ball.");
    this.endGame(player);
    return;
  }

  var switchReason = null;

  if (shot.whiteScratched) {
    // White ball back on the head spot; assigned sides never change.
    switchReason = player + " scratched: turn changes";
  }

  // The legally pocketed, game-winning 8 ball ends the match. Decide this
  // before the opponent-ball logic so an incidental opponent ball in the same
  // shot cannot turn a winning 8 into a turn switch.
  if (shot.pocketed.indexOf(8) > -1) {
    this.endGame();
    return;
  }

  if (this.sides[player] === '?') {
    // Open table: the first legal colored ball of the shot assigns the group,
    // but only if the shooter did not scratch.
    if (!shot.whiteScratched) {
      for (var i = 0; i < shot.pocketed.length; i++) {
        var first = shot.pocketed[i];
        this.sides[player] = first < 8 ? 'solid' : 'striped';
        this.sides[other] = first < 8 ? 'striped' : 'solid';
        break;
      }
    }
  } else {
    // Groups already assigned: pocketing any opponent ball is a turn change.
    var ownGroup = this.sides[player];
    for (var j = 0; j < shot.pocketed.length; j++) {
      var n = shot.pocketed[j];
      var group = n < 8 ? 'solid' : 'striped';
      if (group !== ownGroup) {
        switchReason = player + " pocketed opponent's ball!";
        break;
      }
    }
  }

  if (switchReason) {
    this.beginTurnSwitch(switchReason);
    return;
  }

  // No foul. A shot that potted at least one legal ball keeps the shooter at
  // the table; a shot that potted nothing is a "dry break" and, matching the
  // original rules, also changes the turn.
  if (shot.pocketed.length === 0) {
    this.beginTurnSwitch(player + " potted no ball");
    return;
  }

  this.state = 'turnswitching';
  this.clearAllTimers();
  var self = this;
  this.transitionTimeout = this._setTimeout(function () {
    self.transitionTimeout = null;
    self.startTurn();
  }, EightBallGame.TRANSITION_DELAY);
};

// ---------------------------------------------------------------------------
// Restart support
// ---------------------------------------------------------------------------

/** Re-racks all balls and resets the logical match state. */
EightBallGame.prototype.restart = function () {
  this.clearAllTimers();
  if (typeof game !== 'undefined' && game && game.resetRack) {
    game.resetRack();
  }

  this.numbered_balls_on_table = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  this.turn = 'player1';
  this.sides = { 'player1': '?', 'player2': '?' };
  this.shot = EightBallGame.emptyShot();
  this.timer = 0;
  this.state = 'notstarted';

  var self = this;
  gui.setupGameHud();
  this._setTimeout(function () { self.startTurn(); }, EightBallGame.START_DELAY);
};
