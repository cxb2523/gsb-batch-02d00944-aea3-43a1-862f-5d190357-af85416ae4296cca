/* Board UI for claude-chess.
 * All legality lives on the server (chess.js); this file only renders state,
 * collects clicks, and POSTs UCI moves. State arrives via SSE with a polling
 * fallback. */

const API = {
  state: '/api/state',
  move: '/api/move',
  newGame: '/api/new',
  undo: '/api/undo',
  resign: '/api/resign',
  draw: '/api/draw',
  nudge: '/api/nudge',
  events: '/events',
  shutdown: '/api/shutdown',
};

// Pieces are the vendored cburnett SVGs, rendered as <img> sized to the
// square. Keys look like "wp"/"bk"; files like "wP.svg"/"bK.svg".
const PIECE_DIR = 'pieces/cburnett/';

function pieceSrc(piece) {
  return PIECE_DIR + piece[0] + piece[1].toUpperCase() + '.svg';
}

function pieceImg(piece, className) {
  const img = document.createElement('img');
  img.className = className;
  img.src = pieceSrc(piece);
  img.alt = '';
  img.draggable = false;
  return img;
}

// One --accent variable drives the subtle agent theming (last-move wash,
// selection and drop highlights, focus outlines, current-move chip, draw
// Accept button). Unknown or absent opponents stay on the neutral accent.
const ACCENT_BY_AGENT = { claude: '#d97757', codex: '#10a37f', gemini: '#4285f4' };
const NEUTRAL_ACCENT = '#8a8a8a';

// Spoken piece names for screen-reader square labels (piece key like "wp").
const PIECE_NAMES = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
function squareLabel(sq, piece) {
  if (!piece) return `${sq}, empty`;
  return `${sq}, ${piece[0] === 'w' ? 'white' : 'black'} ${PIECE_NAMES[piece[1]]}`;
}

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

let state = null;          // last server snapshot
let selected = null;       // selected square name, e.g. "e2"
let pollTimer = null;
let engine = null;         // client-side chess.js mirror of state.fen (hints only)
let ChessCtor = null;
let replay = null;         // {fens, moves} from replaying state.history (review + highlights)
let viewPly = null;        // null = live; otherwise the ply (0..history.length) being reviewed
// Review is a lifecycle, not a stateless toggle: viewPly survives server
// pushes (see applyState/reconcileReview) until the user returns to live or
// the reviewed position stops existing. While set, the board is read-only.
let drag = null;           // active pointer drag: {from, piece, pieces, startX, startY, moved, ghost, size}
let suppressClick = false; // eat the click that trails a completed drag

// The server stays the sole authority on legality; the local engine only
// powers move hints and check highlighting, so the UI degrades gracefully
// if the vendored module fails to load.
import('./vendor/chess.js')
  .then((m) => { ChessCtor = m.Chess; syncEngine(); render(); })
  .catch(() => {});

function syncEngine() {
  engine = null;
  replay = null;
  if (!ChessCtor || !state) return;
  try { engine = new ChessCtor(state.fen); } catch { /* bad FEN — no hints */ }
  // Replay the SAN history so past positions can be reviewed and the last
  // move's from/to squares highlighted. Any mismatch degrades to no replay.
  try {
    const e = new ChessCtor();
    const fens = [e.fen()];
    const moves = [];
    for (const san of state.history || []) {
      moves.push(e.move(san));
      fens.push(e.fen());
    }
    replay = { fens, moves };
  } catch { replay = null; }
}

// ------------------------------------------------------------ history review

// Reviewing is a small state machine with its own lifetime. `viewPly` stays
// put across every server push (SSE or poll) so incoming state only refreshes
// the underlying game data; the view leaves review only when the user asks
// (End, a board click, a new game, takeback) or when the reviewed position
// stops existing (history shrank, game over) — see reconcileReview().

function livePly() {
  return ((state && state.history) || []).length;
}

function shownPly() {
  return replay && viewPly !== null ? Math.min(viewPly, livePly()) : livePly();
}

function reviewing() {
  return !!replay && viewPly !== null && viewPly < livePly();
}

function displayedFen() {
  return reviewing() ? replay.fens[shownPly()] : state.fen;
}

function gotoPly(ply) {
  if (!replay) return;
  if (drag) cancelDrag(); // the board may change under the pointer — abandon it
  cancelPromotion();      // an open promotion dialog belongs to the live board
  const max = livePly();
  const clamped = Math.max(0, Math.min(ply, max));
  viewPly = clamped === max ? null : clamped;
  // A selection may outlive the jump into review (pushed state must not clear
  // it), but returning to live starts a fresh, playable view.
  if (!reviewing()) selected = null;
  render();
}

/** Leave review for the live position — used by takeback/new-game handlers. */
function exitReview() {
  if (drag) cancelDrag();
  cancelPromotion();
  viewPly = null;
  selected = null;
}

/**
 * Re-clamp the review cursor to the new snapshot. Returns true while the view
 * is still a review. A push does NOT move the cursor; only a history that no
 * longer contains the reviewed ply (undo, new game), a game that just ended,
 * or a lost local replay engine snaps back to live.
 */
