# Chess-with-Claude — Architecture (V1)

Play chess in a browser UI against Claude, where Claude is a live Claude Code
session. The human's move reaches Claude over one of two interchangeable
transports: with tmux the server injects it into Claude's terminal; without
tmux Claude pulls it by long-polling `GET /api/wait`. Either way Claude replies
by running a small CLI that posts its move back to the server. tmux is optional
— preferred when available, because the chat stays free between moves.

## Flow

```
 You (browser UI)                 chess server (Node)              Claude session
 ───────────────                  ───────────────────              ──────────────
 click move  ──POST /api/move──▶  validate (chess.js)
                                  update state, broadcast SSE
                                  tmux send-keys ────────────────▶ "[chess] Opponent played e4.
                                                                    FEN … Reply by running:
                                                                    node server/claude.mjs move <m>"
                                                                   Claude thinks, runs CLI
 board updates ◀──SSE──────────  validate ◀─POST /api/claude/move─ claude.mjs move e7e5
```

When Claude is not inside tmux (`CHESS_TMUX_TARGET` unset), injection is a no-op
("manual mode") and Claude drives its side by pulling: `claude.mjs wait`
long-polls `GET /api/wait` until a move is owed (or a draw offer / game-over
lands), then Claude replies with `claude.mjs move`. Same game loop, no tmux.

## Components & file layout

```
.
├── ARCHITECTURE.md              this file
├── README.md                    user-facing setup/usage (the only README)
├── LICENSE                      MIT
├── package.json                 root scripts: npm start / stop / restart / status / test
├── .gitignore                   excludes node_modules/, chess-app/.run/, OS junk
├── docs/                        README media (screenshot.png, gameplay.gif, flow.svg)
├── web/                         board UI (vanilla JS, no build step) served at /
│   ├── index.html
│   ├── board.js
│   ├── style.css
│   └── vendor/chess.js          vendored chess.js ESM — client-side legal-move hints
│                                (server stays authoritative; UI degrades gracefully
│                                if the import fails)
├── chess-app/
│   ├── bin/
│   │   ├── cli.mjs              npx entry point (`npx claude-chess`): start / stop / status / doctor
│   │   ├── chess-ctl            lifecycle script: start / stop / restart / status / log
│   │   ├── chess-doctor         setup check + optional --fix (no Claude session needed)
│   │   └── install-skill        publish the /chess skill to ~/.claude/skills
│   ├── .run/                    runtime files (server.pid, server.log, pane, port,
│   │                            game-<port>.json snapshots) — gitignore
│   ├── test/                    e2e suites (node --test): api.test.mjs,
│   │                            cli.test.mjs, clock.test.mjs, ctl.test.mjs,
│   │                            pull-loop.test.mjs, tmux.test.mjs, web.test.mjs
│   └── server/
│       ├── package.json         deps: chess.js only
│       ├── API.md               wire-level API contract
│       ├── server.mjs           HTTP server: JSON API, SSE, static UI, tmux injection, /api/wait long poll
│       ├── clock.mjs            optional game clock: per-side budget, non-banking
│       │                        per-move delay, flag tick, move-budget heuristic
│       ├── prompts.mjs          agent-facing prompt/notice text (imported by server.mjs)
│       ├── claude.mjs           CLI for Claude: state / wait / move / new / resign / draw / pgn / games / shutdown
│       │                        (state & move print an ASCII board; FEN-only degrade)
│       └── test.mjs             regression suite (`npm test` — spawns a real server)
└── .claude/skills/
    ├── chess/SKILL.md           /chess skill: launch server, play loop, shutdown
    └── chess-setup/SKILL.md     /chess-setup skill: check prerequisites + ready the machine
```

## Server API (default port 3456, override with CHESS_PORT)

The server binds to `127.0.0.1` only — local play, nothing exposed on the LAN.

