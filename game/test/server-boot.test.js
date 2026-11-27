'use strict';
/*
 * Out-of-process boot test: starts the server exactly like a deployment
 * (`node server.js`), then connects real socket.io clients over TCP.
 *
 * Covers the externally observable match-lifecycle contract:
 *   - queued nicknames are consumed once; empty queue -> 'noName'
 *   - same nickname never appears twice on the leaderboard
 *   - a disconnect removes the player from match/leaderboard and stops updates
 *   - the server process survives death-frame and disconnect-frame churn
 *     (a kill is simulated by the in-process suite; here we also shoot at the
 *     other player and verify the server keeps broadcasting without throwing)
 */

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const assert = require('assert');
const ioClient = require('socket.io-client');

const GAME_DIR = path.join(__dirname, '..');
const BASE = 'http://127.0.0.1:54070';

let child = null;
let failures = 0;

async function test(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS  ${name}${detail ? ' :: ' + detail : ''}`);
  } catch (err) {
    failures++;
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
    setTimeout(() => reject(new Error('connect timeout')), 5000);
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error('timeout waiting for ' + (label || 'condition'));
}

function startServer() {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, ['server.js'], {
      cwd: GAME_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    });
    let output = '';
    let ready = false;
    const markReady = () => {
      if (!ready) { ready = true; resolve(); }
    };
    child.stdout.on('data', buf => {
      output += buf.toString();
      if (/addr:/.test(output)) markReady();
    });
    child.stderr.on('data', buf => {
      output += buf.toString();
      process.stderr.write('[server stderr] ' + buf.toString());
    });
    child.on('exit', code => {
      if (!ready) reject(new Error('server exited code=' + code + '\n' + output));
    });
    setTimeout(markReady, 4000);
  });
}

async function main() {
  await startServer();
  await sleep(250);

  let alice, bob, carol;

  await test('boot via "node server.js" and serve /goGame', async () => {
    assert.strictEqual(await httpPost('/goGame', { nick: 'Alice' }), 200);
    assert.strictEqual(await httpPost('/goGame', { nick: 'Bob' }), 200);
    assert.strictEqual(await httpPost('/goGame', { nick: '' }), 200);
    return 'HTTP 200';
  });

  await test('two+ socket clients join; nicknames consumed once, default when empty', async () => {
    alice = await connect(); alice.socket.emit('new player');
    await waitFor(() => alice.lastUpdate, 3000, 'alice update');
    bob = await connect(); bob.socket.emit('new player');
    await waitFor(() => bob.lastUpdate, 3000, 'bob update');
    carol = await connect(); carol.socket.emit('new player');
    await waitFor(() => carol.lastUpdate, 3000, 'carol update');

    assert.strictEqual(alice.lastUpdate.self.name, 'Alice');
    assert.strictEqual(bob.lastUpdate.self.name, 'Bob');
    assert.strictEqual(carol.lastUpdate.self.name, 'noName');
    return `${alice.lastUpdate.self.name}, ${bob.lastUpdate.self.name}, ${carol.lastUpdate.self.name}`;
  });

  await test('leaderboard broadcasts one row per nickname', async () => {
    const names = alice.lastUpdate.leaderboard.map(e => e.name);
    assert.strictEqual(new Set(names).size, names.length, 'duplicate rows: ' + names);
    assert.deepStrictEqual(names.slice().sort(), ['Alice', 'Bob', 'noName']);
    return JSON.stringify(names);
  });

  await test('duplicate nickname joins without adding a second row', async () => {
    await httpPost('/goGame', { nick: 'Alice' });
    const dup = await connect();
    dup.socket.emit('new player');
    await waitFor(() => dup.lastUpdate, 3000, 'dup update');
    assert.strictEqual(dup.lastUpdate.self.name, 'Alice');
    const start = alice.updates;
    await waitFor(() => alice.updates > start, 2000, 'fresh alice update');
    const aliceRows = alice.lastUpdate.leaderboard.filter(e => e.name === 'Alice');
    assert.strictEqual(aliceRows.length, 1);
    dup.socket.disconnect();
    await sleep(250);
    return 'single Alice row after duplicate left';
  });

  await test('disconnect: no more update/death to that socket', async () => {
    const before = carol.updates;
    carol.socket.disconnect();
    await sleep(400);
    assert.strictEqual(carol.updates, before, 'received ' + (carol.updates - before) + ' updates after disconnect');
    assert.strictEqual(carol.deaths, 0);
    return 'silent';
  });

  await test('disconnect: removed from other clients\' player list and leaderboard', async () => {
    const start = alice.updates;
    await waitFor(() => alice.updates > start, 2000, 'fresh update');
    const players = Object.values(alice.lastUpdate.players).map(p => p.name);
    const lb = alice.lastUpdate.leaderboard.map(e => e.name);
    assert.ok(players.indexOf('noName') === -1, 'players: ' + players);
    assert.ok(lb.indexOf('noName') === -1, 'leaderboard: ' + lb);
    return `players=${JSON.stringify(players)} lb=${JSON.stringify(lb)}`;
  });

  await test('server keeps broadcasting while a client shoots and churns', async () => {
    let lmb = false;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      lmb = !lmb;
      alice.socket.emit('input', {
        up: false, down: false, left: false, right: lmb,
        direction: Math.PI / 2, LMB: lmb
      });
      await sleep(25);
    }
    const before = bob.updates;
    await sleep(200);
    assert.ok(bob.updates > before, 'server stopped broadcasting');
    assert.strictEqual(child.exitCode, null, 'server process died');
    return 'alive and broadcasting';
  });

  alice.socket.disconnect();
  bob.socket.disconnect();
  await sleep(250);

  console.log('\n' + (failures === 0 ? 'ALL PASSED' : failures + ' FAILED'));
  return failures === 0 ? 0 : 1;
}

main()
  .then(code => { process.exitCode = code; })
  .catch(err => { console.error(err); process.exitCode = 1; })
  .then(() => {
    if (child && child.exitCode === null) child.kill();
    setTimeout(() => process.exit(process.exitCode || 0), 250);
  });