function reconcileReview(becameOver = false) {
  if (viewPly === null) return false;
  // Local chess.js failed to replay the (new) history: there is no past
  // position to show, so drop out instead of freezing a read-only board.
  if (!replay || becameOver) {
    viewPly = null;
    return false;
  }
  const max = livePly();
  // The reviewed ply may no longer exist (history shrank). Converge to the
  // newest legal position, which also exits review when that is the live one.
  viewPly = Math.min(viewPly, max);
  if (viewPly >= max) {
    viewPly = null;
    return false;
  }
  return true;
}

const boardEl = document.getElementById('board');
const statusEl = document.getElementById('status-bar');
const errorEl = document.getElementById('error-bar');
const historyEl = document.getElementById('history');
const historyHintEl = document.getElementById('history-hint');
const takebackBtn = document.getElementById('takeback');
const resignBtn = document.getElementById('resign');
const offerDrawBtn = document.getElementById('offer-draw');
const drawBannerEl = document.getElementById('draw-banner');
const nudgeBannerEl = document.getElementById('nudge-banner');
const nudgeBtn = document.getElementById('nudge');
const clockTopEl = document.getElementById('clock-top');
const clockBottomEl = document.getElementById('clock-bottom');
const timeControlEl = document.getElementById('time-control');

// ---------------------------------------------------------------- state I/O

async function fetchState() {
  const res = await fetch(API.state);
  if (!res.ok) throw new Error(`state fetch failed (${res.status})`);
  applyState(await res.json());
}

let esRetryMs = 1000; // reconnect backoff, doubles up to 15s, resets on open

function startPolling() {
  if (!pollTimer) pollTimer = setInterval(() => fetchState().catch(showDisconnected), 2000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function connectEvents() {
  const es = new EventSource(API.events);
  es.onmessage = (ev) => {
    try {
      applyState(JSON.parse(ev.data));
    } catch { /* ignore malformed frames */ }
  };
  es.onerror = () => {
    // SSE down (server restarting) — poll while it's out. The browser retries
    // the stream itself unless it gave up (CLOSED); then we recreate it with
    // backoff so a restarted server picks the live stream back up.
    startPolling();
    if (es.readyState === EventSource.CLOSED) {
      setTimeout(connectEvents, esRetryMs);
      esRetryMs = Math.min(esRetryMs * 2, 15000);
    }
  };
  es.onopen = () => {
    esRetryMs = 1000;
    stopPolling();
    // The stream's initial event carries state, but refresh in case this is a
    // reconnect to a server that changed while we were polling.
    fetchState().catch(() => {});
  };
}

function applyState(next) {
  const sound = soundFor(state, next);
  trackAwaiting(state, next);
  trackClock(state, next);
  syncTimeControl(state, next);
  const ended = !!state && !gameOver(state) && gameOver(next);
  state = next;
  if (drag) cancelDrag(); // board changed under the pointer — abandon the drag
  syncEngine();
  // A push refreshes the game data only. If the user is reviewing, keep the
  // cursor and selection exactly where they are — unless the reviewed position
  // no longer exists (history shrank, local replay failed) or the game just
  // ended, in which case reconcileReview() converges back to the live view.
  const stillReviewing = reconcileReview(ended);
  if (!stillReviewing) selected = null;
  render();
  if (sound) playSound(sound);
}

// ------------------------------------------------------------- nudge (stall)

// The tmux injection can be lost (pane busy, prompt cleared). When it is,
// awaitingClaude stays true with no state change; after a grace period we
// surface a quiet line that asks the server to re-inject the your-turn
// prompt. Only shown in tmux mode — in manual/pull mode there is nothing to
// re-inject and the server answers nudges with 409.
const NUDGE_AFTER_MS = 30000;
let awaitingSince = null; // when the current wait for Claude started

function trackAwaiting(prev, next) {
  if (!next.awaitingClaude) {
    awaitingSince = null;
    return;
  }
  const histLen = (next.history || []).length;
  const prevLen = prev ? (prev.history || []).length : -1;
  if (!prev || !prev.awaitingClaude || histLen !== prevLen) awaitingSince = Date.now();
}

function nudgeDue() {
  return !!(state && state.tmuxTarget && state.awaitingClaude && !gameOver() &&
    awaitingSince !== null && Date.now() - awaitingSince >= NUDGE_AFTER_MS);
}

// State only changes on server events, so the stall clock needs its own tick.
setInterval(() => {
  if (state && nudgeBannerEl.hidden === nudgeDue()) renderControls();
}, 5000);

nudgeBtn.addEventListener('click', () => {
  awaitingSince = Date.now(); // restart the clock; re-show only if still stuck
  renderControls();
  postAction(API.nudge, null, 'Could not nudge Claude.');
});

function showDisconnected() {
  statusEl.textContent = 'Connection lost — retrying…';
  statusEl.className = 'status-bar over';
}

// ------------------------------------------------------------------- sounds

// Everything is synthesized with WebAudio, so there are no assets to load and
// the whole feature degrades to silence where audio is unavailable.
let muted = false;
try { muted = localStorage.getItem('chess-muted') === '1'; } catch { /* no storage */ }
let audioCtx = null;

function getAudio() {
  if (muted) return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!audioCtx) {
    try { audioCtx = new AC(); } catch { return null; }
  }
  // Autoplay policy leaves the context suspended until a user gesture; ask
  // every time so the first post-gesture sound unsticks it.
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx.state === 'running' ? audioCtx : null;
}

function tone(ctx, freq, start, dur, type = 'triangle', gain = 0.12) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  const t0 = ctx.currentTime + start;
  g.gain.setValueAtTime(gain, t0);
  g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
  osc.connect(g);
  g.connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur);
}