| Endpoint             | Method | Body / notes |
|----------------------|--------|--------------|
| `/api/state`         | GET    | `{fen, pgn, turn, claudeColor, awaitingClaude, status, statusDetail, gameOver, resignedBy, drawOfferBy, drawAgreed, history, lastMove, lastError, lastEvent, tmuxTarget, clock}` — `statusDetail` is the human-readable end reason (winner at mate, `"draw by threefold repetition"` / fifty-move / insufficient material / agreement, who resigned, who ran out of time); `null` while the game is in progress. `clock` is `null` in an untimed game, else the live per-side times (see *Clocks* below). `lastEvent` is the agent-facing description of the most recent change (what `/api/wait` returns as `event`); `null` until something happens, not persisted |
| `/api/moves`         | GET    | `{moves: [...]}` legal moves (verbose chess.js objects); `?square=e2` filters — UI move hints |
| `/api/wait`          | GET    | long poll for the agent side — holds the response until the game needs Claude (`reason` `game-over` / `draw-offer` / `your-turn`, checked in that priority order at request time and on every state change) or `?timeout=` ms elapse (`timeout`; default 25000, clamped 1000–120000); returns `{reason, event, advice, ...state}` where `event` is a one-line description of the last change (`null` on timeout / before anything happens) and `advice` is the clock instruction (`your-turn` in a timed game only). Concurrent waiters all resolve; a closed connection drops its waiter |
| `/api/new`           | POST   | `{claudeColor?: "w"\|"b", clock?}` — resets game (default Claude=Black, untimed); `clock` takes a preset name (`rapid`/`classical`) or `{baseMs, delayMs}`, anything unrecognised means untimed; prompts Claude to open if White |
| `/api/move`          | POST   | `{move: "<san or uci>"}` — human move; 400 illegal, 409 wrong turn/game over; triggers injection |
| `/api/claude/move`   | POST   | `{move}` — Claude's reply; same validation, only on Claude's turn |
| `/api/undo`          | POST   | takes back the last full move pair; 409 while awaiting Claude, after a resignation, agreed draw, or fallen flag, or with empty history; clears any pending draw offer; re-prompts Claude if his opening move was undone |
| `/api/resign`        | POST   | `{by?: "human"\|"claude"}` (default human) — ends the game (`status: "resigned"`); a human resignation injects a you-win notice to Claude; 409 if already over |
| `/api/draw`          | POST   | `{by?: "human"\|"claude", action?: "offer"\|"accept"\|"decline"}` (defaults human/offer) — offer sets `drawOfferBy` (human offers are injected to Claude); accept by the other side sets `drawAgreed` + `status: "draw"`; decline clears it; any move lets a pending offer lapse; 409 on double-offer, answering your own offer, no offer pending, or game over |
| `/api/pgn`           | GET    | game as PGN text (Event/Site/Date/White/Black/Result headers + result token) — export/analysis |
| `/api/games`         | GET    | archive of past games on this port as concatenated PGN (empty `200` when none); each finished game is appended once, `/api/new` over an unfinished game archives it with result `*`; skipped when `CHESS_RESUME=0` |
| `/api/nudge`         | POST   | re-inject the your-turn prompt (recover a lost injection — pane busy/cleared); 409 unless `awaitingClaude` in a live game with a tmux target, 502 if the injection fails |
| `/api/shutdown`      | POST   | graceful exit |
| `/events`            | GET    | SSE stream of state snapshots |
| `/`                  | GET    | static UI from repo-root `web/` |

Turn enforcement and move legality are validated server-side with chess.js;
the UI is never trusted. Human moves are rejected on Claude's turn and vice
versa. Error bodies always include `error` plus the full state. Request bodies
over 64 KB are refused (connection destroyed). The wire-level
source of truth is `chess-app/server/API.md`; regression coverage lives in
`chess-app/server/test.mjs` (`npm test`).

## Persistence

After every state change the server snapshots the game (PGN, `claudeColor`,
`awaitingClaude`, `resignedBy`, `drawOfferBy`, `drawAgreed`, and the clock when
one is set) to `chess-app/.run/game-<port>.json`. Restoring that snapshot is
**opt-in** (`CHESS_RESUME=1`): a default boot starts fresh and discards any
stale snapshot, so a server started by a new session can never inherit — or
summon that session into — a game an earlier session was playing. The honest
limit: closing the browser does not end the game at that instant (a reload or
a sleeping laptop looks exactly the same), it makes the game unreachable
afterwards — no later start resumes it by accident; the board's End-session
button is the explicit clean stop. The deliberate resume path is `chess-ctl
restart`, which keeps the snapshot across the bounce and boots the new server
with `CHESS_RESUME=1` — for recovering the *same session's* game from a crash.
On resume the side on move goes straight back on the clock, but the downtime
itself is never charged; snapshots written before clocks existed restore as
untimed. If the restored game was awaiting Claude's move and a tmux target is
configured, startup re-injects the your-turn prompt (the original injection
died with the old process) so the game doesn't stall. `chess-ctl stop` deletes
the snapshot along with the pid/pane/port files — stopping ends the game. Set
`CHESS_RESUME=0` for an ephemeral game (no snapshots at all). `POST /api/new`
overwrites the snapshot with the fresh game.

