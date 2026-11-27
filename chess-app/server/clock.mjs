/**
 * Game clock — a whole-game budget per side, with a per-move delay.
 *
 * Model: each side gets a fixed budget for the entire game (sudden death) plus
 * a per-move delay. The delay is a *simple delay*, not a Fischer increment:
 * the clock waits `delayMs` before the main budget starts draining, and
 * anything unused evaporates. That choice is deliberate. The delay exists to
 * absorb a fixed per-move cost — delivering the move, waking the agent's
 * session, its CLI round trips — and an increment would let a fast mover bank
 * that allowance into a growing surplus. Bronstein delay is mathematically
 * identical to simple delay; simple delay is used here because it is obvious
 * from the display which of the two pools is draining. US Chess standardises
 * on delay for the same reason.
 *
 * A side is charged from the moment the opponent moves, as on every chess
 * site; the delay is sized so the plumbing between that moment and the agent
 * actually reading the move never eats main time (see PRESETS). The first
 * move of the game is free on both sides, as it is on lichess and chess.com:
 * nothing drains until both players have played.
 *
 * Time is accumulated by a coarse tick instead of being derived from a single
 * start timestamp, so a machine that sleeps mid-move does not wake to a dead
 * flag: an implausibly large gap between ticks is counted as suspension, not
 * thinking (see SUSPEND_MS). The tick is also what fires the flag — the one
 * thing in the app that happens on its own; every other termination is
 * derived lazily inside a request handler.
 */

/**
 * Time controls offered in the UI (web/index.html hardcodes the same list —
 * keep the two in step).
 *
 * The 10s delay is sized from measurement, not guessed. Per-move mechanical
 * overhead on the dev machine (M3 Ultra, idle; p95 of 10–15 samples each, via
 * a throwaway script driving a real server and a scratch tmux session,
 * 2026-07-25): tmux injection incl. its 150ms composer settle 171ms,
 * `claude.mjs state` 64ms, `claude.mjs move` 64ms, /api/wait resolve 8ms —
 * about 0.3s a move all in. The rest of the allowance covers the one leg a
 * script cannot time: the agent harness noticing the prompt and starting its
 * turn, which is seconds, not milliseconds. Unused delay evaporates, so the
 * generosity costs a fast mover nothing.
 */
export const PRESETS = {
  rapid: { label: 'Rapid · 10 min', baseMs: 10 * 60_000, delayMs: 10_000 },
  classical: { label: 'Classical · 30 min', baseMs: 30 * 60_000, delayMs: 10_000 },
};

const MAX_BASE_MS = 6 * 60 * 60_000; // 6h — a sane ceiling for a local game
const MAX_DELAY_MS = 60_000;
const other = (side) => (side === 'w' ? 'b' : 'w');

/**
 * Coerce a requested time control into a config, or null for an untimed game.
 * Accepts a preset name ('rapid'), an explicit {baseMs, delayMs}, or null.
 * Anything unrecognised is untimed — a bad clock should never break a game.
 */
export function parseTimeControl(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const preset = PRESETS[input.toLowerCase()];
    return preset ? { baseMs: preset.baseMs, delayMs: preset.delayMs } : null;
  }
  if (typeof input !== 'object') return null;
  const baseMs = Number(input.baseMs);
  if (!Number.isFinite(baseMs) || baseMs <= 0) return null;
  const delayRaw = Number(input.delayMs);
  const delayMs = Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : 0;
  return {
    baseMs: Math.min(MAX_BASE_MS, Math.round(baseMs)),
    delayMs: Math.min(MAX_DELAY_MS, Math.round(delayMs)),
  };
}