const SOUNDS = {
  move: (c) => tone(c, 260, 0, 0.08),
  capture: (c) => { tone(c, 200, 0, 0.06, 'square', 0.08); tone(c, 150, 0.05, 0.09, 'square', 0.08); },
  check: (c) => { tone(c, 660, 0, 0.09); tone(c, 880, 0.1, 0.14); },
  end: (c) => { tone(c, 523, 0, 0.15); tone(c, 659, 0.12, 0.15); tone(c, 784, 0.24, 0.3); },
  notify: (c) => { tone(c, 587, 0, 0.12); tone(c, 494, 0.13, 0.18); },
  // Played once when your own clock first crosses into the danger zone.
  lowtime: (c) => { tone(c, 440, 0, 0.07, 'square', 0.09); tone(c, 440, 0.12, 0.07, 'square', 0.09); },
};

function playSound(name) {
  const ctx = getAudio();
  if (!ctx) return;
  try { SOUNDS[name](ctx); } catch { /* audio backend hiccup — stay silent */ }
}

function soundFor(prev, next) {
  // Diff consecutive snapshots to pick a cue; the first snapshot (page load /
  // reconnect) and shrinking histories (undo, new game) stay silent.
  if (!prev || !next) return null;
  if (!gameOver(prev) && gameOver(next)) return 'end';
  const hist = next.history || [];
  if (hist.length > (prev.history || []).length) {
    const san = hist[hist.length - 1] || '';
    if (san.includes('+')) return 'check';
    if (san.includes('x')) return 'capture';
    return 'move';
  }
  if (next.drawOfferBy === next.claudeColor && prev.drawOfferBy !== next.claudeColor) return 'notify';
  return null;
}

// ---------------------------------------------------------------- rendering

function parseFen(fen) {
  // Returns map of square name -> piece key like "wp"/"bk".
  const board = {};
  const placement = fen.split(' ')[0];
  const ranks = placement.split('/');
  for (let r = 0; r < 8; r++) {
    let file = 0;
    for (const ch of ranks[r]) {
      if (/\d/.test(ch)) { file += Number(ch); continue; }
      const color = ch === ch.toUpperCase() ? 'w' : 'b';
      board[FILES[file] + (8 - r)] = color + ch.toLowerCase();
      file++;
    }
  }
  return board;
}

function playerColor() {
  // The human plays the opposite color from Claude (server reports claudeColor).
  return state && state.claudeColor === 'w' ? 'black' : 'white';
}

function orientedSquares() {
  // Squares in render order (top-left first) for the player's orientation.
  const squares = [];
  const flipped = playerColor() === 'black';
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const file = flipped ? 7 - col : col;
      const rank = flipped ? row + 1 : 8 - row;
      squares.push(FILES[file] + rank);
    }
  }
  return squares;
}

