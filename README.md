# Chess with Claude

Play chess against Claude Code from the terminal. A local Node server
validates every move with chess.js, serves the board, and holds the game state
while Claude plays as your opponent. It's meant as a fun way to take a break
inside your coding session, then pick up after with the same agent. Don't get
hustled!!!

<p align="center">
  <img src="docs/screenshot.png" width="820" alt="Browser chess board mid-game (Italian Game) with the live move list and controls beside it.">
</p>
<p align="center"><em>You play in the browser; Claude answers from its terminal.</em></p>

<p align="center">
  <img src="docs/gameplay.gif" width="700" alt="A scripted Scholar's Mate playing out on the board while Claude's terminal commentary runs alongside, ending in checkmate, then looping.">
</p>

## Quick start

```bash
npx claude-chess
```

Starts the server and opens the board at <http://localhost:3456>.
`npx claude-chess stop` stops it; `status` and `doctor` report what is running
and check your setup; add `--no-open` to skip opening the browser.

To hack on it, clone instead:

```bash
git clone https://github.com/santiagoogaitnas/claude-chess.git
cd claude-chess
npm run setup        # check Node, tmux, deps; install what's missing
npm start            # start the server and open the board
```

Node 18+ is the only requirement. The one dependency, chess.js, installs
automatically on first run.

## Playing

Inside a Claude Code session, say `/chess`. Claude starts the server, opens
the board, and plays you: you move in the browser, it answers in the terminal
and tells you what it played. Say "stop" when you are done.

`/chess` loads automatically when you launch Claude inside this repo; run
`chess-app/bin/install-skill` once to use it from any session.

## Clocks

Games are untimed by default. Pick **Rapid** (10 minutes each) or **Classical**
(30 minutes each) in the side panel and you get a real chess clock: both clocks
on the board, and either side loses on time. Pick before the first move and it
applies right away; after that the game keeps its clock and your choice waits
for the next game.

With a clock, the agent is told how deeply to think for the pace you picked,
and each move starts with a short free delay that covers the plumbing
(delivering your move, waking the agent) so neither side pays for it.
`chess-app/server/clock.mjs` explains the rest.

Any terminal agent can play without the skill. Start a server
(`npx claude-chess`), then loop the CLI:

```bash
node chess-app/server/claude.mjs wait   # block until your turn / a draw offer / game over
node chess-app/server/claude.mjs move Nf6
```

That loop is the whole contract, written up under "Being the opponent" in
[the API doc](chess-app/server/API.md); it works with or without tmux, and
with Claude, Codex, or Gemini driving it.

## How it works

Three parts: the browser board is your side, the Node server runs the game
(validates with chess.js, owns the game state, snapshots it to disk), and the
agent is your opponent. Your move reaches the agent one of two ways: with tmux
the server types it straight into the agent's pane; without it the agent
long-polls `GET /api/wait`. Same server, same game; only the delivery differs.
Starting a server is always a fresh game — a saved game comes back only when
you ask for it (`npm run restart`).

<p align="center">
  <img src="docs/flow.svg" width="820" alt="Data-flow diagram: a browser move POSTs to the Node server, which validates it with chess.js and hands it to the agent by tmux push or /api/wait pull; the agent replies with claude.mjs move and the server updates the browser over SSE.">
</p>
<p align="center"><em>Your move out in terracotta — pushed via tmux, or pulled from <code>/api/wait</code> (dashed) — and the reply back in blue.</em></p>

## Development

`npm test` runs the server regression suite plus the end-to-end suites; each
spawns a real server on a throwaway port, so run it in isolation.
`ARCHITECTURE.md` covers the design and `chess-app/server/API.md` is the wire
contract. Read `CONTRIBUTING.md` before opening a pull request.

## License

Released under the [MIT License](LICENSE).
Piece graphics: the cburnett chess set from [lichess](https://github.com/lichess-org/lila/tree/master/public/piece/cburnett), [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).
