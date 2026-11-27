# CLAUDE.md

Guidance for Claude Code when working in this repo. If a user opens this repo
and asks you to "set up chess", "get this working", "check I have everything",
or "let's play" — this file tells you exactly what to do without guessing.

## What this project is

A browser chess app where the human plays a live Claude Code session. A local
Node server (`chess-app/server/server.mjs`) is the referee — it validates every
move with chess.js, serves the board UI from `web/`, and gets the human's move
to Claude one of two ways: pushing it into Claude's terminal via `tmux
send-keys`, or letting Claude pull it by long-polling `GET /api/wait` (no tmux
needed). Claude replies by running a small CLI (`chess-app/server/claude.mjs`)
that posts its move back. See `README.md` for the player-facing guide and
`ARCHITECTURE.md` for the design.

## Requirements

- **Node.js 18+** (built-in test runner + `fetch`). The server's only
  dependency, chess.js, auto-installs on first launch — no manual `npm install`.
- **tmux** *(optional)* — lets the server push the human's moves straight into
  Claude's pane so the chat stays free between moves. Without it, Claude pulls
  each move by long-polling `GET /api/wait` (`claude.mjs wait`); everything else
  works the same.
- **Claude Code** — the opponent.

## If the user asks you to set things up or check their machine

Run the setup checker, which reports a plain-English pass/warn/fail list and,
with `--fix`, installs what's missing:

```bash
chess-app/bin/chess-doctor          # check only — what's ready, what's missing
chess-app/bin/chess-doctor --fix    # also install server deps + the /chess skill
```

There is also a `/chess-setup` skill that does the same from inside a session.
Prefer `chess-doctor` when you just need to verify the environment quickly.

## If the user wants to play

- The `/chess` skill drives a full game (start the server, open the board,
  trade moves, shut down). Trigger it for "let's play chess", "/chess", etc.
- If `chess-ctl start` warns that a game is already in progress, another
  session may be playing it — never start a new game over it or answer its
  turn prompts without asking the user first (the skill's §1 covers this).
- **Colour and pace are the board's controls, not yours to ask about.** The
  side panel's New buttons and Clock dropdown set both, the server acts on
  whatever the user picks and tells you when it needs you — so point them at
  the board rather than asking in chat, which only creates a second answer
  channel the panel can't see. Start a game yourself
  (`claude.mjs new [w|b] [rapid|classical|untimed]`) only if they ask you to.
- Games are untimed unless a time control is picked. With a clock set, every
  your-turn prompt carries an instruction saying how deeply to think — follow
  it; either side loses on time.
- Without tmux, run `claude.mjs wait` as a **background** process, never in the
  foreground. Backgrounded, it wakes you when the user moves and leaves the chat
  free; in the foreground it blocks the session and reads as a hang. Launch it
  **before** you ask the user anything: until it is running you cannot be woken,
  so a pending question is how a manual-mode game stalls.
- To make `/chess` work from any repo (not just this one), install it
  user-level once: `chess-app/bin/install-skill` (undo with `--uninstall`).

## Running the server directly

```bash
chess-app/bin/chess-ctl start        # start in a detached tmux session, open the browser — always a FRESH game
chess-app/bin/chess-ctl status       # pid, URL, current position
chess-app/bin/chess-ctl restart      # bounce the server; the game resumes from disk (the only resume path)
chess-app/bin/chess-ctl stop         # shut down + delete the saved game — stopping ends it
chess-app/bin/chess-ctl log [n]      # tail the server log (-f follows)
```

A saved game is restored only on purpose: `restart` (or a server booted with
`CHESS_RESUME=1`) resumes it; a plain `start` begins fresh and discards any
stale snapshot, so a new session never inherits an old session's game.

Outside a clone, `npx claude-chess` (`start` / `stop` / `status` / `doctor`,
`--no-open` to skip the browser) runs the same lifecycle and shares the same
`.run/` files.

The server binds `127.0.0.1:3456` only (not exposed to the network). The
Claude-side CLI is `node chess-app/server/claude.mjs <state|wait|move|new|resign|draw|pgn|games|shutdown>`.
Optional game clocks live in `chess-app/server/clock.mjs` (per-side budget,
non-banking per-move delay, flag tick); it is the only part of the server that
fires on its own, so read its header before touching timing behaviour.

## Before committing changes

Run the full suite and keep it green:

```bash
npm test        # server regression suite + api/cli/clock/ctl/pull-loop/tmux/web e2e suites
```

Run it in isolation — starting several servers or overlapping test runs at once
can cause port/timing flakiness that is not a real failure. All move legality
and turn order are enforced server-side; never trust the UI. Request bodies over
64 KB are refused. The full endpoint contract lives in `chess-app/server/API.md`.