function lastMoveSquares() {
  const ply = shownPly();
  if (ply === 0) return [];
  if (replay) {
    const m = replay.moves[ply - 1];
    return [m.from, m.to];
  }
  const lm = state && state.lastMove;
  if (lm) {
    if (typeof lm === 'string' && lm.length >= 4) return [lm.slice(0, 2), lm.slice(2, 4)];
    if (lm.from && lm.to) return [lm.from, lm.to];
  }
  // Fallback: derive the destination square from the last SAN in history.
  const san = ((state && state.history) || [])[ply - 1];
  if (!san) return [];
  const m = san.replace(/[+#!?]+$/, '').match(/([a-h][1-8])(=[QRBN])?$/);
  return m ? [m[1]] : [];
}

function legalTargets(from) {
  // Squares the selected piece may move to, per the local engine (hints only).
  if (!engine) return {};
  const targets = {};
  try {
    for (const m of engine.moves({ square: from, verbose: true })) {
      targets[m.to] = m.captured ? 'capture' : 'move';
    }
  } catch { /* engine out of sync — no hints */ }
  return targets;
}

function checkedKingSquare(fen, pieces) {
  if (!ChessCtor) return null;
  let turn;
  try {
    const e = new ChessCtor(fen);
    if (!e.inCheck()) return null;
    turn = e.turn();
  } catch { return null; }
  const king = turn + 'k';
  return Object.keys(pieces).find((sq) => pieces[sq] === king) || null;
}

function render() {
  if (!state) return;
  const fen = displayedFen();
  const pieces = parseFen(fen);
  const highlight = lastMoveSquares();
  const flipped = playerColor() === 'black';
  const hints = selected && !reviewing() ? legalTargets(selected) : {};
  const checkedSq = checkedKingSquare(fen, pieces);

  // Flag the read-only review state on the board itself so the pointer and
  // any styles can show it is a past position, not the live game.
  const inReview = reviewing();
  boardEl.classList.toggle('reviewing', inReview);
  boardEl.setAttribute('aria-readonly', inReview ? 'true' : 'false');
  boardEl.innerHTML = '';
  orientedSquares().forEach((sq, i) => {
    const cell = document.createElement('div');
    const fileIdx = FILES.indexOf(sq[0]);
    const rank = Number(sq[1]);
    cell.className = 'square ' + ((fileIdx + rank) % 2 === 0 ? 'light' : 'dark');
    cell.dataset.square = sq;
    cell.setAttribute('role', 'gridcell');
    cell.setAttribute('aria-label', squareLabel(sq, pieces[sq]));
    if (highlight.includes(sq)) cell.classList.add('last-move');
    if (sq === selected) cell.classList.add('selected');
    if (hints[sq]) cell.classList.add(hints[sq] === 'capture' ? 'hint-capture' : 'hint');
    if (sq === checkedSq) cell.classList.add('in-check');

    const piece = pieces[sq];
    if (piece) {
      cell.appendChild(pieceImg(piece, 'piece ' + (piece[0] === 'w' ? 'white' : 'black')));
    }

    // Coordinate labels on the two visible edges.
    const col = i % 8, row = Math.floor(i / 8);
    if (row === 7) {
      const f = document.createElement('span');
      f.className = 'coord file';
      f.textContent = sq[0];
      cell.appendChild(f);
    }
    if (col === 0) {
      const r = document.createElement('span');
      r.className = 'coord rank';
      r.textContent = sq[1];
      cell.appendChild(r);
    }

    cell.addEventListener('click', () => onSquareClick(sq, pieces));
    cell.addEventListener('pointerdown', (e) => onPointerDown(e, sq, pieces));
    boardEl.appendChild(cell);
  });
  void flipped; // orientation handled in orientedSquares()

  // A rerender mid-drag (e.g. selecting the origin square) rebuilds the cells,
  // so the origin piece's dimming has to be reapplied.
  if (drag && drag.moved) {
    const origin = boardEl.querySelector(`[data-square="${drag.from}"] .piece`);
    if (origin) origin.classList.add('drag-source');
  }

  renderIdentity();
  renderStatus();
  renderHistory();
  renderCaptured(pieces);
  renderClocks();
  renderControls();
}

function renderIdentity() {
  // The panel carries no heading — the status bar already names the opponent
  // ("Claude is thinking…"). This only sets the accent colour from whoever
  // announced itself (state.agent, sanitized server-side) and the browser tab.
  const agent = state && typeof state.agent === 'string' ? state.agent : null;
  const name = agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : null;
  // Own-property lookup only: names like "constructor" pass the server's
  // sanitizer but must not resolve through the prototype chain.
  const accent = agent !== null && Object.hasOwn(ACCENT_BY_AGENT, agent)
    ? ACCENT_BY_AGENT[agent]
    : NEUTRAL_ACCENT;
  const root = document.documentElement;
  if (root && root.style && typeof root.style.setProperty === 'function') {
    root.style.setProperty('--accent', accent);
  }
  document.title = name ? `Chess vs ${name}` : 'Chess';
}

function renderControls() {
  // Mirror the server's 409 guards so the buttons read as unavailable
  // instead of failing on click (the server stays authoritative).
  const history = state.history || [];
  takebackBtn.disabled = gameOver() || state.awaitingClaude || history.length === 0;
  resignBtn.disabled = gameOver();
  offerDrawBtn.disabled = gameOver() || !!state.drawOfferBy;
  // Claude's pending offer is answered from a banner; our own just waits.
  drawBannerEl.hidden = gameOver() || state.drawOfferBy !== state.claudeColor;
  nudgeBannerEl.hidden = !nudgeDue();
}

// ------------------------------------------------------------ captured pieces

const START_COUNTS = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9 };

function capturedFor(pieces, color) {
  // Pieces of `color` missing from the board (clamped: promotions can raise counts).
  const counts = { p: 0, n: 0, b: 0, r: 0, q: 0 };
  for (const pc of Object.values(pieces)) {
    if (pc[0] === color && pc[1] in counts) counts[pc[1]]++;
  }
  const captured = [];
  for (const t of ['q', 'r', 'b', 'n', 'p']) {
    for (let i = counts[t]; i < START_COUNTS[t]; i++) captured.push(t);
  }
  return captured;
}

function materialPoints(list) {
  return list.reduce((sum, t) => sum + PIECE_VALUES[t], 0);
}

function renderCaptured(pieces) {
  const mine = playerColor()[0];
  const theirs = mine === 'w' ? 'b' : 'w';
  // Each bar shows what that side has captured: top = my captures (the
  // opponent's missing pieces), bottom = the opponent's captures (mine).
  // The material lead sits on the row of whichever side is ahead.
  const byMe = capturedFor(pieces, theirs);
  const byThem = capturedFor(pieces, mine);
  const diff = materialPoints(byMe) - materialPoints(byThem);
  fillCapturedBar('captured-top', byMe, theirs, diff > 0 ? diff : 0);
  fillCapturedBar('captured-bottom', byThem, mine, diff < 0 ? -diff : 0);
}

function fillCapturedBar(id, list, victimColor, lead) {
  // Minis sit on a faint chip so black pieces stay readable on dark chrome;
  // an empty bar keeps its height but shows no chip.
  const el = document.getElementById(id);
  el.innerHTML = '';
  if (list.length) {
    const chip = document.createElement('div');
    chip.className = 'captured-chip';
    for (const t of list) chip.appendChild(pieceImg(victimColor + t, 'captured-piece'));
    el.appendChild(chip);
  }
  if (lead > 0) {
    const span = document.createElement('span');
    span.className = 'material-lead';
    span.textContent = `+${lead}`;
    el.appendChild(span);
  }
}

// -------------------------------------------------------------------- clocks

// The server sends real times only when a move actually changes hands — a
// per-second push would rebuild the board, drop you out of reviewing earlier
// moves and cancel a drag in progress. So the browser ticks locally from the
// last payload, and the server has the final word at every turn boundary and at
// the flag. `clockAt` is when that payload landed.
//
// formatClock mirrors clock.mjs (there is no build step here, so server
// modules cannot be imported; the vendored chess.js is duplicated for the same
// reason — keep it in step). emergencyMs is the UI's own red-zone threshold:
// lichess's 12.5% of base, clamped to [10s, 60s].
let clockAt = 0;
let lowWarned = { w: false, b: false };

function trackClock(prev, next) {
  clockAt = Date.now();
  // Re-arm the low-time warning whenever a new game starts.
  const restarted = !prev || (next.history || []).length < (prev.history || []).length;
  if (restarted) lowWarned = { w: false, b: false };
}

function formatClock(ms) {
  const t = Math.max(0, ms);
  if (t < 10000) return (Math.floor(t / 100) / 10).toFixed(1);
  const total = Math.floor(t / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

function emergencyMs(baseMs) {
  if (baseMs < 60000) return Math.max(2000, baseMs * 0.2);
  return Math.min(60000, Math.max(10000, baseMs * 0.125));
}

/** Live remaining time for one side, ticking the running side forward locally. */
function clockLeft(side) {
  const c = state.clock;
  if (!c) return null;
  const settled = side === 'w' ? c.wMs : c.bMs;
  if (c.running !== side) return settled;
  // The delay absorbs the first slice of the move; main time only drains after.
  const since = Math.max(0, Date.now() - clockAt);
  return Math.max(0, settled - Math.max(0, since - (c.delayLeftMs || 0)));
}

function renderClocks() {
  const c = state && state.clock;
  if (!c) {
    clockTopEl.hidden = true;
    clockBottomEl.hidden = true;
    return;
  }
  const mine = playerColor()[0];
  const theirs = mine === 'w' ? 'b' : 'w';
  const emerg = emergencyMs(c.baseMs);
  for (const [el, side] of [[clockBottomEl, mine], [clockTopEl, theirs]]) {
    const ms = clockLeft(side);
    el.hidden = false;
    el.textContent = formatClock(ms);
    const flagged = c.flaggedBy === side;
    el.className = 'clock'
      + (c.running === side && !flagged ? ' active' : '')
      + (ms <= emerg && !flagged ? ' emerg' : '')
      + (flagged ? ' flagged' : '');
    // One warning when your own clock first enters the danger zone.
    if (side === mine && ms <= emerg && !flagged && !lowWarned[side]) {
      lowWarned[side] = true;
      playSound('lowtime');
    }
  }
}

// The clock has to move between server messages, so it needs its own tick.
// 100ms keeps the tenths shown under ten seconds honest.
setInterval(() => {
  if (state && state.clock) renderClocks();
}, 100);

function gameOver(snap = state) {
  if (typeof snap.gameOver === 'boolean') return snap.gameOver;
  const s = (snap.status || '').toLowerCase();
  return ['checkmate', 'stalemate', 'draw', 'over', 'resigned'].some((w) => s.includes(w));
}

function myTurn() {
  return state.turn === playerColor()[0];
}

function renderStatus() {
  if (reviewing()) {
    statusEl.textContent =
      `Reviewing move ${shownPly()} of ${livePly()} — click the board or press End to return`;
    statusEl.className = 'status-bar waiting';
    return;
  }
  let text;
  const s = (state.status || '').toLowerCase();
  if (gameOver()) {
    // Checked before mate/draw: a flag can fall in a position that is also
    // drawable by rule, and the flag is what actually ended the game.
    if (state.clock && state.clock.flaggedBy) {
      text = state.clock.flaggedBy === playerColor()[0]
        ? 'Out of time — Claude wins.'
        : 'Claude ran out of time — you win!';
    } else if (state.resignedBy) {
      text = state.resignedBy === playerColor()[0]
        ? 'Game over — you resigned. Claude wins.'
        : 'Game over — Claude resigned. You win!';
    } else if (s.includes('checkmate')) {
      // The side to move is the one that got mated.
      text = myTurn() ? 'Checkmate — Claude wins.' : 'Checkmate — you win!';
    } else if (s.includes('stalemate')) {
      text = 'Draw — stalemate.';
    } else if (state.drawAgreed) {
      text = 'Draw agreed.';
    } else if (s.includes('draw')) {
      // statusDetail carries the rule that ended it ("draw by threefold
      // repetition", "fifty-move rule", "insufficient material").
      const reason = (state.statusDetail || '').replace(/^draw by\s+/i, '');
      text = reason ? `Draw — ${reason}.` : 'Draw.';
    } else {
      text = `Game over — ${state.statusDetail || state.status}`;
    }
  } else if (myTurn()) {
    text = s.includes('check') ? 'Your move — you are in check!' : 'Your move';
  } else {
    text = 'Claude is thinking…';
  }
  if (!gameOver() && state.drawOfferBy === playerColor()[0]) {
    text += ' — draw offer sent (moving withdraws it)';
  }
  statusEl.textContent = text;
  statusEl.className = 'status-bar' + (gameOver() ? ' over' : myTurn() ? ' yours' : ' waiting');
}

function renderHistory() {
  historyEl.innerHTML = '';
  const moves = state.history || [];
  const current = shownPly();
  const inReview = reviewing();
  let currentEl = null;
  for (let i = 0; i < moves.length; i += 2) {
    const li = document.createElement('li');
    const no = document.createElement('span');
    no.className = 'move-no';
    no.textContent = `${i / 2 + 1}.`;
    li.appendChild(no);
    for (const j of [i, i + 1]) {
      if (!moves[j]) continue;
      const span = document.createElement('span');
      span.className = 'move' + (j + 1 === current ? ' current' : '');
      span.textContent = moves[j];
      // Clicking a move reviews that position (needs the replay engine).
      if (replay) span.addEventListener('click', () => gotoPly(j + 1));
      if (j + 1 === current) currentEl = span;
      li.appendChild(span);
    }
    historyEl.appendChild(li);
  }
  // Mark the list as a review so it reads as a position browser, not the
  // live game; the hint doubles as the "move X of Y" readout off the status bar.
  historyEl.className = inReview ? 'history reviewing' : 'history';
  if (historyHintEl) {
    historyHintEl.textContent = inReview
      ? `Reviewing move ${current} of ${livePly()} — click the board or press End to return.`
      : 'Click a move or use ← → to review; End returns to the game.';
    historyHintEl.className = inReview ? 'history-hint reviewing' : 'history-hint';
  }
  if (inReview && currentEl && currentEl.scrollIntoView) {
    currentEl.scrollIntoView({ block: 'nearest' });
  } else {
    historyEl.scrollTop = historyEl.scrollHeight;
  }
}

// ---------------------------------------------------------------- moving

function onSquareClick(sq, pieces) {
  if (!state) return;
  if (reviewing()) { gotoPly(livePly()); return; }
  if (gameOver() || !myTurn()) return;
  const mine = playerColor()[0];
  const piece = pieces[sq];

  if (selected === sq) {
    selected = null;
    render();
    return;
  }
  if (piece && piece[0] === mine) {
    selected = sq;
    render();
    return;
  }
  if (!selected) return;

  // With the local engine available, a click on a non-target square just
  // deselects instead of round-tripping an obviously illegal move.
  if (engine && !(sq in legalTargets(selected))) {
    selected = null;
    render();
    return;
  }

  tryMove(selected, sq, pieces);
}

function tryMove(from, to, pieces) {
  // Review is read-only: never post a move built from a past position, even
  // if a stale event (promotion resolution, queued click) lands mid-review.
  if (reviewing()) return;
  const mine = playerColor()[0];
  const isPromotion =
    pieces[from] === mine + 'p' &&
    ((mine === 'w' && to[1] === '8') || (mine === 'b' && to[1] === '1'));

  if (isPromotion) {
    askPromotion(mine).then((pc) => (pc ? sendMove(from + to + pc) : render()));
  } else {
    sendMove(from + to);
  }
}

// ------------------------------------------------------------ drag and drop

// Pointer-based dragging alongside click-click: a press that never travels
// past the threshold is left to the click handler; past it, a ghost piece
// follows the pointer and releasing over a square plays the move.
const DRAG_THRESHOLD = 5;

function onPointerDown(e, sq, pieces) {
  if (drag || !state || reviewing() || gameOver() || !myTurn()) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const piece = pieces[sq];
  if (!piece || piece[0] !== playerColor()[0]) return;
  drag = { from: sq, piece, pieces, startX: e.clientX, startY: e.clientY, moved: false, ghost: null, size: 64 };
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', cancelDrag);
}

function onPointerMove(e) {
  if (!drag) return;
  if (!drag.moved) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD) return;
    drag.moved = true;
    if (selected !== drag.from) { selected = drag.from; render(); } // show hints
    const cell = boardEl.querySelector(`[data-square="${drag.from}"]`);
    if (cell) {
      drag.size = cell.getBoundingClientRect().width;
      const pieceEl = cell.querySelector('.piece');
      if (pieceEl) pieceEl.classList.add('drag-source');
    }
    const ghost = pieceImg(drag.piece, 'drag-ghost');
    ghost.style.width = drag.size + 'px';
    ghost.style.height = drag.size + 'px';
    document.body.appendChild(ghost);
    drag.ghost = ghost;
  }
  drag.ghost.style.left = e.clientX - drag.size / 2 + 'px';
  drag.ghost.style.top = e.clientY - drag.size / 2 + 'px';
  setDropTarget(squareAt(e.clientX, e.clientY));
  e.preventDefault();
}

function onPointerUp(e) {
  const d = drag;
  cancelDrag();
  if (!d || !d.moved) return; // plain click — the click handler takes it
  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 0); // in case no click follows
  const to = squareAt(e.clientX, e.clientY);
  selected = null;
  if (!to || to === d.from || (engine && !(to in legalTargets(d.from)))) {
    render();
    return;
  }
  tryMove(d.from, to, d.pieces);
}

