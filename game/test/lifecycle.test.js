'use strict';
/*
 * Lifecycle integration test.
 *
 *   cd game && npm test
 *
 * Starts the real server (server.js) in-process, connects two or more real
 * socket.io clients and verifies the "player leaves the match" path:
 *   - queued nicknames are consumed once, empty queue falls back to 'noName'
 *   - a nickname never occupies two leaderboard rows
 *   - disconnect removes the player from the match + leaderboard and stops
 *     broadcasts to that socket
 *   - a kill credits the killer exactly once, emits 'death' once, removes the
 *     victim, and drops the victim's weapon on a passable in-map square
 *   - the main loop survives a frame where players die and disconnect at once
 */

const http = require('http');
const path = require('path');
const assert = require('assert');

const GAME_DIR = path.join(__dirname, '..');
process.chdir(GAME_DIR);

const Model = require(path.join(GAME_DIR, 'static', 'server', 'Model.js'));

// Requiring server.js starts the real HTTP/socket.io server on port 54070.
const srv = require(path.join(GAME_DIR, 'server.js'));
const ioClient = require('socket.io-client');

const BASE = 'http://127.0.0.1:54070';
const DEATH_TIMEOUT_MS = 8000;

const results = [];
let failures = 0;

async function test(name, fn) {
  try {
    const detail = await fn();
    results.push({ ok: true, name });
    console.log(`PASS  ${name}${detail ? ' :: ' + detail : ''}`);
  } catch (err) {
    failures++;
    results.push({ ok: false, name, err });
    console.log(`FAIL  ${name} :: ${err.message}`);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function httpPost(route, body) {
  return new Promise((resolve, reject) => {
    const data = new URLSearchParams(body).toString();
    const req = http.request(BASE + route, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': Buffer.byteLength(data)
      }
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(data);
  });
}

function connect() {
  return new Promise((resolve, reject) => {
    const socket = ioClient(BASE, { transports: ['websocket'], reconnection: false, forceNew: true });
    const state = { socket, updates: 0, deaths: 0, lastUpdate: null };
    socket.on('update', (players, self, selfAbs, map, bullets, items, leaderboard) => {
      state.updates++;
      state.lastUpdate = { players, self, selfAbs, map, bullets, items, leaderboard };
    });
    socket.on('death', () => { state.deaths++; });
    socket.on('connect', () => resolve(state));
    socket.on('connect_error', reject);
  });
}

async function join(nick) {
  if (nick !== undefined)
    await httpPost('/goGame', { nick });
  const client = await connect();
  client.socket.emit('new player');
  await waitFor(() => client.lastUpdate, 3000, 'new player update');
  return client;
}

async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(20);
  }
  throw new Error('timeout waiting for ' + (label || 'condition'));
}

function idOf(name) {
  for (const id in srv.players) {
    if (srv.players[id] && srv.players[id].name === name) return id;
  }
  return null;
}

function findOpenGrassPair(map) {
  for (let y = 5; y < 95; y++) {
    for (let x = 5; x < 93; x++) {
      if (map.square[y][x].type === 'grass' && map.square[y][x + 2].type === 'grass') {
        return { x: x * 50 + 25, y: y * 50 + 25 };
      }
    }
  }
  return null;
}

