# EightBallGame state-chain acceptance tests

These tests drive the **real** production sources
(`js/Ball.js`, `js/WhiteBall.js`, `js/Game.js`, `js/EightBallGame.js`) against
deterministic fakes (a fake physics world, a fake THREE renderer and a fake
clock). No WebGL, physics engine or server is required, and the page load
order mirrors `index.html`.

They verify the re-entrant shot-to-next-break state chain:

1. Multiple balls pocketed in one shot settle **exactly once**; the first
   legal ball assigns the groups.
2. Pocketing an opponent ball changes the turn exactly once.
3. A white-ball scratch changes the turn, respots the cue ball on the head
   spot and leaves assigned groups untouched.
4. A scratch on an open table does not assign groups.
5. An early 8 ball ends the match immediately and the shooter loses.
6. A legal 8 ball wins; scratching on the 8 loses; an incidental opponent
   ball in the same shot does not override a winning 8.
7. A turn timeout switches the turn exactly once via the shared cleanup.
8. No new turn can start while balls are still rolling.
9. Every timer is cleared on switch, game over and restart.
10. Constructing a new game tears down the previous game's timers.
11. Pocket events that arrive outside a live shot are ignored.
12. A dry break (nothing potted, no foul) changes the turn.
13. Repeated legal pots keep the same player at the table.
14. A mixed own/opponent pot settles once and switches once.

## Option A — headless (no browser needed)

On a machine with Windows Script Host, from the repository root:

```sh
cscript //E:jscript //Nologo tests/run-jscript.js
```

(Git Bash: `/c/Windows/System32/cscript.exe //E:jscript //Nologo tests/run-jscript.js`)

The runner exits with code `0` when every check passes and `1` otherwise.
It includes the small ES5 shims (`indexOf`, `Object.create`, …) needed by the
ES3 JScript engine and loads the production files in `index.html` order.

## Option B — local web page

Serve the repository over HTTP (the page uses `<script src>`, so opening the
file directly works in most browsers, but a local server avoids any
`file://` restrictions):

```sh
# any static file server from the repo root, e.g.
python -m http.server 8000
```

then open `http://localhost:8000/tests/acceptance.html` and click
**Run acceptance checks**. Results are rendered on the page and also printed
to the browser console. The same scenarios can be run from the console after
the page loads with:

```js
AcceptanceTests.runAll(); // returns true when all checks pass
```

## How the fakes work

* `acceptance-core.js` provides `FakeClock` (deterministic
  `setTimeout`/`setInterval` driven by explicit `tick(ms)` calls), minimal
  `THREE`/`CANNON` stubs, a DOM-free `FakeGui` and the `Harness` that wires
  them to the globals the production code expects.
* `acceptance-tests.js` contains the 14 scenarios above.
* A globally monotonic timer-id sequence and a single-harness design guarantee
  that a timer can always be cleared; the production game additionally carries
  a **generation guard**, so even a callback already queued by the event loop
  becomes a no-op once its turn/game has been torn down.
