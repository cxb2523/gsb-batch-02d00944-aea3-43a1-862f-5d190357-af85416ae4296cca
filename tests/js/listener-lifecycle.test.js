// Tests for the javascript emitted by WebToolPlugins.gd: the shortcut
// interception must bind once, release on page hide and never duplicate.
// Run with: node tests/js/listener-lifecycle.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  createDocumentStub,
  createWindowStub,
} = require('./dom-shim');

const WEB_TOOL_PLUGINS_GD = path.resolve(
  __dirname,
  '../../godot/Scripts/WebToolPlugins.gd'
);

// Pulls the triple-quoted javascript block installed by _bind_shortcut_listener
// out of the GDScript source, so the tests execute the real shipped code.
function extractInjectedHandlerScript() {
  const source = fs.readFileSync(WEB_TOOL_PLUGINS_GD, 'utf8');
  const match = /_bind_shortcut_listener[\s\S]*?eval\("""([\s\S]*?)"""/.exec(source);
  assert.ok(match, 'could not find the injected shortcut handler script');
  return match[1];
}

function createLifecycleContext() {
  const document = createDocumentStub();
  const keydownListeners = [];
  const visibilityListeners = [];
  document.addEventListener = (type, handler, useCapture) => {
    if (type === 'keydown') keydownListeners.push({ handler, useCapture });
    if (type === 'visibilitychange') visibilityListeners.push(handler);
  };
  document.removeEventListener = (type, handler) => {
    const bucket = type === 'keydown' ? keydownListeners : visibilityListeners;
    const index = bucket.findIndex((entry) => entry.handler === handler);
    if (index >= 0) bucket.splice(index, 1);
  };

  const window = createWindowStub(document);
  const context = { window, document, console, performance: window.performance };
  context.globalThis = context;
  vm.createContext(context);
  return { context, document, keydownListeners, visibilityListeners };
}

test('shortcut handler and visibility handler are installed once', () => {
  const { context, keydownListeners, visibilityListeners } = createLifecycleContext();
  const script = extractInjectedHandlerScript();

  vm.runInContext(script, context);
  assert.equal(keydownListeners.length, 1, 'exactly one keydown listener');
  assert.equal(keydownListeners[0].useCapture, true, 'keydown uses capture phase');
  assert.equal(typeof context.window.__godotWebToolShortcutHandler, 'function');
  assert.equal(typeof context.window.__godotWebToolVisibilityHandler, 'function');

  // Running the same injection again (simulating a second _ready without the
  // GDScript guard) would simply replace the handlers; document keeps one
  // keydown binding because the visibility handler always references the
  // current window function.
  vm.runInContext(script, context);
  assert.equal(keydownListeners.length, 1, 're-injection does not duplicate keydown listeners');
  assert.equal(visibilityListeners.length, 0, 'visibilitychange is bound by _ready separately');
});

test('page hide releases the keydown listener and showing it again rebinds it', () => {
  const { context, document, keydownListeners } = createLifecycleContext();
  vm.runInContext(extractInjectedHandlerScript(), context);
  assert.equal(keydownListeners.length, 1);

  // Simulate the page being hidden
  document.hidden = true;
  context.window.__godotWebToolVisibilityHandler();
  assert.equal(keydownListeners.length, 0, 'keydown listener removed while hidden');

  // Simulate the page becoming visible again
  document.hidden = false;
  context.window.__godotWebToolVisibilityHandler();
  assert.equal(keydownListeners.length, 1, 'keydown listener rebound when visible');
  assert.equal(keydownListeners[0].handler, context.window.__godotWebToolShortcutHandler);
});

test('repeated visibility toggles never accumulate listeners', () => {
  const { context, document, keydownListeners } = createLifecycleContext();
  vm.runInContext(extractInjectedHandlerScript(), context);

  for (let i = 0; i < 5; i += 1) {
    document.hidden = true;
    context.window.__godotWebToolVisibilityHandler();
    assert.equal(keydownListeners.length, 0, `hidden iteration ${i} has no listeners`);
    document.hidden = false;
    context.window.__godotWebToolVisibilityHandler();
    assert.equal(keydownListeners.length, 1, `visible iteration ${i} has exactly one listener`);
  }
});

test('the GDScript exit cleanup removes every listener and global handler', () => {
  const source = fs.readFileSync(WEB_TOOL_PLUGINS_GD, 'utf8');
  assert.match(source, /removeEventListener\('keydown'/, '_exit_tree removes the keydown listener');
  assert.match(source, /removeEventListener\('visibilitychange'/, '_exit_tree removes the visibility listener');
  assert.match(source, /delete window\.__godotWebToolShortcutHandler/, 'shortcut handler reference is deleted');
  assert.match(source, /delete window\.__godotWebToolVisibilityHandler/, 'visibility handler reference is deleted');
  assert.match(source, /if not _shortcut_listener_bound:/, 'cleanup is guarded against double release');
});
