# Chess server — API contract (V1)

Run: `node server/server.mjs` (env: `CHESS_PORT` default 3456; `CHESS_TMUX_TARGET` = tmux pane running claude, e.g. `mysession:0.0`, unset = manual mode, no injection; `CHESS_RESUME` — `1` restores the saved game at boot (a deliberate resume, what `chess-ctl restart` passes), `0` is fully ephemeral (no snapshots, no archive), unset starts fresh but still snapshots).

Serves static files from the repo-root `web/` directory at `/` (UI lives there: `index.html`, `board.js`, `style.css`).

| Method | Path | Body | Purpose |
|---|---|---|---|
| GET | `/api/state` | — | Current state (below) |
| GET | `/api/moves` | — | `{"moves":[...]}` all legal moves (verbose chess.js objects); `?square=e2` filters to one square — for UI move hints |
| GET | `/events` | — | SSE stream; emits full state JSON on every change |
| GET | `/api/wait` | — | Long poll for the agent side: the response is held until the game needs the agent, then carries `{"reason", "event", "advice", ...state}`. `reason` is `game-over` (game ended), `draw-offer` (a human offer is pending), or `your-turn` (a move is owed) — checked in that priority order at request time and on every state change — else `timeout` once `?timeout=` ms elapse (default 25000, clamped to 1000–120000). `event` is a one-line description of the last thing that happened ("Human played Bc4", "Opponent offers a draw", "Game over: checkmate — White wins", …); `null` on `timeout` or when nothing has happened yet. `advice` is the clock instruction (see *Clocks* below), sent only with `your-turn` in a timed game, `null` otherwise. Any number of concurrent waiters all resolve; a waiter whose connection closes is discarded |
| POST | `/api/move` | `{"move":"e4"}` | Human move (SAN or UCI). Triggers tmux injection of a prompt (includes SAN movetext so far + FEN) telling Claude to reply via `claude.mjs move <mv>`; if the move ends the game, a game-over notice is injected instead |
| POST | `/api/claude/move` | `{"move":"e5"}` | Claude's move (usually via `node server/claude.mjs move e5`). Optional `agent` announces or updates the opponent identity with the move (same sanitizing as `/api/new`; absent = unchanged) |
| POST | `/api/undo` | — | Take back the last full move pair (Claude's reply + the human move). `409` while awaiting Claude, with empty history, or after a resignation, an agreed draw, or a fallen flag. Undoing Claude's opening move re-sets `awaitingClaude` and re-prompts Claude |
| POST | `/api/resign` | `{"by":"human"\|"claude"}` | Resign the game (default `human`). Sets `status:"resigned"` + `gameOver:true`; a human resignation injects a you-win notice to Claude |
| POST | `/api/draw` | `{"by":"human"\|"claude", "action":"offer"\|"accept"\|"decline"}` | Draw negotiation (defaults: `by:human`, `action:offer`). Offer sets `drawOfferBy` and (human offers only) injects an accept/decline prompt to Claude; accept by the *other* side sets `drawAgreed:true` + `status:"draw"` + `gameOver:true`; decline clears the offer. Playing any move lets a pending offer lapse. `409`: offer while one pending, answering your own offer, no offer pending, game over |
| POST | `/api/nudge` | — | Re-inject the your-turn prompt to Claude — recovery when an injection was lost (pane busy/cleared). `409` unless `awaitingClaude` and the game is live and a tmux target is configured; `502` if the tmux injection itself fails |
| GET | `/api/pgn` | — | The game as PGN text (Event/Site/Date/White/Black/Result headers, result token appended) — for export/analysis. Also via `claude.mjs pgn` |
| GET | `/api/games` | — | Archive of past games on this port as concatenated PGN (empty `200` when none). Every finished game (mate, auto-draw, resignation, agreed draw) is appended once; `/api/new` over an unfinished game archives it with result `*`. Skipped when `CHESS_RESUME=0`. Also via `claude.mjs games` |
| POST | `/api/new` | `{"claudeColor":"w"\|"b", "clock":"rapid"\|{"baseMs":n,"delayMs":n}}` | New game (default Claude = black; if white, prompt injected immediately). `clock` sets the time control — a preset name (`rapid`, `classical` — see PRESETS in `clock.mjs`) or an explicit config; absent, null or unrecognised means **untimed**, so a bad value can never break a game. Archives the outgoing game first if it had moves (see `/api/games`) |
| POST | `/api/shutdown` | — | Stop server |

State shape:

```json
{
  "fen": "...", "pgn": "...", "turn": "w",
  "lastMove": {"from": "e2", "to": "e4", "san": "e4"},
  "_lastMove_note": "null before the first move",
  "claudeColor": "b", "awaitingClaude": true,
  "agent": null,
  "_agent_note": "opponent identity announced on POST /api/new, or on POST /api/claude/move alongside a legal move (there an absent field leaves it unchanged); lowercased, [a-z0-9-], max 24 chars, invalid -> null; persists in the snapshot and drives the UI's opponent name/accent",
  "status": "playing|check|checkmate|stalemate|draw|resigned|timeout",
  "_note": "status 'draw' covers auto-draws (stalemate/50-move/repetition/material) and agreed draws — drawAgreed distinguishes them; a fallen flag is always 'timeout'",
  "statusDetail": "checkmate — Black wins",
  "_statusDetail_note": "human-readable end reason (winner, 'draw by threefold repetition' / 'fifty-move rule' / 'insufficient material' / 'agreement', 'White resigned', 'Black ran out of time — White wins', ...); null while the game is in progress",
  "gameOver": false, "resignedBy": null,
  "drawOfferBy": null, "drawAgreed": false,
  "history": ["e4","e5"],
  "lastError": null,
  "lastEvent": "Human played e4",
  "_lastEvent_note": "agent-facing description of the most recent state change (what /api/wait returns as event); null until something happens — not persisted across restarts",
  "tmuxTarget": "sess:0.0",
  "clock": {
    "baseMs": 600000, "delayMs": 10000,
    "wMs": 512340, "bMs": 488120,
    "running": "w", "delayLeftMs": 3100, "flaggedBy": null
  },
  "_clock_note": "null in an untimed game (the default). wMs/bMs are remaining main time as of this response, already including the turn in flight; running is whose clock is draining (null = nobody); delayLeftMs is how much of the running side's per-move delay is still absorbing time; flaggedBy is the side whose flag fell"
}
```

## Clocks

Optional per-game time control: a whole-game budget per side (sudden death) plus a per-move **simple delay**. Set it with `clock` on `/api/new`; omit it for the untimed behaviour, which is unchanged. Implementation and rationale live in `server/clock.mjs`.

- **Charged from the opponent's move**, as on every chess site: the moment a move lands, the other side's clock starts. Delivery (a tmux keystroke landing, a long poll waking, the agent's session starting its turn) is covered by the delay, not excluded by bookkeeping.
- **Delay, not increment.** The clock waits `delayMs` before main time drains, and unused delay evaporates. The preset delay is 10s, sized from measurement — the mechanical per-move overhead (injection, CLI round trips, wait resolve) measures ~0.3s on a dev machine and the rest covers the agent's session waking up, which is seconds; a Fischer increment would let a fast mover bank that allowance into a growing surplus. Bronstein delay is mathematically identical; simple delay is used because the display makes clear which pool is draining.
- **The first move is free** on both sides, as on lichess and chess.com: nothing drains until both players have played.
- **Flag fall is enforced by the clock's own tick** — the only thing in the server that fires on its own; every other termination is derived lazily inside a request handler. So a flag falls even when both parties are idle, and a pending `/api/wait` is woken with `game-over` rather than sleeping through it. Running out of time loses, full stop; the flag scores like a resignation.
- **A sleeping machine is not charged.** Time is accumulated from a coarse tick, and an implausibly large gap between ticks (over 30s — beyond any busy event loop, shorter than any nap) is treated as machine suspension and dropped, so closing the laptop mid-move does not flag the game on wake.
- **A resumed game resumes the clock** (restoring is opt-in — `CHESS_RESUME=1`, the `chess-ctl restart` path; see *Persistence* below). The side on move goes straight back on the clock — the same for the human as for the agent, so bouncing the server is never a free think — but the downtime itself is not charged: only time settled before the stop counts. Snapshots written before clocks existed simply restore as untimed.
- **`advice`** — the agent has no sense of elapsed time and cannot aim at a stopwatch, so `/api/wait` (and the injected prompt) carry the budget as an instruction about *how to play* rather than a bare number: the server divides remaining time by the moves the game probably still has (`perMoveBudgetMs`) and maps that to one of two bands — you have time, think properly; you are low, move fast. Wording lives in `prompts.mjs`.
- **Takebacks rewind the clocks** to what they read before the taken-back moves, and put the side back on move straight on the clock. `/api/undo` returns `409` once a flag has fallen, as it does after a resignation.
- **PGN** gains a `TimeControl` header with the base budget in seconds (PGN has no notation for a delay, so the delay is not recorded), and a flag scores `1-0`/`0-1`.

Errors: `400` illegal move, `409` wrong turn / game over — body always includes `error` + full state. Request bodies over 64 KB are dropped (connection destroyed).

Claude-side CLI: `node server/claude.mjs <state|wait|move|new|resign|draw|pgn|games|shutdown> [arg]` (respects `CHESS_PORT`; `draw` takes `offer|accept|decline`; `new` takes an optional color and pace — `new [w|b] [rapid|classical|untimed]`, default black and untimed, and a misspelled pace is rejected rather than silently starting untimed). `wait [seconds]` long-polls `/api/wait` until something needs the agent, then prints `EVENT:` and `REASON:` lines, a `CLOCK:` line in a timed game, plus the usual state printout — exit 0; exit 2 when the budget (default ~100 s) runs out with nothing to report; exit 1 when the server is unreachable. Run `wait` as a **background** process where the harness supports it: it keeps running across turns and wakes the agent when it exits, which is what makes tmux-free play behave like the pushed version instead of blocking a session for minutes. State output includes an ASCII board when chess.js is installed next to the CLI (falls back to FEN-only otherwise), and a `Clock:` line in a timed game.

## Being the opponent

The contract any terminal agent follows to play the human — works with zero tmux:

Announce which agent is playing by passing `agent` to `new`: `claude.mjs new` sends `agent:"claude"` by default, and any harness overrides it with `CHESS_AGENT` (e.g. `CHESS_AGENT=codex node server/claude.mjs new`); the server lowercases it, keeps `[a-z0-9-]` (max 24 chars, else `null`), and exposes it as `state.agent`.

1. Check the board with `node server/claude.mjs state`; start a game with `new [w|b] [rapid|classical|untimed]` when asked to (as White, play the first move right away).
2. Run `node server/claude.mjs wait`. Exit 0 means act on the `REASON:` line; exit 2 means nothing happened within the budget — run `wait` again; exit 1 means the server is unreachable.
3. Act on the reason, then go back to step 2:

| Reason | Meaning | Response |
|---|---|---|
| `your-turn` | A move is owed: the human moved, took back your opening move, or you are White in a fresh game | Pick a move, then `claude.mjs move <san-or-uci>`. In a timed game the `advice` field / `CLOCK:` line says how deeply to think — follow it; your clock has been running since the opponent moved, with the first seconds absorbed by the per-move delay |
| `draw-offer` | The human's draw offer is pending | `claude.mjs draw accept` or `claude.mjs draw decline` (playing a move also declines) |
| `game-over` | Checkmate, stalemate, auto-draw, resignation, agreed draw, or a clock running out | Stop looping; `state`/`pgn` for the result |
| `timeout` | Nothing happened in one poll window (raw `/api/wait` callers only) | Poll again |

`claude.mjs wait` absorbs `timeout` itself by re-polling until its budget, so its callers only ever see the first three reasons or exit 2. `resign` and `draw offer` are valid whenever the game is live. With a tmux target configured the server also pushes these prompts into the agent's pane as they happen; `/api/wait` behaves the same either way.

Persistence: every state change is snapshotted to `chess-app/.run/game-<port>.json` (PGN + colors + flags), but restoring the snapshot is **opt-in**: only a server booted with `CHESS_RESUME=1` reads it — the deliberate resume path, which is what `chess-ctl restart` does. A default boot starts fresh *and discards any stale snapshot*, so a new session can never inherit — or be summoned into — a game an earlier session was playing; `chess-ctl stop` deletes the snapshot too, because stopping ends the game. When a `CHESS_RESUME=1` boot restores a game that was awaiting Claude's move (and a tmux target is configured), the server re-injects the your-turn prompt on startup so the resumed game doesn't stall. `CHESS_RESUME=0` runs ephemeral (no snapshots, no archive — the test suite uses this); `POST /api/new` overwrites the snapshot. Completed games additionally accumulate in `chess-app/.run/games-<port>.pgn` (served by `GET /api/games`); the snapshot's `archived` flag keeps a resumed finished game from appending twice, and a takeback that revives a finished game re-arms archiving so the eventual new finish is recorded as its own entry.

The server binds to `127.0.0.1` only. Regression tests: `npm test` (spawns a real server on an OS-assigned free port — `CHESS_TEST_PORT` pins one — and exercises the full contract, including the restart re-prompt via a scratch tmux session).
