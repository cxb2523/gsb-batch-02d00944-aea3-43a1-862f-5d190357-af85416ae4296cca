import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { EMPTY_BOARD, evaluate, otherPlayer } from "../lib/gameLogic";
import { getAIMove } from "../lib/ai";

// The AI "thinks" for a short, randomized beat before committing its move.
const AI_DELAY_MIN = 380;
const AI_DELAY_JITTER = 320;

export function createGameState() {
  return {
    board: EMPTY_BOARD(),
    current: "X",
    history: [],
    status: "playing",
    winner: null,
    winLine: null,
    moveCount: 0,
    lastPlayer: null,
    // Monotonic counter of accepted placements; drives the "place" sound and
    // keeps it correct even when moveCount goes backwards after an undo.
    placementSeq: 0,
    /**
     * Bumped on every accepted transition (move / undo / reset). Pending AI
     * timers carry the generation they were scheduled with, so a stale
     * callback can never land a stone on a board that no longer exists.
     */
    generation: 0,
  };
}

const stoneCount = (board) => board.reduce((n, v) => (v === null ? n : n + 1), 0);
// X always opens, so an even stone count means X is to move.
const playerToMove = (board) => (stoneCount(board) % 2 === 0 ? "X" : "O");

function move(state, action) {
  const { index, byAI = false, mode, humanSymbol, token } = action;

  if (state.status !== "playing") return state;
  // Reject an AI move computed against a superseded board (undo / reset /
  // another move happened while the timer was in flight).
  if (token !== undefined && token !== null && token !== state.generation) {
    return state;
  }
  if (!Number.isInteger(index) || index < 0 || index > 8) return state;
  if (state.board[index] !== null) return state;

  if (mode === "ai") {
    if (byAI && state.current === humanSymbol) return state;
    if (!byAI && state.current !== humanSymbol) return state;
  }

  const board = state.board.slice();
  board[index] = state.current;
  const result = evaluate(board);

  const next = {
    ...state,
    board,
    history: [...state.history, state.board],
    moveCount: state.moveCount + 1,
    lastPlayer: state.current,
    placementSeq: state.placementSeq + 1,
    generation: state.generation + 1,
  };

  if (result.winner) {
    return { ...next, status: "won", winner: result.winner, winLine: result.line };
  }
  if (result.isDraw) {
    return { ...next, status: "draw", winLine: null };
  }
  return { ...next, current: otherPlayer(state.current) };
}

function undo(state, action) {
  const { mode, humanSymbol } = action;

  // A decided game stays decided — the result popup owns that moment, so the
  // undo control stays disabled and no history/stats are rewritten.
  if (state.status !== "playing") return state;
  if (state.history.length === 0) return state;

  // In AI mode an undo removes the whole round ("human + AI"): if the AI has
  // already replied we rewind two plies, if it is still thinking we only need
  // to take back the human's stone.
  const humanTurn = state.current === humanSymbol;
  const steps = mode === "ai" && humanTurn ? 2 : 1;
  const target = state.history.length - steps;

  if (target < 0) {
    // Not enough history to rewind a full round: fall back to a clean board
    // with the opening player (X) to move. Bumping the generation still
    // cancels any in-flight AI thought. Keep placementSeq so the "place"
    // counter stays monotonic for already-emitted feedback.
    return {
      ...createGameState(),
      placementSeq: state.placementSeq,
      generation: state.generation + 1,
    };
  }

  const restored = state.history[target];
  return {
    ...state,
    board: restored,
    history: state.history.slice(0, target),
    status: "playing",
    winner: null,
    winLine: null,
    moveCount: stoneCount(restored),
    current: playerToMove(restored),
    lastPlayer: null,
    generation: state.generation + 1,
  };
}

export function gameReducer(state, action) {
  switch (action.type) {
    case "move":
      return move(state, action);
    case "undo":
      return undo(state, action);
    case "reset":
      return { ...createGameState(), generation: state.generation + 1 };
    default:
      return state;
  }
}

/**
 * Central game state hook.
 * mode: 'ai' | 'local'
 * difficulty: 'easy' | 'medium' | 'hard' | 'impossible' (ai mode)
 * humanSymbol: 'X' | 'O' (ai mode) — human always goes on their turn
 * onWin(winner, boardSnapshot): void
 * onDraw(): void
 */