function cancelDrag() {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', cancelDrag);
  if (!drag) return;
  if (drag.ghost) drag.ghost.remove();
  setDropTarget(null);
  const pieceEl = boardEl.querySelector('.piece.drag-source');
  if (pieceEl) pieceEl.classList.remove('drag-source');
  drag = null;
}

function squareAt(x, y) {
  const el = document.elementFromPoint(x, y);
  const cell = el && el.closest && el.closest('[data-square]');
  return cell ? cell.dataset.square : null;
}

function setDropTarget(sq) {
  const prev = boardEl.querySelector('.square.drop-target');
  if (prev && prev.dataset.square !== sq) prev.classList.remove('drop-target');
  if (sq && (!prev || prev.dataset.square !== sq)) {
    const cell = boardEl.querySelector(`[data-square="${sq}"]`);
    if (cell) cell.classList.add('drop-target');
  }
}

boardEl.addEventListener('click', (e) => {
  if (suppressClick) { suppressClick = false; e.stopPropagation(); }
}, true);

async function sendMove(uci) {
  // Review is read-only; a move resolved from a stale promotion dialog must
  // not reach the server once the user has stepped back in time.
  if (reviewing()) return;
  selected = null;
  clearError();
  try {
    const res = await fetch(API.move, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ move: uci }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      showError(body.error || `Illegal move: ${uci}`);
      render();
      return;
    }
    // Optimistically refresh; SSE will confirm.
    fetchState().catch(() => {});
  } catch {
    showError('Could not reach the server.');
  }
}