/**
 * How much time to spend on the next move, in ms.
 *
 * Sudden death with no increment, so this is the standard engine heuristic:
 * divide what is left by the number of moves the game probably still has. The
 * horizon shrinks as the game goes on and floors at 15, so a long game keeps a
 * usable slice instead of budgeting fractions of a second.
 *
 * Engines also cap a single search at a fraction of the clock (Stockfish uses
 * ~80%) to stop one move swallowing the game. No cap is needed here: the floor
 * of 15 already bounds any single move to about 1/15th of what is left, so a
 * cap could never bind.
 */
export function perMoveBudgetMs(remainingMs, pliesPlayed) {
  const movesLeft = Math.max(15, 45 - Math.ceil(pliesPlayed / 2));
  return remainingMs / movesLeft;
}

/** "12:04", or "8.3" under ten seconds where tenths start to matter. */
export function formatClock(ms) {
  const t = Math.max(0, ms);
  if (t < 10_000) return (Math.floor(t / 100) / 10).toFixed(1);
  const total = Math.floor(t / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/** "45s" / "1m 30s" — for prose, where a mm:ss reading scans badly. */
export function formatSeconds(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (!m) return `${s}s`;
  return s ? `${m}m ${s}s` : `${m}m`;
}

/**
 * Create a clock. `onFlag(side)` fires when `side` runs out of time; the caller
 * is responsible for ending the game and telling everyone about it.
 */
export function createClock({ onFlag }) {
  let cfg = null; // { baseMs, delayMs } | null (untimed)
  let left = { w: 0, b: 0 }; // settled remaining, excluding the turn in flight
  let running = null; // side being charged right now
  let spent = 0; // time accumulated against the turn in flight (delay included)
  let lastTick = 0; // when `spent` was last folded forward
  let flaggedBy = null;
  let timer = null; // the accumulator interval, armed only while a side runs
  const stack = []; // settled {w,b} after each ply, so takebacks can rewind

  // The tick both accumulates time and notices the flag, so TICK_MS bounds how
  // late a flag can fire. SUSPEND_MS is the line between an event loop that is
  // merely busy (a parallel `npm test` lags timers by seconds at worst) and a
  // machine that was asleep: nothing in this app legitimately stalls a 250ms
  // interval for 30s, and no nap is shorter. Gaps past the line are dropped —
  // losing a timed game to a closed laptop lid would not be chess.
  const TICK_MS = 250;
  const SUSPEND_MS = 30_000;

  /** Time charged to the turn in flight, including the live gap since the last tick. */
  function elapsed(now) {
    const gap = now - lastTick;
    return spent + (gap > 0 && gap <= SUSPEND_MS ? gap : 0);
  }

  /** Main time consumed by the in-flight turn (delay comes off the top, unbanked). */
  function charged(now) {
    if (!cfg || !running) return 0;
    return Math.max(0, elapsed(now) - cfg.delayMs);
  }

  function clearTick() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function tick() {
    if (!cfg || !running) return;
    const now = Date.now();
    const gap = now - lastTick;
    if (gap > 0 && gap <= SUSPEND_MS) spent += gap;
    lastTick = now;
    if (spent < left[running] + cfg.delayMs) return;
    // Flag: delay and main time are both gone.
    const side = running;
    left[side] = 0;
    flaggedBy = side;
    running = null;
    clearTick();
    onFlag(side);
  }

  function settle(now) {
    if (!cfg || !running) return;
    left[running] = Math.max(0, left[running] - charged(now));
  }

  /** Put `side` on the clock for the turn now in its hands. */
  function start(side, now) {
    running = side;
    spent = 0;
    lastTick = now;
    clearTick();
    timer = setInterval(tick, TICK_MS);
    // The HTTP server keeps the process alive; the clock should not by itself.
    timer.unref?.();
  }

  return {
    get cfg() {
      return cfg && { ...cfg };
    },
    get flaggedBy() {
      return flaggedBy;
    },
    get running() {
      return running;
    },

    /** Start a fresh game. */
    reset(nextCfg) {
      clearTick();
      cfg = nextCfg ? { ...nextCfg } : null;
      left = { w: cfg ? cfg.baseMs : 0, b: cfg ? cfg.baseMs : 0 };
      running = null;
      spent = 0;
      flaggedBy = null;
      stack.length = 0;
    },

    /**
     * A move was played: charge the mover, record the settled times for
     * takebacks, and put the other side straight on the clock — charging runs
     * from the opponent's move, and the delay absorbs the delivery plumbing.
     * Nobody is charged until both sides have played (the free first move).
     */
    moveMade(mover, pliesPlayed, now = Date.now()) {
      if (!cfg) return;
      if (running === mover) settle(now);
      clearTick();
      running = null;
      stack.push({ ...left });
      if (pliesPlayed >= 2) start(other(mover), now);
    },

    /** Game ended some other way (mate, resignation, agreed draw). */
    stop(now = Date.now()) {
      if (!cfg) return;
      settle(now);
      clearTick();
      running = null;
    },

    /**
     * Rewind `plies` half-moves: the clocks go back to what they read before
     * those moves, and `nextSide` — the human, back on move — goes straight on
     * the clock. Never reached once a flag has fallen: /api/undo 409s first.
     */
    undo(plies, nextSide, pliesPlayed, now = Date.now()) {
      if (!cfg) return;
      clearTick();
      running = null;
      for (let i = 0; i < plies; i += 1) stack.pop();
      const top = stack.at(-1);
      left = top ? { ...top } : { w: cfg.baseMs, b: cfg.baseMs };
      if (pliesPlayed >= 2) start(nextSide, now);
    },

    remaining(side, now = Date.now()) {
      if (!cfg) return null;
      if (side === running) return Math.max(0, left[side] - charged(now));
      return left[side];
    },

    /**
     * Wire shape for /api/state. Remaining times already include the turn in
     * flight, and `delayLeftMs` says how much of the running side's per-move
     * delay is still absorbing time — so a browser can tick locally from
     * arrival time without needing the server's absolute clock or worrying
     * about skew.
     */
    payload(now = Date.now()) {
      if (!cfg) return null;
      return {
        baseMs: cfg.baseMs,
        delayMs: cfg.delayMs,
        wMs: this.remaining('w', now),
        bMs: this.remaining('b', now),
        running,
        delayLeftMs: running ? Math.max(0, cfg.delayMs - elapsed(now)) : 0,
        flaggedBy,
      };
    },

    snapshot() {
      if (!cfg) return null;
      return { cfg: { ...cfg }, left: { ...left }, stack: stack.map((e) => ({ ...e })), flaggedBy };
    },

    /**
     * Restore a snapshot after a restart. The side on move goes straight back
     * on the clock — the same for the human as for the agent, so bouncing the
     * server is never a free think — but the downtime itself is not charged:
     * `left` holds only what was settled before the stop. The caller stops the
     * clock again if the restored game turns out to be over.
     */
    load(saved, sideToMove, pliesPlayed, now = Date.now()) {
      if (!saved || typeof saved !== 'object') return;
      const parsed = parseTimeControl(saved.cfg);
      if (!parsed) return;
      clearTick();
      cfg = parsed;
      const w = Number(saved.left?.w);
      const b = Number(saved.left?.b);
      left = {
        w: Number.isFinite(w) ? Math.max(0, Math.min(cfg.baseMs, w)) : cfg.baseMs,
        b: Number.isFinite(b) ? Math.max(0, Math.min(cfg.baseMs, b)) : cfg.baseMs,
      };
      stack.length = 0;
      if (Array.isArray(saved.stack)) {
        for (const e of saved.stack) {
          stack.push({ w: Number(e?.w) || 0, b: Number(e?.b) || 0 });
        }
      }
      flaggedBy = saved.flaggedBy === 'w' || saved.flaggedBy === 'b' ? saved.flaggedBy : null;
      running = null;
      spent = 0;
      if (!flaggedBy && pliesPlayed >= 2) start(sideToMove, now);
    },
  };
}