async function main() {
  await sleep(400); // let the server bind

  let alice, bob, carol;

  await test('queued nickname is consumed once; empty queue uses default name', async () => {
    alice = await join('Alice');
    bob = await join('Bob');
    carol = await join();            // no /goGame: default name
    assert.strictEqual(alice.lastUpdate.self.name, 'Alice');
    assert.strictEqual(bob.lastUpdate.self.name, 'Bob');
    assert.strictEqual(carol.lastUpdate.self.name, 'noName');
    return 'Alice, Bob, noName';
  });

  await test('blank nickname is not queued', async () => {
    await httpPost('/goGame', { nick: '   ' });
    assert.strictEqual(srv.playersInQueue.length, 0);
    return 'queue empty';
  });

  await test('repeated "new player" does not consume the queue twice', async () => {
    await httpPost('/goGame', { nick: 'Queued' });
    alice.socket.emit('new player');
    await sleep(150);
    assert.strictEqual(alice.lastUpdate.self.name, 'Alice');
    assert.strictEqual(srv.playersInQueue.length, 1, 'queued nickname was consumed');
    srv.playersInQueue.length = 0;
    return 'queue preserved';
  });

  await test('one leaderboard row per nickname', async () => {
    await httpPost('/goGame', { nick: 'Alice' });
    const dup = await join();
    const rows = srv.model.leaderboard.array.filter(e => e.name === 'Alice');
    assert.strictEqual(rows.length, 1, 'duplicate Alice rows: ' + rows.length);
    assert.ok(rows[0].socketIds.indexOf(dup.socket.id) !== -1);
    dup.socket.disconnect();
    await sleep(200);
    assert.strictEqual(srv.model.leaderboard.array.filter(e => e.name === 'Alice').length, 1,
      'row disappeared while the original Alice is still playing');
    return 'single row, survives duplicate leaving';
  });

  await test('disconnect removes player, stops updates/deaths and collisions', async () => {
    const updatesBefore = carol.updates;
    carol.socket.disconnect();
    await sleep(350);
    assert.strictEqual(carol.updates, updatesBefore, 'client received updates after disconnect');
    assert.strictEqual(carol.deaths, 0);
    assert.strictEqual(idOf('noName'), null);
    assert.strictEqual(srv.model.leaderboard.findByName('noName'), null);
    // Remaining players no longer see the departed player.
    const start = alice.updates;
    await waitFor(() => alice.updates > start, 2000, 'fresh update');
    const names = Object.values(alice.lastUpdate.players).map(p => p.name);
    assert.ok(names.indexOf('noName') === -1, 'players still contains noName: ' + names);
    return 'clean';
  });

  await test('unrelated socket cannot process a departed player', async () => {
    // The bullet/item collision loops take `players`; a departed id must be gone.
    assert.strictEqual(srv.players[carol.socket.id], undefined);
    return 'absent from players map';
  });

  await test('kill credits killer once and drops weapon on passable square', async () => {
    const map = srv.model.getMap();
    const spot = findOpenGrassPair(map);
    assert.ok(spot, 'no open grass pair found');

    const alicePlayer = srv.players[idOf('Alice')];
    const bobPlayer = srv.players[idOf('Bob')];
    // Put the victim on a grass square next to a wall-ish environment and give
    // them a rifle so the drop is a real weapon.
    bobPlayer.weapon = new Model.Rifle();
    bobPlayer.health = 1000;
    bobPlayer.x = spot.x + 100;
    bobPlayer.y = spot.y;
    alicePlayer.x = spot.x;
    alicePlayer.y = spot.y;

    const scoreBefore = srv.model.leaderboard.findByName('Alice').score;
    const itemsBefore = srv.model.getItems().array.slice();
    const bobId = idOf('Bob');

    const deadline = Date.now() + DEATH_TIMEOUT_MS;
    let lmb = false;
    while (Date.now() < deadline && bob.deaths === 0) {
      const angle = Math.atan2(bobPlayer.y - alicePlayer.y, bobPlayer.x - alicePlayer.x);
      lmb = !lmb;
      alice.socket.emit('input', {
        up: false, down: false, left: false, right: false, direction: angle, LMB: lmb
      });
      await sleep(40);
    }
    alice.socket.emit('input', {
      up: false, down: false, left: false, right: false, direction: 0, LMB: false
    });

    assert.ok(bob.deaths > 0, 'victim never died');
    assert.strictEqual(bob.deaths, 1, 'death emitted ' + bob.deaths + ' times');
    await sleep(200);

    assert.strictEqual(srv.model.leaderboard.findByName('Alice').score, scoreBefore + 1);
    assert.strictEqual(srv.players[bobId], undefined, 'victim left in players');
    assert.strictEqual(srv.model.leaderboard.findByName('Bob'), null, 'victim left in leaderboard');

    const fresh = srv.model.getItems().array.filter(i => itemsBefore.indexOf(i) === -1);
    const drop = fresh.find(i => typeof i.shoot === 'function');
    assert.ok(drop, 'no weapon dropped');
    assert.ok(drop.x >= 0 && drop.x <= 5000 && drop.y >= 0 && drop.y <= 5000,
      'drop outside map: ' + drop.x + ',' + drop.y);
    assert.ok(map.isPassableWorld(drop.x, drop.y),
      'drop on impassable tile: ' + map.squareAtWorld(drop.x, drop.y).type);
    return `score ${scoreBefore} -> ${scoreBefore + 1}, drop ${drop.spriteName} @ ${Math.round(drop.x)},${Math.round(drop.y)}`;
  });

  await test('drop relocation handles map edge and corners', () => {
    const model = new Model();
    const player = model.getNewPlayer(0, 0, 1000, 0, 'Edge');
    player.weapon = new Model.Rifle();
    const before = model.getItems().array.length;
    player.dropItem(model.getItems().array, model.getMap(), true);
    const dropped = model.getItems().array[model.getItems().array.length - 1];
    assert.strictEqual(model.getItems().array.length, before + 1);
    assert.ok(dropped.x >= 0 && dropped.x <= 5000 && dropped.y >= 0 && dropped.y <= 5000);
    assert.ok(model.getMap().isPassableWorld(dropped.x, dropped.y),
      'edge drop landed on ' + model.getMap().squareAtWorld(dropped.x, dropped.y).type);
    return `edge drop relocates to ${dropped.x},${dropped.y}`;
  });

  await test('pistol is not dropped when picking up a weapon', () => {
    const model = new Model();
    const player = model.getNewPlayer(505, 505, 1000, 0, 'P');
    const pickups = model.getItems().array.filter(i => typeof i.shoot === 'function' && !(i instanceof Model.Pistol));
    const before = model.getItems().array.length;
    player.pickUpItem(pickups[0], model.getItems().array, model.getMap());
    assert.strictEqual(model.getItems().array.length, before, 'pistol was dropped');
    return 'no pistol drop';
  });

  await test('movement is blocked by walls and out-of-map positions', async () => {
    const model = srv.model;
    const map = model.getMap();
    // Find a passable tile whose right neighbour is blocked.
    let spot = null;
    for (let y = 1; y < 99 && !spot; y++) {
      for (let x = 1; x < 98; x++) {
        if (map.square[y][x].isPassable && !map.square[y][x + 1].isPassable) {
          spot = { x: x * 50 + 25, y: y * 50 + 25 };
          break;
        }
      }
    }
    assert.ok(spot, 'no wall-adjacent tile found');
    const rubber = await join();
    const id = idOf('noName');
    const p = srv.players[id];
    p.x = spot.x; p.y = spot.y;
    p.health = 1000;
    const startX = p.x;
    // Walk right into the wall for a while.
    const deadline = Date.now() + 800;
    while (Date.now() < deadline) {
      rubber.socket.emit('input', { up: false, down: false, left: false, right: true, direction: 0, LMB: false });
      await sleep(20);
    }
    rubber.socket.emit('input', { up: false, down: false, left: false, right: false, direction: 0, LMB: false });
    assert.ok(p.x <= startX + 30, 'player walked through a wall: ' + startX + ' -> ' + p.x);
    assert.ok(map.isPassableWorld(p.x, p.y), 'player ended on impassable tile');
    rubber.socket.disconnect();
    await sleep(200);
    return 'blocked at ' + Math.round(p.x);
  });

  await test('main loop survives deaths and disconnects in the same frame', async () => {    const storms = [];
    for (let i = 0; i < 4; i++)
      storms.push(await join());
    await sleep(100);

    const victims = Object.keys(srv.players)
      .filter(id => srv.players[id].name === 'noName')
      .slice(0, 2);
    for (const id of victims) srv.players[id].health = -1;
    storms[2].socket.disconnect();

    const before = alice.updates;
    await sleep(500);
    assert.ok(alice.updates > before, 'server stopped broadcasting after the storm');
    assert.ok(storms[0].deaths + storms[1].deaths > 0 || storms[3].deaths > 0,
      'no death was processed');
    assert.ok(srv.players[idOf('Alice')], 'surviving player was removed');
    for (const c of storms) if (c.socket.connected) c.socket.disconnect();
    return 'loop stayed alive';
  });

  alice.socket.disconnect();
  bob.socket.disconnect();
  await sleep(300);
  assert.strictEqual(srv.model.leaderboard.findByName('Alice'), null);
  assert.strictEqual(srv.model.leaderboard.findByName('Bob'), null);

  console.log('\n' + (failures === 0 ? 'ALL PASSED' : failures + ' FAILED'));
  return failures === 0 ? 0 : 1;
}

main()
  .then(code => { process.exitCode = code; })
  .catch(err => { console.error(err); process.exitCode = 1; })
  .then(() => setTimeout(() => process.exit(process.exitCode || 0), 200));