let promoPending = null; // resolve fn while the promotion overlay is waiting

/** Dismiss an open promotion dialog without choosing (resolves to null). */
function cancelPromotion() {
  if (!promoPending) return;
  const resolve = promoPending;
  promoPending = null;
  const overlay = document.getElementById('promo-overlay');
  overlay.hidden = true;
  resolve(null);
}

function askPromotion(colorChar) {
  const overlay = document.getElementById('promo-overlay');
  const choices = document.getElementById('promo-choices');
  choices.innerHTML = '';
  overlay.hidden = false;
  return new Promise((resolve) => {
    const settle = (pc) => { promoPending = null; overlay.hidden = true; resolve(pc); };
    promoPending = settle;
    for (const pc of ['q', 'r', 'b', 'n']) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label', PIECE_NAMES[pc]);
      btn.appendChild(pieceImg(colorChar + pc, 'promo-piece'));
      btn.addEventListener('click', () => settle(pc));
      choices.appendChild(btn);
    }
    overlay.addEventListener('click', function dismiss(e) {
      if (e.target === overlay) {
        overlay.removeEventListener('click', dismiss);
        settle(null);
      }
    });
  });
}

// ---------------------------------------------------------------- controls

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.hidden = false;
  clearTimeout(showError._t);
  showError._t = setTimeout(clearError, 4000);
}

