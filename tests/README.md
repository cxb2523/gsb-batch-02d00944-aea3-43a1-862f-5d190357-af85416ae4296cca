# Tests for the web command bridge

The suite covers the browser command bridge, the pause / time scale state
machine and the resource cleanup behavior. It has two parts that run without a
browser or an exported web build.

## Running

```bash
# Both parts (requires godot 4.4+ and node 18+ on PATH)
./tests/run-tests.sh

# Or with explicit binaries
GODOT_BIN=/path/to/godot NODE_BIN=/path/to/node ./tests/run-tests.sh

# GDScript part only
godot --headless --path godot --script ../tests/gdscript/run_tests.gd

# Javascript part only
node --test tests/js/bridge.test.js tests/js/listener-lifecycle.test.js
```

## What is covered

### `gdscript/run_tests.gd` (headless Godot, 41 checks)

- `help` and all registered commands dispatch from string and array input
- Unknown commands, empty arrays, `null` and non-string command names report
  errors instead of crashing
- Parameter type validation: wrong types and missing arguments are rejected;
  `int` is accepted for `float` parameters while `bool` is not
- `set_time_scale` rejects negative, infinite and `NaN` values
- `pause_game` / `unpause_game` / `toggle_pause` drive `SceneTree.paused`
- Pausing and unpausing never modify `Engine.time_scale`
- Every state change pushes `paused`, `timeScale` and `gameState` to the
  info panel through `WebToolPlugins`
- Re-registering a command never duplicates it; re-entrant `_ready` does not
  register duplicate callbacks; bridge release is idempotent
- Javascript string escaping for values pushed to the browser

### `js/bridge.test.js` (node:test, 13 tests)

Executes the real inline scripts of both `WebGLTemplates` inside a minimal
DOM shim:

- The Release template exposes `godotFunctions.runCommand` and an
  `externalator` shim, so `runCommand("help")` reaches the godot callback
- The Develop shim is idempotent when its inline script runs twice
- `web-tool-plugins.js` renders the `Paused` / `Running` state and the time
  scale into its own info panel (used by the Release template) while keeping
  the legacy `window` variables used by the Develop debug console
- Visibility toggling delegates to the Develop debug console when present and
  reuses an existing info panel instead of creating a duplicate
- End-to-end simulation of `set_time_scale` → `pause_game` → `unpause_game`
  showing the panel stays `Paused` with the time scale preserved

### `js/listener-lifecycle.test.js` (node:test, 4 tests)

Executes the exact javascript block `WebToolPlugins.gd` injects:

- The keydown shortcut interception binds exactly once
- Page hide removes the listener; showing the page rebinds it
- Repeated visibility toggles never accumulate listeners
- `_exit_tree` removes every listener and global handler reference

## Acceptance criteria mapping

| Criterion | Coverage |
| --- | --- |
| Release template `runCommand("help")` works | `bridge.test.js`, `run_tests.gd` |
| Pause shows `Paused` in the info panel, time scale kept | end-to-end test in `bridge.test.js`, `_test_pause_state_machine` |
| `set_time_scale` then unpause does not reset the scale | `_test_time_scale_validation_and_preservation` |
| Repeated `_ready` produces no duplicate callbacks | `_test_reentrant_ready`, Develop shim idempotency test |
| Invalid arguments error without crashing | `_test_argument_validation`, `_test_invalid_command_formats` |
| Callbacks/listeners released on hide/exit | `listener-lifecycle.test.js` |
