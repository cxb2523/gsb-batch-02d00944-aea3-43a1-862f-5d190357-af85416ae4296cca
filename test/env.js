/* globals global */
/**
 * Builds an isolated browser-like environment for MineSweeper.js in plain
 * Node: the jQuery shim, a fake Worker (or a synchronous no-Worker mode),
 * a deterministic clock and localStorage/alert/prompt stubs.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');
const jQuery = require('./jquery-shim');

class FakeWorker {
  constructor(scriptPath) {
    this.scriptPath = scriptPath;
    this.onmessage = null;
    this.sent = [];
    // When false, replies are held until deliverHeld() is called so a
    // test can simulate a reply arriving after a new game has started.
    this.autoDeliver = true;
    this.held = [];
    this.runner = require(path.resolve(
      __dirname,
      '..',
      'js',
      'cell_toucher.js'
    ));
  }

  postMessage(json) {
    let job = JSON.parse(json);
    this.sent.push(job);
    let reply = this.runner.runMinesweeperJob(job);
    if (this.autoDeliver) {
      this.deliver(reply);
    } else {
      this.held.push(reply);
    }
  }

  deliver(reply) {
    if (this.onmessage) {
      this.onmessage({ data: JSON.stringify(reply) });
    }
  }

  deliverHeld() {
    let held = this.held.slice();
    this.held = [];
    held.forEach((r) => this.deliver(r));
  }

  terminate() {
    this.onmessage = null;
  }
}

class FakeClock {
  constructor() {
    this.intervals = new Map();
    this.timeouts = new Map();
    this.nextId = 1;
    this.now = 0;
  }

  setInterval(fn) {
    let id = this.nextId++;
    this.intervals.set(id, fn);
    return id;
  }

  clearInterval(id) {
    this.intervals.delete(id);
  }

  setTimeout(fn) {
    let id = this.nextId++;
    this.timeouts.set(id, fn);
    return id;
  }

  clearTimeout(id) {
    this.timeouts.delete(id);
  }

  // Fire every registered interval exactly once, in registration order.
  tick() {
    this.now += 1;
    Array.from(this.intervals.values()).forEach((fn) => fn());
  }

  tickTimes(n) {
    for (let i = 0; i < n; i++) {
      this.tick();
    }
  }

  fireTimeouts() {
    let fns = Array.from(this.timeouts.values());
    this.timeouts.clear();
    fns.forEach((fn) => fn());
  }
}

function loadMineSweeper() {
  // MineSweeper.js wraps everything in jQuery(function ($) {...}); the
  // shim queues that callback, so run the file in a sandbox whose globals
  // are the same objects this helper exposes, then flush the queue.
  let sandboxModule = { exports: {} };
  let source = fs.readFileSync(
    path.resolve(__dirname, '..', 'js', 'MineSweeper.js'),
    'utf8'
  );
  let sandbox = vm.createContext({
    jQuery,
    $: jQuery,
    window: global.window,
    Worker: global.Worker,
    alert: global.alert,
    console,
    JSON,
    Math,
    parseInt,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    module: sandboxModule,
    localStorage: global.localStorage,
  });
  vm.runInContext(source, sandbox, { filename: 'MineSweeper.js' });
  jQuery._runReady();
  // The constructor self-registers its CommonJS export on first
  // definition; instantiate once so the export becomes available.
  let MineSweeper = sandbox.MineSweeper || sandboxModule.exports;
  if (!MineSweeper) {
    throw new Error('MineSweeper constructor was not exported');
  }
  return MineSweeper;
}

function createEnv(options) {
  options = options || {};
  jQuery._reset();

  let clock = new FakeClock();
  let alerts = [];
  let prompts = [];
  let storage = {};

  let windowObj = {
    JSON,
    Worker: options.sync ? undefined : FakeWorker,
    setInterval: clock.setInterval.bind(clock),
    clearInterval: clock.clearInterval.bind(clock),
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    prompt: function (msg, def) {
      prompts.push({ msg, def });
      return 'Tester';
    },
  };
  // Synchronous branch globals provided by cell_toucher.js in a browser.
  if (options.sync) {
    let toucher = require(path.resolve(
      __dirname,
      '..',
      'js',
      'cell_toucher.js'
    ));
    windowObj.touchAdjacent = toucher.touchAdjacent;
    windowObj.minesweeperCalculateWin = toucher.minesweeperCalculateWin;
    windowObj.runMinesweeperJob = toucher.runMinesweeperJob;
  }

  global.window = windowObj;
  global.Worker = windowObj.Worker;
  global.alert = function (msg) {
    alerts.push(msg);
  };
  global.localStorage = {
    getItem(k) {
      return Object.prototype.hasOwnProperty.call(storage, k)
        ? storage[k]
        : null;
    },
    setItem(k, v) {
      storage[k] = String(v);
    },
    removeItem(k) {
      delete storage[k];
    },
    _dump() {
      return Object.assign({}, storage);
    },
  };
  global.setInterval = clock.setInterval.bind(clock);
  global.clearInterval = clock.clearInterval.bind(clock);
  global.setTimeout = clock.setTimeout.bind(clock);
  global.clearTimeout = clock.clearTimeout.bind(clock);

  let MineSweeper = loadMineSweeper();
  let ms = new MineSweeper();
  ms.timerIntervalMs = 25;
  ms.init();

  return {
    ms,
    clock,
    alerts,
    prompts,
    storage: global.localStorage,
    $: jQuery,
    worker: ms.worker,
  };
}

module.exports = { createEnv, FakeWorker, FakeClock, jQuery };