function clearError() {
  errorEl.hidden = true;
}

// -------------------------------------------------------------- time control

// The dropdown tracks the control of the game on the board — an agent-started
// untimed game must not sit under a label claiming "Rapid" — except while the
// user holds an unused choice for the next game, because without that
// exception every SSE frame would clobber the change. Game boundaries (new
// game, first snapshot) re-sync and drop the hold. Before the first snapshot
// the markup's own default applies: Untimed.
let tcTouched = false;

// Before anyone has moved there is no game to protect: the board is a setup
// screen that happens to look like a board, so picking a pace applies it right
// away instead of waiting for a New button nobody knows to press. The panel
// owns the pace — the server decides everything else — so at ply 0 the pick IS
// the setting. Once a move exists the choice is held for the next game.
timeControlEl.addEventListener('change', () => {
  tcTouched = true;
  if (state && !gameOver() && (state.history || []).length === 0) applyTimeControl();
});

// Map a state.clock to the matching <option> (base budgets mirror PRESETS in
// clock.mjs). A hand-rolled control posted by a raw API caller matches no
// option, so the dropdown is left alone rather than claiming untimed — the
// ticking clocks on the board already tell the truth.
function presetName(c) {
  if (!c) return '';
  if (c.baseMs === 600000) return 'rapid';
  if (c.baseMs === 1800000) return 'classical';
  return null;
}