Completed games also accumulate in `chess-app/.run/games-<port>.pgn` (served by
`GET /api/games`). Each finish is appended once — a snapshot `archived` flag
stops a restart from re-recording the same game, and a takeback that revives a
finished game re-arms archiving so the eventual new finish is logged as its own
entry. Archiving is skipped entirely under `CHESS_RESUME=0`.

## Transports (how a human move reaches Claude)

The game logic is transport-agnostic; only delivery of the human's move differs.
tmux push is preferred when available; agent pull works everywhere.

**tmux push** (optional, preferred — the chat stays free between moves):

- The skill launches the server with `CHESS_TMUX_TARGET=$TMUX_PANE` (Claude's
  own pane) when running inside tmux.
- On each human move the server runs `tmux send-keys -t "$CHESS_TMUX_TARGET"
  -l '<one-line prompt>'` followed by `Enter` (after a short delay, so the
  Claude Code composer registers the text before submit).
- The injected prompt is self-contained: it states the move, the SAN movetext
  so far, the FEN, whose turn it is, and the exact reply command, so Claude
  needs no other context. The movetext is stripped to a single line (PGN
  headers/newlines would submit the prompt mid-injection).
- When the human's move ends the game, a game-over notice (including the
  `statusDetail` end reason) is injected instead of a move request; a human
  resignation injects a you-win notice; a human draw offer injects an
  accept/decline prompt (`claude.mjs draw accept|decline`), and human
  accept/decline of Claude's offer is announced too; undoing Claude's opening
  move re-injects the open prompt.
- Injection failures are surfaced in state as `lastError` rather than lost.

**Agent pull** (no tmux): the agent long-polls `GET /api/wait`, which holds the
response until a move is owed, a draw offer is pending, or the game ends, then
returns the reason plus full state. `claude.mjs wait` wraps this in a bounded
loop — act on the reason, then wait again — and the skill's no-tmux path uses
it. No repeated short-interval polling.

The waiter is meant to run as a **background** process where the harness
supports one: a backgrounded process keeps running across turns and wakes the
agent when it exits, which makes pulling feel like being pushed to — the agent
launches it, ends its turn so the chat stays free, and is woken when the user
moves. Run in the foreground it blocks the session for minutes, reads as a hang,
and gets interrupted, which kills the game loop. Same game either way; only the
delivery differs.

Every prompt and notice string lives in `chess-app/server/prompts.mjs`, imported
by `server.mjs`, so how the app talks to an agent is defined in one place.

## Lifecycle (the /chess skill)

1. `chess-app/bin/chess-ctl start` — installs server deps if missing (npm),
   captures `$TMUX_PANE` (or `--pane <target>`; neither → manual mode), reaps
   any live previous instance on a different port (deleting that game's
   snapshot — reaping ends it), hosts the server in a
   detached tmux session `chess-server-<port>` so it outlives the shell that
   launched it (no tmux → a detached node process tracked by the pidfile, as
   `bin/cli.mjs` does), writes pid/log/pane/port under `chess-app/.run/`,
   waits for `/api/state`, and opens `http://localhost:<port>`. Starting is
   always a fresh game; when it finds a server already running with a game in
   progress it says so loudly (another session may be playing it) instead of
   a bare "already running" — the /chess skill branches on that warning and
   asks the user rather than joining or starting over a live game. Later
   `stop`/`status`/`log`/`restart` resolve the port from `.run/port` (a
   `CHESS_PORT` env override still wins); `restart` also preserves the
   persisted pane target and is the deliberate resume path (it keeps the game
   snapshot and boots the new server with `CHESS_RESUME=1`). Ownership is
   enforced both ways: `start` refuses a
   port a foreign server answers on, and `stop`/`restart` refuse to shut down
   a server chess-ctl didn't launch (pid is verified to be our `server.mjs`,
   so a stale/recycled pid file can't kill an innocent process). `start`
   rotates `server.log` to `server.log.1` once it exceeds 512 KB;
   `log -f` follows the log live.
