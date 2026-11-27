/**
 * Agent-facing prompt and notice text — everything the server says to the
 * agent playing the other side of the board lives in this one file.
 *
 * server.mjs passes a context snapshot: { fen, claudeColor, movetext, status,
 * yourTurn, cli, clock }. `movetext` is the "Moves so far: …. " fragment (''
 * before the first move), `yourTurn` is whether the side to move is the agent,
 * `cli(args)` renders the claude.mjs command line for the agent to run
 * (CHESS_PORT prefix included on non-default ports), and `clock` is
 * { mineMs, theirsMs, perMoveMs, delayMs } or null in an untimed game. Builders
 * take that context plus per-event extras and return single-line prompts safe
 * for tmux injection (a newline would submit the prompt early).
 */
import { formatSeconds } from './clock.mjs';

const colorName = (c) => (c === 'w' ? 'White' : 'Black');

/**
 * The clock, phrased as an instruction rather than a reading.
 *
 * An agent has no sense of elapsed time and cannot aim at a target, so a bare
 * "4m 32s left" is not actionable — it would have to guess how many moves remain
 * and do arithmetic it cannot check against a stopwatch it does not have. So
 * server.mjs works out the per-move budget (see perMoveBudgetMs in clock.mjs)
 * and this turns that number into *how to play*, which is something an agent can
 * genuinely comply with. The figures ride along as context, not as the ask.
 *
 * Exported because it has to reach the agent through both transports: embedded
 * in the injected prompt under tmux, and as the `advice` field of /api/wait when
 * the agent is pulling. Null in an untimed game, so prompts read exactly as they
 * did before clocks existed unless a time control is actually set.
 */
export function clockAdvice(clock) {
  if (!clock) return null;
  const { mineMs, theirsMs, perMoveMs } = clock;
  // Two bands are all an agent can genuinely act on — think properly, or
  // answer from pattern — and finer gradations only moved the same lever by
  // inches. The split sits at 10s a move: below that, checking candidate
  // moves for tactics no longer fits the budget. (A fresh rapid game budgets
  // ~13s a move, so both presets open in the thinking band.)
  const depth = perMoveMs >= 10_000
    ? 'You have time — think properly: check your candidate moves for tactics before committing.'
    : 'You are low on time — answer from pattern and general principles, and move fast.';
  return (
    `Clock — you have ${formatSeconds(mineMs)}, opponent has ${formatSeconds(theirsMs)}; ` +
    `about ${formatSeconds(perMoveMs)} a move from here. ${depth} ` +
    'Run out and you lose the game.'
  );
}

/** clockAdvice as an embeddable prompt fragment ('' when untimed). */
function clockLine(clock) {
  const advice = clockAdvice(clock);
  return advice ? `${advice} ` : '';
}

/** Your-turn prompt after a human move that keeps the game going. */
export function yourTurnPrompt({ humanMove, movetext, fen, claudeColor, status, cli, clock }) {
  return (
    `[chess] Opponent played ${humanMove}. ${movetext}Position (FEN): ${fen}. ` +
    `You are ${colorName(claudeColor)} and it is your turn. ` +
    clockLine(clock) +
    `Reply with exactly one legal move by running: ${cli('move <your-move>')} ` +
    `(SAN like Nf6 or UCI like g8f6). Game status: ${status}.`
  );
}

/** Your-turn reminder with no new opponent move — restart resume and nudge. */
export function turnReminderPrompt({ lead, movetext, fen, claudeColor, cli, clock }) {
  return (
    `[chess] ${lead} ${movetext}Position (FEN): ${fen}. ` +
    `You are ${colorName(claudeColor)}. ` +
    clockLine(clock) +
    `Reply with exactly one legal move by running: ` +
    `${cli('move <your-move>')} (SAN like Nf6 or UCI like g8f6).`
  );
}

/** Re-prompt after a restart restored a game where the agent owes a move. */
export function resumeReminderPrompt(ctx) {
  return turnReminderPrompt({ ...ctx, lead: 'Game resumed after a server restart — it is still your turn.' });
}

/** /api/nudge — recover a your-turn prompt that got lost. */
export function nudgeReminderPrompt(ctx) {
  return turnReminderPrompt({ ...ctx, lead: 'Reminder — it is still your turn (the previous prompt may have been lost).' });
}

/** New game where the agent is White and must open. */
export function newGamePrompt({ fen, cli, clock }) {
  return (
    `[chess] New game started. You are White. Position (FEN): ${fen}. ` +
    (clock ? `Time control: ${formatSeconds(clock.mineMs)} each for the whole game, with the first ${formatSeconds(clock.delayMs)} of every move free. The opening move is untimed. ` : '') +
    `Make the first move by running: ${cli('move <your-move>')}`
  );
}

/**
 * A clock ran out. Sent whichever side flagged — the agent needs to know the
 * game is over and not to try to move, and it should hear how it ended.
 */
export function flaggedNotice({ over, fen, claudeColor, clock }) {
  const mine = clock && clock.mineMs <= 0;
  return (
    `[chess] Out of time — game over: ${over}. ` +
    `${mine ? `Your clock (${colorName(claudeColor)}) ran out.` : "Your opponent's clock ran out."} ` +
    `Final position (FEN): ${fen}. No move needed; the game has ended.`
  );
}

/** The human's move just ended the game (mate/stalemate/auto-draw). */
export function gameOverNotice({ humanMove, over, fen }) {
  return (
    `[chess] Opponent played ${humanMove} — game over: ${over}. ` +
    `Final position (FEN): ${fen}. No move needed; the game has ended.`
  );
}

/** The human resigned. */
export function resignedNotice({ fen }) {
  return (
    `[chess] Opponent resigned — you win! Final position (FEN): ${fen}. ` +
    `The game has ended; no move needed.`
  );
}

/** The human offers a draw. */
export function drawOfferPrompt({ fen, yourTurn, cli }) {
  return (
    `[chess] Opponent offers a draw. Position (FEN): ${fen}. ` +
    `Accept with: ${cli('draw accept')} — or decline with: ` +
    `${cli('draw decline')} (or simply play your move${yourTurn ? '' : ' when it is your turn'}, which declines).`
  );
}

/** The human accepted the agent's draw offer. */
export function drawAcceptedNotice({ fen }) {
  return (
    `[chess] Opponent accepted your draw offer — the game is drawn by agreement. ` +
    `Final position (FEN): ${fen}. No move needed.`
  );
}

/** The human declined the agent's draw offer. */
export function drawDeclinedNotice({ fen, yourTurn }) {
  return (
    `[chess] Opponent declined your draw offer — play continues. Position (FEN): ${fen}.` +
    (yourTurn ? ' It is your turn.' : ' Wait for their move.')
  );
}

/** Takeback of the agent's opening move — the agent must move again. */
export function undoOpeningPrompt({ fen, claudeColor, cli }) {
  return (
    `[chess] Opponent took back your opening move. Position (FEN): ${fen}. ` +
    `You are ${colorName(claudeColor)}; play your move again via: ` +
    `${cli('move <your-move>')}`
  );
}

/** Takeback of the last human+agent move pair — back to the human's turn. */
export function undoPairNotice({ fen }) {
  return (
    `[chess] Opponent took back the last move pair. Position (FEN): ${fen}. ` +
    `It is their turn; wait for their next move.`
  );
}