function syncTimeControl(prev, next) {
  const boundary = !prev
    || (next.history || []).length < (prev.history || []).length
    || (prev.clock ? prev.clock.baseMs : null) !== (next.clock ? next.clock.baseMs : null);
  if (boundary) tcTouched = false;
  if (tcTouched) return;
  const name = presetName(next.clock);
  if (name !== null) timeControlEl.value = name;
}

// Post a new game as whichever side Claude takes, at the selected pace. The
// server owns the rest: it sets whose turn it is and wakes the agent when the
// game needs it, so the panel never has to tell Claude anything.
async function postNewGame(claudeColor, failMsg) {
  exitReview(); // a new game always lands the view on live
  clearError();
  try {
    const res = await fetch(API.newGame, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // An empty clock value means untimed, which is the server's default.
      body: JSON.stringify({ claudeColor, clock: timeControlEl.value || null }),
    });
    if (!res.ok) showError(failMsg);
    fetchState().catch(() => {});
  } catch {
    showError('Could not reach the server.');
  }
}

// Ply 0 only: re-post the same, unplayed game at the newly chosen pace. Colors
// are kept exactly as they are — changing the clock must not silently swap
// sides — and nothing is lost, because an empty game has nothing to archive.
function applyTimeControl() {
  postNewGame(state.claudeColor, 'Could not set the time control.');
}

// Server keys on Claude's color; the human plays the other side.
function newGame(color) {
  postNewGame(color === 'white' ? 'b' : 'w', 'Could not start a new game.');
}

async function postAction(url, body, failMsg) {
  clearError();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showError(data.error || failMsg);
    }
    fetchState().catch(() => {});
  } catch {
    showError('Could not reach the server.');
  }
}

takebackBtn.addEventListener('click', () => {
  exitReview(); // taking back is an explicit return to the live game
  postAction(API.undo, null, 'Could not take back the move.');
});
resignBtn.addEventListener('click', () => {
  if (!confirm('Resign this game?')) return;
  postAction(API.resign, { by: 'human' }, 'Could not resign.');
});
offerDrawBtn.addEventListener('click', () =>
  postAction(API.draw, { by: 'human', action: 'offer' }, 'Could not offer a draw.'));
document.getElementById('draw-accept').addEventListener('click', () =>
  postAction(API.draw, { by: 'human', action: 'accept' }, 'Could not accept the draw.'));
document.getElementById('draw-decline').addEventListener('click', () =>
  postAction(API.draw, { by: 'human', action: 'decline' }, 'Could not decline the draw.'));

// Arrow keys step through the game; Home/End jump to the start/present.
document.addEventListener('keydown', (e) => {
  if (!state || !replay) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
  const steps = { ArrowLeft: shownPly() - 1, ArrowRight: shownPly() + 1, Home: 0, End: livePly() };
  if (!(e.key in steps)) return;
  e.preventDefault();
  gotoPly(steps[e.key]);
});

const soundBtn = document.getElementById('sound-toggle');

function renderSoundBtn() {
  // The button holds two inline SVG icons; the muted class picks which shows.
  if (muted) soundBtn.classList.add('muted');
  else soundBtn.classList.remove('muted');
  soundBtn.title = muted ? 'Sounds are off — click to unmute' : 'Sounds are on — click to mute';
  soundBtn.setAttribute('aria-label', soundBtn.title);
  soundBtn.setAttribute('aria-pressed', muted ? 'false' : 'true');
}

soundBtn.addEventListener('click', () => {
  muted = !muted;
  try { localStorage.setItem('chess-muted', muted ? '1' : '0'); } catch { /* no storage */ }
  renderSoundBtn();
  if (!muted) playSound('move'); // audible confirmation; also unlocks the context
});
renderSoundBtn();

// Warm the audio context up on the first gesture so Claude's moves are
// audible even before the human has clicked a square.
document.addEventListener('pointerdown', () => { getAudio(); }, { once: true });

document.getElementById('new-white').addEventListener('click', () => newGame('white'));
document.getElementById('new-black').addEventListener('click', () => newGame('black'));
document.getElementById('quit').addEventListener('click', async () => {
  if (!confirm('End the chess session and stop the server?')) return;
  try { await fetch(API.shutdown, { method: 'POST' }); } catch { /* server exits */ }
  statusEl.textContent = 'Session ended. You can close this tab.';
  statusEl.className = 'status-bar over';
});

// ---------------------------------------------------------------- boot

fetchState().catch(showDisconnected);
connectEvents();