export function useGameState({
  mode = "ai",
  difficulty = "medium",
  humanSymbol = "X",
  onWin,
  onDraw,
  onPlace,
}) {
  const [state, dispatch] = useReducer(gameReducer, undefined, createGameState);
  const { board, current, status, winner, winLine, moveCount } = state;

  const [elapsed, setElapsed] = useState(0);
  const startedAtRef = useRef(Date.now());
  const aiTimerRef = useRef(null);
  const notifiedGenerationRef = useRef(-1);
  const lastPlacementSeqRef = useRef(0);

  // Keep the latest callbacks without re-triggering the AI scheduling effect.
  const onWinRef = useRef(onWin);
  const onDrawRef = useRef(onDraw);
  const onPlaceRef = useRef(onPlace);
  useEffect(() => {
    onWinRef.current = onWin;
    onDrawRef.current = onDraw;
    onPlaceRef.current = onPlace;
  }, [onWin, onDraw, onPlace]);

  // Timer — only runs while a round is in progress. Elapsed time is never
  // rewound by an undo; only a fresh round (reset) starts it over.
  useEffect(() => {
    if (status !== "playing") return undefined;
    const id = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [status]);

  const cancelPendingAI = useCallback(() => {
    if (aiTimerRef.current !== null) {
      window.clearTimeout(aiTimerRef.current);
      aiTimerRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    cancelPendingAI();
    lastPlacementSeqRef.current = 0;
    dispatch({ type: "reset" });
    setElapsed(0);
    startedAtRef.current = Date.now();
  }, [cancelPendingAI]);

  // Reset when config changes materially
  useEffect(() => {
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, difficulty, humanSymbol]);

  // Don't leave a timer behind on unmount.
  useEffect(() => cancelPendingAI, [cancelPendingAI]);

  const isAITurn = mode === "ai" && current !== humanSymbol;

  const makeMove = useCallback(
    (index, byAI = false) => {
      dispatch({ type: "move", index, byAI, mode, humanSymbol });
    },
    [mode, humanSymbol],
  );

  // Schedule the AI's reply. The effect re-runs on every transition, so its
  // cleanup drops any timer that belonged to a board we have already left;
  // the generation token guards the callback even if it still fires.
  useEffect(() => {
    if (mode !== "ai") return undefined;
    if (status !== "playing") return undefined;
    if (current === humanSymbol) return undefined;
    if (aiTimerRef.current !== null) return undefined;

    const token = state.generation;
    const boardSnapshot = board;
    const aiPlayer = current;
    const delay = AI_DELAY_MIN + Math.random() * AI_DELAY_JITTER;

    const id = window.setTimeout(() => {
      if (aiTimerRef.current === id) aiTimerRef.current = null;
      const choice = getAIMove(boardSnapshot, difficulty, aiPlayer);
      if (choice !== -1 && choice !== null && choice !== undefined) {
        dispatch({
          type: "move",
          index: choice,
          byAI: true,
          mode,
          humanSymbol,
          token,
        });
      }
    }, delay);
    aiTimerRef.current = id;

    return () => {
      if (aiTimerRef.current === id) {
        window.clearTimeout(id);
        aiTimerRef.current = null;
      }
    };
  }, [
    mode,
    difficulty,
    humanSymbol,
    board,
    current,
    status,
    state.generation,
  ]);

  const undo = useCallback(() => {
    // Cancel the in-flight AI thought before the board changes.
    cancelPendingAI();
    dispatch({ type: "undo", mode, humanSymbol });
  }, [cancelPendingAI, mode, humanSymbol]);

  // "Place" feedback, driven by committed state so it never fires for a move
  // the reducer rejected (e.g. a stale AI callback).
  useEffect(() => {
    if (state.placementSeq === lastPlacementSeqRef.current) return;
    lastPlacementSeqRef.current = state.placementSeq;
    if (state.lastPlayer && onPlaceRef.current) {
      onPlaceRef.current(state.lastPlayer);
    }
  }, [state.placementSeq, state.lastPlayer]);

  // Win / draw notifications, exactly once per finished round.
  useEffect(() => {
    if (status === "playing") return;
    if (notifiedGenerationRef.current === state.generation) return;
    notifiedGenerationRef.current = state.generation;
    if (status === "won") {
      if (onWinRef.current) onWinRef.current(winner, board);
    } else if (status === "draw") {
      if (onDrawRef.current) onDrawRef.current();
    }
  }, [status, state.generation, winner, board]);

  const canUndo = state.history.length > 0 && status === "playing";

  return useMemo(
    () => ({
      board,
      current,
      status,
      winner,
      winLine,
      moveCount,
      elapsed,
      isAITurn,
      canUndo,
      makeMove,
      undo,
      reset,
    }),
    [
      board,
      current,
      status,
      winner,
      winLine,
      moveCount,
      elapsed,
      isAITurn,
      canUndo,
      makeMove,
      undo,
      reset,
    ],
  );
}
