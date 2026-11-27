'use strict';

let Model =  require ('./static/server/Model.js');
let model = new Model();
let express = require('express');
let http = require('http');
let path = require('path');
let socketIO = require('socket.io');

let app = express();
let server = http.Server(app);
let io = socketIO(server);

let bodyParser = require('body-parser');
app.use(bodyParser.json()); // support json encoded bodies
app.use(bodyParser.urlencoded({ extended: true })); // support encoded bodies

app.set('port', 54070);
app.use('/static', express.static(__dirname + '/static'));

const DEFAULT_PLAYER_NAME = 'noName';

// Shared game state. Declared before the routes because /goGame and the
// socket handlers both touch it.
let bulletPhysics = model.getBulletPhysics();
let players = {};
let playersInQueue = [];


// Routing
app.get('/', function(req, res) {
  res.sendFile(path.join(__dirname, '../index.html'));

});

app.get('/menu.css', function(req, res) {
  res.sendFile(path.join(__dirname + '/../menu.css'));
});

app.get('/help.html', function(req, res) {
  res.sendFile(path.join(__dirname + '/../help.html'));
});

app.get('/img/mouse.png', function(req, res) {
  res.sendFile(path.join(__dirname + '/../img/mouse.png'));
});

app.get('/img/wasd.jpg', function(req, res) {
  res.sendFile(path.join(__dirname + '/../img/wasd.jpg'));
});

app.post('/goGame', function(req, res) {
  let nick = req.body && req.body.nick != null ? String(req.body.nick).trim() : '';
  if (nick.length > 0)
    playersInQueue.push(nick);
  res.sendFile(path.join(__dirname, '/index.html'));
});

server.listen(54070, "0.0.0.0");

require('dns').lookup(require('os').hostname(), function (err, add, fam) {
  console.log('addr: '+add);
});
/**
 * Single exit path for a player leaving the match, used both when the player
 * is killed and when the socket disconnects. It removes every trace of the
 * player (match data + leaderboard entry) exactly once. Kills additionally
 * credit the killer and drop the victim's current weapon on a passable square.
 */
function leavePlayer(socketId, options) {
  options = options || {};
  let player = players[socketId];
  if (!player)
    return false;

  // Remove the player first so no later broadcast, bullet or item collision
  // can see them, and so a delayed 'disconnect' event becomes a no-op.
  delete players[socketId];

  if (options.killed) {
    let killerId = player.killedBy;
    if (killerId && killerId !== socketId && players[killerId]) {
      model.leaderboard.addPoint(killerId);
    }
    player.dropItem(model.getItems().array, model.getMap(), true);
  }

  model.leaderboard.removeEntry(socketId);

  if (options.notifyDeath) {
    let socket = io.sockets.connected[socketId];
    if (socket) {
      try {
        socket.emit('death');
      } finally {
        socket.disconnect(true);
      }
    }
  }

  console.log('Player left: ' + player.name + ' ' + socketId);
  return true;
}

function findSpawnPoint() {
  let x, y;
  do {
    x = Math.floor(Math.random()*5000);
    y = Math.floor(Math.random()*5000);
  } while(!model.map.square[Math.floor(y/50)][Math.floor(x/50)].isPassable);
  return { x: x, y: y };
}

