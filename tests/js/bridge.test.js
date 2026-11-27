// Node based tests for the browser side of the web command bridge.
// Run with: node tests/js/bridge.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  createDocumentStub,
  createWindowStub,
  extractInlineScripts,
} = require('./dom-shim');

const TEMPLATES_DIR = path.resolve(__dirname, '../../godot/WebGLTemplates');
const RELEASE_HTML = path.join(TEMPLATES_DIR, 'Release/index.html');
const DEVELOP_HTML = path.join(TEMPLATES_DIR, 'Develop/index.html');
const SHARED_PLUGINS = path.join(TEMPLATES_DIR, 'Release/web-tool-plugins.js');

// Builds an isolated browser-like context and runs the given scripts in order.
function createBrowserContext(extraScripts = []) {
  const document = createDocumentStub();
  const window = createWindowStub(document);
  const navigator = { userAgent: 'node-test' };
  const URLSearchParams = class {
    get() { return null; }
  };
  // Placeholder for the godot engine loader referenced by the templates
  class Engine {
    constructor() {}
    startGame() {
      return Promise.resolve();
    }
  }

  const context = {
    window,
    document,
    navigator,
    URLSearchParams,
    Engine,
    // Godot replaces these export placeholders when producing the final html
    $GODOT_CONFIG: {},
    $GODOT_PROJECT_NAME: 'TestProject',
    $GODOT_URL: 'godot.js',
    console,
    performance: window.performance,
    setTimeout,
    clearTimeout,
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const script of extraScripts) {
    vm.runInContext(script, context);
  }
  return { context, document, window };
}

function loadSharedPlugins() {
  return fs.readFileSync(SHARED_PLUGINS, 'utf8');
}

function loadInlineTemplateScripts(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  return extractInlineScripts(html);
}

// --- Release template --------------------------------------------------------

test('Release template exposes godotFunctions.runCommand and externalator shim', () => {
  const { context } = createBrowserContext(loadInlineTemplateScripts(RELEASE_HTML));
  assert.equal(typeof context.window.godotFunctions, 'object');
  assert.equal(typeof context.window.externalator, 'object');
  assert.equal(typeof context.window.externalator.addGodotFunction, 'function');
  assert.equal(typeof context.window.runCommand, 'function');
});

test('Release: runCommand("help") dispatches to the registered godot callback (acceptance)', () => {
  const { context } = createBrowserContext(loadInlineTemplateScripts(RELEASE_HTML));
  const calls = [];
  const godotCallback = (args) => calls.push(args);

  // Simulates WebCommands.gd registering through the externalator shim
  context.window.externalator.addGodotFunction('runCommand', godotCallback);

  context.window.runCommand('help');
  assert.deepEqual(calls, ['help']);

  // Array form, as godot callbacks commonly receive it
  context.window.godotFunctions.runCommand(['set_time_scale', 0.5]);
  assert.deepEqual(calls, ['help', ['set_time_scale', 0.5]]);
});

test('Release: direct godotFunctions.runCommand works without externalator knowledge', () => {
  const { context } = createBrowserContext(loadInlineTemplateScripts(RELEASE_HTML));
  const calls = [];
  context.window.godotFunctions.runCommand = (args) => calls.push(args);
  context.window.runCommand(['help']);
  assert.deepEqual(calls, [['help']]);
});

test('Release: runCommand before engine start throws a descriptive error instead of a type crash', () => {
  const { context } = createBrowserContext(loadInlineTemplateScripts(RELEASE_HTML));
  delete context.window.godotFunctions.runCommand;
  assert.throws(() => context.window.runCommand('help'), /not available yet/);
});

// --- Develop template --------------------------------------------------------

