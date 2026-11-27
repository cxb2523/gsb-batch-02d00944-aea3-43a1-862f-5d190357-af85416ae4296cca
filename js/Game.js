// constructor function
var Game = function () {
  this.table = new Table();
  //TODO write a nice thing for automatically positioning the balls instead of this hardcoded crap?
  var X_offset = Table.LEN_X / 4;
  var X_offset_2 = 1.72; // this controls how tightly the balls are packed together on the x-axis

  this.balls = [
    new WhiteBall(),

    // First row
    new Ball(X_offset, Ball.RADIUS, 4 * Ball.RADIUS, '4ball'),
    new Ball(X_offset, Ball.RADIUS, 2 * Ball.RADIUS, '3ball'),
    new Ball(X_offset, Ball.RADIUS, 0, '14ball'),
    new Ball(X_offset, Ball.RADIUS, -2 * Ball.RADIUS, '2ball'),
    new Ball(X_offset, Ball.RADIUS, -4 * Ball.RADIUS, '15ball'),

    // 2nd row
    new Ball(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, 3 * Ball.RADIUS, '13ball'),
    new Ball(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, Ball.RADIUS, '7ball'),
    new Ball(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, -1 * Ball.RADIUS, '12ball'),
    new Ball(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, -3 * Ball.RADIUS, '5ball'),

    // 3rd row
    new Ball(X_offset - X_offset_2 * 2 * Ball.RADIUS, Ball.RADIUS, 2 * Ball.RADIUS, '6ball'),
    new Ball(X_offset - X_offset_2 * 2 * Ball.RADIUS, Ball.RADIUS, 0, '8ball'),
    new Ball(X_offset - X_offset_2 * 2 * Ball.RADIUS, Ball.RADIUS, -2 * Ball.RADIUS, '9ball'),

    //4th row
    new Ball(X_offset - X_offset_2 * 3 * Ball.RADIUS, Ball.RADIUS, Ball.RADIUS, '10ball'),
    new Ball(X_offset - X_offset_2 * 3 * Ball.RADIUS, Ball.RADIUS, -1 * Ball.RADIUS, '11ball'),

    //5th row
    new Ball(X_offset - X_offset_2 * 4 * Ball.RADIUS, Ball.RADIUS, 0, '1ball')
  ];
}

Game.prototype.tick = function (dt) {
  for (var i in this.balls) {
    this.balls[i].tick(dt);
  }
};

/** Hit the ball with the given strength. This
 will make the ball move towards it's current "forward" direction, which
 is determined by the camera position / angle */
Game.prototype.ballHit = function (strength) {
  if (this.balls[0].rigidBody.sleepState == CANNON.Body.SLEEPING) {
    this.balls[0].hitForward(strength);
  }
};

/** True only when every ball currently on the table is sleeping.
    The shot-watch timer uses this single predicate, so a new turn can never
    be opened while any ball is still rolling. */
Game.prototype.allBallsResting = function () {
  for (var i = 0; i < this.balls.length; i++) {
    var ball = this.balls[i];
    // Pocketed colored balls stay in the array but their bodies are removed
    // from the world; skip them.
    if (ball.fallen && ball !== this.balls[0]) {
      continue;
    }
    if (ball.rigidBody.sleepState !== CANNON.Body.SLEEPING) {
      return false;
    }
  }
  return true;
};

/** Re-spots every ball for a fresh rack and restores each ball's fallen flag.
    Used by EightBallGame.restart(). */
Game.prototype.resetRack = function () {
  // The initial layout, mirroring the constructor.
  var X_offset = Table.LEN_X / 4;
  var X_offset_2 = 1.72;
  var spots = [
    this.balls[0].defaultPosition,

    new CANNON.Vec3(X_offset, Ball.RADIUS, 4 * Ball.RADIUS),
    new CANNON.Vec3(X_offset, Ball.RADIUS, 2 * Ball.RADIUS),
    new CANNON.Vec3(X_offset, Ball.RADIUS, 0),
    new CANNON.Vec3(X_offset, Ball.RADIUS, -2 * Ball.RADIUS),
    new CANNON.Vec3(X_offset, Ball.RADIUS, -4 * Ball.RADIUS),

    new CANNON.Vec3(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, 3 * Ball.RADIUS),
    new CANNON.Vec3(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, Ball.RADIUS),
    new CANNON.Vec3(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, -1 * Ball.RADIUS),
    new CANNON.Vec3(X_offset - X_offset_2 * Ball.RADIUS, Ball.RADIUS, -3 * Ball.RADIUS),

    new CANNON.Vec3(X_offset - X_offset_2 * 2 * Ball.RADIUS, Ball.RADIUS, 2 * Ball.RADIUS),
    new CANNON.Vec3(X_offset - X_offset_2 * 2 * Ball.RADIUS, Ball.RADIUS, 0),
    new CANNON.Vec3(X_offset - X_offset_2 * 2 * Ball.RADIUS, Ball.RADIUS, -2 * Ball.RADIUS),

    new CANNON.Vec3(X_offset - X_offset_2 * 3 * Ball.RADIUS, Ball.RADIUS, Ball.RADIUS),
    new CANNON.Vec3(X_offset - X_offset_2 * 3 * Ball.RADIUS, Ball.RADIUS, -1 * Ball.RADIUS),

    new CANNON.Vec3(X_offset - X_offset_2 * 4 * Ball.RADIUS, Ball.RADIUS, 0)
  ];

  for (var i = 0; i < this.balls.length; i++) {
    var ball = this.balls[i];
    var spot = spots[i];

    if (ball.fallen) {
      // Re-attach a previously pocketed body.
      world.addBody(ball.rigidBody);
    }
    ball.fallen = false;
    ball.rigidBody.velocity = new CANNON.Vec3(0);
    ball.rigidBody.angularVelocity = new CANNON.Vec3(0);
    ball.rigidBody.position.copy(spot);
    ball.rigidBody.sleep();
    ball.mesh.position.copy(spot);
  }
};