io.on('connection', function(socket) {
  socket.on('new player', function() {
    // 'new player' is only allowed to create a player once per socket; a
    // repeated emit must not consume a second queued nickname.
    if (players[socket.id])
      return;

    let name = playersInQueue.length > 0 ? playersInQueue.shift() : DEFAULT_PLAYER_NAME;
    let spawn = findSpawnPoint();
    let player = model.getNewPlayer(spawn.x, spawn.y, 1000, 0, name);
    players[socket.id] = player;
    console.log("Player connected: " + player.name + " " + socket.id);
    model.leaderboard.addEntry(player.name, socket.id, 0);
  });

  socket.on('disconnect', function() {
    if (players[socket.id]) {
      // The socket is already gone: clean up the match data and scoreboard
      // entry, but do not try to notify the departed player.
      leavePlayer(socket.id, { notifyDeath: false });
    }
  });

  socket.on('input', function(input) {
    let player = players[socket.id];
    if (!player || player.health <= 0)
      return;

    let square = model.map.squareAtWorld(player.x, player.y);
    if (!square)
      return;
    let speed = square.speed;
    player.health -= square.damage;
    let oldX = player.x;
    let oldY = player.y;
    player.direction=input.direction;


    player.y = player.y - speed*input.up + speed*input.down;
    if (!model.map.isPassableWorld(player.x, player.y+25) || !model.map.isPassableWorld(player.x, player.y-25) ||
        !model.map.isPassableWorld(player.x+25, player.y) || !model.map.isPassableWorld(player.x-25, player.y))
            player.y = oldY;

    player.x = player.x - speed*input.left + speed*input.right;
    if (!model.map.isPassableWorld(player.x, player.y+25) || !model.map.isPassableWorld(player.x, player.y-25) ||
        !model.map.isPassableWorld(player.x+25, player.y) || !model.map.isPassableWorld(player.x-25, player.y))
          player.x = oldX;


    if (input.LMB == true)
      player.weapon.shoot( player.x, player.y, player.direction, bulletPhysics, socket.id);
    else
      player.weapon.triggered = 0;
  });


});

let playerMap=[];//used to send map to players, they get only 21x17 squares
for (let i = 0; i < 17; i++) {
  playerMap[i] = [];
  for (let j = 0; j < 21; j++) {
    playerMap[i][j]='grass';
  }
}

setInterval(function() {
  bulletPhysics.checkRange();
  bulletPhysics.update(model.getMap());
  bulletPhysics.checkHits(players);
  model.getItems().checkColissions(players, model.getMap());

  // Snapshot the ids so removals below cannot disturb iteration.
  let playerIds = Object.keys(players);

  // First resolve every death for this frame, so the broadcasts below never
  // include a dead player and the killer's score is already up to date.
  for (let index = 0; index < playerIds.length; index++) {
    let key = playerIds[index];
    let player = players[key];
    if (player && player.health <= 0) {
      leavePlayer(key, { killed: true, notifyDeath: true });
    }
  }

  // Now broadcast to everyone who is still in the match.
  for (let index = 0; index < playerIds.length; index++) {
    let key = playerIds[index];
    let thisPlayer = players[key];
    if (!thisPlayer)
      continue; // left this frame (killed or disconnected)

    let thisPlayerAbsolute=thisPlayer;
    let emitPlayers = JSON.parse(JSON.stringify(players));
    for (let key2 in emitPlayers) {
      emitPlayers[key2].x=emitPlayers[key2].x - thisPlayer.x + 500;
      emitPlayers[key2].y=emitPlayers[key2].y - thisPlayer.y + 400;
    }

    for (let i = 0; i < 17; i++) {
      for (let j = 0; j < 21; j++) {
        playerMap[i][j]=model.map.square[Math.min(Math.max(Math.floor(thisPlayer.y/50)-8+i , 0) , 99)]
        [Math.min(Math.max(Math.floor(thisPlayer.x/50)-10+j , 0) , 99)].type;
      }
    }

    let socket = io.sockets.connected[key];
    if (socket)
      socket.emit('update', emitPlayers, thisPlayer, thisPlayerAbsolute, playerMap, bulletPhysics.bullets, model.getItems().array, model.leaderboard.array);
  }}, 1000 / 60);





  ////////////////////////////////////////////////////////////////////////////////

// Exposed for tests/tooling; the game itself does not depend on these exports.
module.exports = {
  app: app,
  server: server,
  io: io,
  model: model,
  players: players,
  playersInQueue: playersInQueue,
  bulletPhysics: bulletPhysics,
  leavePlayer: leavePlayer
};