test('Develop template shim is idempotent when its inline script runs twice', () => {
  const scripts = loadInlineTemplateScripts(DEVELOP_HTML);
  // The shim block is the inline script that defines externalator
  const shimBlock = scripts.find((block) => block.includes('addGodotFunction'));
  assert.ok(shimBlock, 'Develop template contains the externalator shim');

  const { context } = createBrowserContext([shimBlock, shimBlock]);
  let registrationCount = 0;
  context.window.godotFunctions = new Proxy(context.window.godotFunctions, {
    set(target, prop, value) {
      if (prop === 'runCommand') registrationCount += 1;
      target[prop] = value;
      return true;
    },
  });
  context.window.externalator.addGodotFunction('runCommand', () => {});
  context.window.externalator.addGodotFunction('runCommand', () => {});
  assert.equal(registrationCount, 2, 'each registration still updates the single runCommand slot');
  assert.equal(typeof context.window.godotFunctions.runCommand, 'function');
});

// --- Shared web-tool-plugins.js ----------------------------------------------

test('WebToolPlugins renders paused/timeScale variables into its own info panel (Release path)', () => {
  const { context, document } = createBrowserContext([loadSharedPlugins()]);
  const WebToolPlugins = context.WebToolPlugins;

  WebToolPlugins._SetStringVariable('paused', 'true');
  WebToolPlugins._SetStringVariable('timeScale', '0.5');
  WebToolPlugins._SetStringVariable('gameState', 'Paused');

  const infoPanel = document.getElementById('infoPanel');
  assert.ok(infoPanel, 'info panel was created');
  const stateEntry = infoPanel.children.find((el) => el.id === 'gameStateEntry');
  const timeEntry = infoPanel.children.find((el) => el.id === 'timeScaleEntry');
  assert.ok(stateEntry, 'game state entry exists');
  assert.equal(stateEntry.textContent, 'State: Paused');
  assert.equal(stateEntry.className, 'paused');
  assert.ok(timeEntry, 'time scale entry exists');
  assert.equal(timeEntry.textContent, 'Time scale: 0.5');
});

test('WebToolPlugins switches the panel back to Running and keeps time scale display', () => {
  const { context, document } = createBrowserContext([loadSharedPlugins()]);
  const WebToolPlugins = context.WebToolPlugins;

  WebToolPlugins._SetStringVariable('paused', 'true');
  WebToolPlugins._SetStringVariable('gameState', 'Paused');
  WebToolPlugins._SetStringVariable('timeScale', '0.25');
  WebToolPlugins._SetStringVariable('paused', 'false');
  WebToolPlugins._SetStringVariable('gameState', 'Running');

  const stateEntry = document.getElementById('infoPanel')
    .children.find((el) => el.id === 'gameStateEntry');
  assert.equal(stateEntry.textContent, 'State: Running');
  assert.equal(stateEntry.className, 'running');

  const timeEntry = document.getElementById('infoPanel')
    .children.find((el) => el.id === 'timeScaleEntry');
  assert.equal(timeEntry.textContent, 'Time scale: 0.25');
});

test('WebToolPlugins keeps legacy window variables for Develop template compatibility', () => {
  const { context } = createBrowserContext([loadSharedPlugins()]);
  context.WebToolPlugins._SetStringVariable('godotVersion', '4.4.1');
  assert.equal(context.window.godotVersion, '4.4.1');
  assert.equal(context.WebToolPlugins._stringVariables.godotVersion, '4.4.1');
});

test('WebToolPlugins visibility toggle works without the Develop debug console', () => {
  const { context, document } = createBrowserContext([loadSharedPlugins()]);
  const WebToolPlugins = context.WebToolPlugins;
  // Push a variable first so the info panel gets created
  WebToolPlugins._SetStringVariable('gameState', 'Running');
  WebToolPlugins._SetInfoPanelVisible(true);
  const infoPanel = document.getElementById('infoPanel');
  assert.equal(infoPanel.style.visibility, 'visible');
  WebToolPlugins._SetInfoPanelVisible(false);
  assert.equal(infoPanel.style.visibility, 'hidden');
});