2. Claude tells the user the board is up; each human move arrives as an
   injected `[chess]` prompt (tmux), or Claude pulls it with `claude.mjs wait`
   in manual mode.
3. On "let's stop" / checkmate: `chess-ctl stop` (graceful `/api/shutdown`,
   then kill + tmux session cleanup; also deletes the game snapshot —
   stopping ends the game for real).

`npx claude-chess` (`chess-app/bin/cli.mjs`) is a packaged front end to the same
lifecycle (`start` default / `stop` / `status` / `doctor`, `--no-open` to skip
the browser): it starts `server.mjs` using the same `.run/` pid/log/port files,
and inside tmux hands off to `chess-ctl` for the full push experience.

## Clocks (optional per game)

A game can carry a real chess clock: a whole-game budget per side plus a
per-move delay, with flag fall losing the game. Off by default — no `clock` on
`POST /api/new` means untimed, exactly as before. `chess-app/server/clock.mjs`
owns the model and documents the reasoning; `server/API.md` has the contract.

The design turns on three decisions:

- **Charged from the opponent's move**, as on every chess site, with a
  **delay, not an increment**, absorbing the per-move plumbing: the clock
  waits out the delay before main time drains, and unused delay evaporates
  instead of banking (an increment would pay a fast mover a bonus on top).
  The delay is sized from measured overhead — delivery, session wake, CLI
  round trips — so the plumbing never eats main time. The first move is free
  on both sides, as on lichess and chess.com.
- **Time accumulates from a tick, not a start timestamp.** An implausibly
  large gap between ticks means the machine was suspended, not that anyone
  thought for an hour, so it is dropped — a laptop that sleeps mid-move wakes
  with the clock where it left off instead of flagged.
- **The clock is the only thing that fires on its own.** Every other
  termination is derived lazily when someone asks the server a question. A
  flag can fall while both parties are idle, so the clock's tick ends the game
  itself — broadcasting, waking any pending long poll with `game-over`,
  archiving and persisting. A resume (`chess-ctl restart`) puts the side on
  move straight back on the clock (never a free think), but the downtime
  itself is not charged.

The agent side gets the clock as an *instruction*, not a reading. An agent has
no sense of elapsed time and cannot aim at a target, so the server does the
budgeting (`perMoveBudgetMs`: remaining over an estimated move horizon, the
standard engine heuristic) and `prompts.mjs` renders it as one of two ways to
play — you have time, think properly; you are low, move fast. That text
reaches the agent through both transports: inside the injected prompt under
tmux, and as the `advice` field of `/api/wait` when pulling. The browser is told
real times only at turn boundaries and at the flag, and ticks locally in
between — a per-second push would rebuild the board, disrupt the read-only
history review and cancel a drag in progress.

## History review (browser)

Stepping back through earlier moves (clicking a move, ← →, Home) turns the
board into a read-only view of a past position. It is a state with a lifetime
rather than an overlay on the live view: SSE pushes and poll refreshes keep
replacing the underlying game data but leave `viewPly` (the reviewed ply) and
the selected square untouched, so a server frame mid-review cannot yank the
user back to the present. The view leaves review only when the user asks (End,
a click on the board, a new game, or Take back) or when the reviewed position
stops existing — a history that shrank below the cursor converges to the
newest legal ply, and a lost local replay (vendored chess.js can't parse the
history) falls back to live rather than freezing. While reviewing, the move
path is short-circuited before any `/api/move` call: clicks and drags are
inert (a board click just returns to live), and an open promotion dialog is
dismissed. The status bar and a highlighted move list both report the current
"move X of Y".

## Future (not V1)

- Multiple concurrent games / game IDs
- PGN import, `[%clk]` move-time comments
- Engine hints, analysis panel
- Deploy mode (remote server + auth) — keep game state isolated in the server
  to make this easy.