test('Develop template: visibility delegates to the debug console when present', () => {
  const { context } = createBrowserContext([loadSharedPlugins()]);
  const visibilityCalls = [];
  // The Develop debug console defines this global function
  context.setInfoPanelVisible = (visible) => visibilityCalls.push(visible);

  context.WebToolPlugins._SetInfoPanelVisible(true);
  context.WebToolPlugins._SetInfoPanelVisible(false);
  assert.deepEqual(visibilityCalls, [true, false]);
});

test('Develop template: plugin variables coexist with the debug console info panel', () => {
  const { context, document } = createBrowserContext([loadSharedPlugins()]);
  // Simulate the debug console having already created an info panel
  const existingPanel = document.createElement('div');
  existingPanel.id = 'infoPanel';
  document.body.appendChild(existingPanel);
  document.registerId('infoPanel', existingPanel);

  context.WebToolPlugins._SetStringVariable('gameState', 'Paused');
  context.WebToolPlugins._SetStringVariable('timeScale', '0.5');

  // The plugin reuses the existing panel instead of creating a second one
  const panels = document.body.children.filter((el) => el.id === 'infoPanel');
  assert.equal(panels.length, 1);
  const stateEntry = existingPanel.children.find((el) => el.id === 'gameStateEntry');
  assert.equal(stateEntry.textContent, 'State: Paused');
});

test('WebToolPlugins time and fps tracking hooks still fire', () => {
  const { context } = createBrowserContext([loadSharedPlugins()]);
  const events = [];
  context.onAddTimeTracker = (name) => events.push(['time', name]);
  context.onFpsTrackingEvent = (fps) => events.push(['fps', fps]);

  context.WebToolPlugins._AddTimeTrackingEvent('Start');
  context.WebToolPlugins._AddFpsTrackingEvent(60.0);

  assert.deepEqual(events, [['time', 'Start'], ['fps', 60.0]]);
});

// --- Simulated end-to-end bridge behavior ------------------------------------

test('end-to-end: paused state and preserved time scale flow from callback to panel (acceptance)', () => {
  // Browser side: Release template + shared plugins
  const browser = createBrowserContext([
    ...loadInlineTemplateScripts(RELEASE_HTML),
    loadSharedPlugins(),
  ]);
  const { context, document } = browser;

  // Simulated engine side: a tiny dispatcher standing in for WebCommands.gd
  const engineState = { paused: false, timeScale: 1.0 };
  const syncPanel = () => {
    context.WebToolPlugins._SetStringVariable('paused', engineState.paused ? 'true' : 'false');
    context.WebToolPlugins._SetStringVariable('gameState', engineState.paused ? 'Paused' : 'Running');
    context.WebToolPlugins._SetStringVariable('timeScale', String(engineState.timeScale));
  };
  context.window.externalator.addGodotFunction('runCommand', (args) => {
    const parts = Array.isArray(args) ? args : [args];
    const command = parts[0];
    if (command === 'set_time_scale') engineState.timeScale = parts[1];
    if (command === 'pause_game') engineState.paused = true;
    if (command === 'unpause_game') engineState.paused = false;
    syncPanel();
  });

  context.window.runCommand(['set_time_scale', 0.5]);
  context.window.runCommand('pause_game');

  const infoPanel = document.getElementById('infoPanel');
  const stateEntry = infoPanel.children.find((el) => el.id === 'gameStateEntry');
  const timeEntry = infoPanel.children.find((el) => el.id === 'timeScaleEntry');
  assert.equal(stateEntry.textContent, 'State: Paused');
  assert.equal(stateEntry.className, 'paused');
  assert.equal(timeEntry.textContent, 'Time scale: 0.5');

  // Acceptance: unpause must not reset the time scale
  context.window.runCommand('unpause_game');
  assert.equal(engineState.paused, false);
  assert.equal(engineState.timeScale, 0.5);
  assert.equal(stateEntry.className, 'running');
  assert.equal(timeEntry.textContent, 'Time scale: 0.5');
});
