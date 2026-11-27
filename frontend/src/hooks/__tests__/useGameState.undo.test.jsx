import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useGameState } from "../useGameState";
import { EMPTY_BOARD } from "../../lib/gameLogic";

// React 19 requires the act environment flag when not using @testing-library.
global.IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ options, apiRef }) {
  const game = useGameState(options);
  apiRef.current = game;
  return null;
}

function setup(overrides = {}) {
  const onWin = jest.fn();
  const onDraw = jest.fn();
  const onPlace = jest.fn();
  const options = {
    mode: "ai",
    difficulty: "impossible",
    humanSymbol: "X",
    onWin,
    onDraw,
    onPlace,
    ...overrides,
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const apiRef = { current: null };
  act(() => {
    root.render(<Harness options={options} apiRef={apiRef} />);
  });
  return {
    api: () => apiRef.current,
    act: (fn) => act(fn),
    advance: (ms) => act(() => jest.advanceTimersByTime(ms)),
    onWin,
    onDraw,
    onPlace,
    unmount: () => act(() => root.unmount()),
    container,
  };
}

const filled = (board) => board.filter((v) => v !== null).length;
const sameBoard = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
// Pick a legal cell that is currently empty so tests never depend on where the
// (deterministic) AI chose to play.
const freeCell = (t, preferred) => {
  const board = t.api().board;
  if (board[preferred] === null) return preferred;
  return board.findIndex((v) => v === null);
};

beforeEach(() => {
  jest.useFakeTimers();
  // Deterministic AI delay (380ms) and deterministic "easy" picks.
  jest.spyOn(Math, "random").mockReturnValue(0);
  window.localStorage.clear();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  document.body.innerHTML = "";
});

describe("undo cancels in-flight AI thinking", () => {
  test("undo right after the human move leaves an empty board and the human's turn", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    expect(t.api().board[4]).toBe("X");
    expect(t.api().current).toBe("O");
    expect(t.api().moveCount).toBe(1);
    expect(t.api().canUndo).toBe(true);

    t.act(() => t.api().undo());
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(0);
    expect(t.api().isAITurn).toBe(false);
    expect(t.api().canUndo).toBe(false);

    // The pending AI timer must not land a stone on the pre-undo board.
    t.advance(2000);
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().board).toEqual(EMPTY_BOARD());
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(0);
    expect(t.api().status).toBe("playing");
    t.unmount();
  });

  test("the AI still plays normally on the next turn after an undo", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    t.act(() => t.api().undo());

    // Player takes another turn.
    t.act(() => t.api().makeMove(0));
    expect(t.api().board[0]).toBe("X");
    expect(t.api().current).toBe("O");

    t.advance(2000);
    expect(filled(t.api().board)).toBe(2);
    expect(t.api().board.filter((v) => v === "O")).toHaveLength(1);
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(2);
    expect(t.api().isAITurn).toBe(false);
    t.unmount();
  });

  test("no double AI move after undo + new move", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    t.act(() => t.api().undo());
    t.act(() => t.api().makeMove(0));
    t.advance(2000);

    const afterFirstAI = t.api().board.slice();
    expect(filled(afterFirstAI)).toBe(2);

    // Advancing further must not trigger any extra AI placement.
    t.advance(5000);
    expect(t.api().board).toEqual(afterFirstAI);
    expect(t.api().moveCount).toBe(2);
    expect(t.api().current).toBe("X");
    t.unmount();
  });

  test("undoing while the AI is thinking after a completed round restores the human's turn", () => {
    const t = setup();
    // Human round 1
    t.act(() => t.api().makeMove(4));
    t.advance(2000);
    const afterAI1 = t.api().board.slice();
    expect(filled(afterAI1)).toBe(2);
    expect(t.api().current).toBe("X");

    // Human round 2, then undo while the AI is thinking.
    const second = freeCell(t, 0);
    t.act(() => t.api().makeMove(second));
    expect(t.api().current).toBe("O");
    const historyBoard = t.api().board.slice();
    expect(filled(historyBoard)).toBe(3);

    t.act(() => t.api().undo());
    // Back to the state before the human's second move: right after AI's first reply.
    expect(sameBoard(t.api().board, afterAI1)).toBe(true);
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(2);
    expect(t.api().status).toBe("playing");
    expect(t.api().canUndo).toBe(true);

    // And no stale AI stone appears later.
    t.advance(2000);
    expect(sameBoard(t.api().board, afterAI1)).toBe(true);
    expect(t.api().moveCount).toBe(2);
    t.unmount();
  });

  test("undo after the AI replied removes both the human and the AI move", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    t.advance(2000);
    expect(filled(t.api().board)).toBe(2);
    expect(t.api().canUndo).toBe(true);

    t.act(() => t.api().undo());
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(0);
    expect(t.api().canUndo).toBe(false);
    t.unmount();
  });

  test("repeated undo during AI thinking never accumulates stale AI moves", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    t.act(() => t.api().undo());
    t.advance(2000);
    expect(t.api().board.every((v) => v === null)).toBe(true);

    t.act(() => t.api().makeMove(8));
    t.act(() => t.api().undo());
    t.advance(3000);
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().moveCount).toBe(0);
    expect(t.api().current).toBe("X");
    expect(t.api().status).toBe("playing");
    expect(t.onWin).not.toHaveBeenCalled();
    expect(t.onDraw).not.toHaveBeenCalled();
    t.unmount();
  });
});

describe("undo restores a consistent position", () => {
  test("move counter matches the number of stones on the board after undo", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    t.advance(2000);
    t.act(() => t.api().makeMove(freeCell(t, 0)));
    t.advance(2000);
    expect(t.api().moveCount).toBe(4);

    t.act(() => t.api().undo());
    expect(t.api().moveCount).toBe(filled(t.api().board));
    expect(t.api().moveCount).toBe(2);
    t.unmount();
  });

  test("with no history undo is a no-op", () => {
    const t = setup();
    expect(t.api().canUndo).toBe(false);
    t.act(() => t.api().undo());
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(0);
    t.unmount();
  });

  test("local mode undo reverts exactly one move", () => {
    const t = setup({ mode: "local" });
    t.act(() => t.api().makeMove(0));
    t.act(() => t.api().makeMove(4));
    expect(t.api().moveCount).toBe(2);
    expect(t.api().current).toBe("X");

    t.act(() => t.api().undo());
    expect(filled(t.api().board)).toBe(1);
    expect(t.api().board[0]).toBe("X");
    expect(t.api().current).toBe("O");
    expect(t.api().moveCount).toBe(1);
    t.unmount();
  });
});

describe("undo timing", () => {
  test("undo does not reset or rewind the elapsed timer", () => {
    const t = setup({ mode: "local" });
    t.advance(5000);
    expect(t.api().elapsed).toBeGreaterThanOrEqual(5);

    t.act(() => t.api().makeMove(0));
    t.act(() => t.api().undo());
    const afterUndo = t.api().elapsed;
    expect(afterUndo).toBeGreaterThanOrEqual(5);

    t.advance(2000);
    expect(t.api().elapsed).toBeGreaterThanOrEqual(afterUndo);
    t.unmount();
  });
});

describe("undo at the end of a game", () => {
  test("undo is unavailable once the game is decided and cannot resurrect moves", () => {
    const t = setup({ mode: "local" });
    t.act(() => t.api().makeMove(0));
    t.act(() => t.api().makeMove(3));
    t.act(() => t.api().makeMove(1));
    t.act(() => t.api().makeMove(4));
    t.act(() => t.api().makeMove(2)); // X wins

    expect(t.api().status).toBe("won");
    expect(t.api().winner).toBe("X");
    expect(t.api().canUndo).toBe(false);

    const finalBoard = t.api().board.slice();
    t.act(() => t.api().undo());
    expect(t.api().board).toEqual(finalBoard);
    expect(t.api().status).toBe("won");
    expect(t.api().moveCount).toBe(5);
    expect(t.onWin).toHaveBeenCalledTimes(1);
    t.unmount();
  });

  test("restarting does not carry the previous result into the fresh round", () => {
    const t = setup({ mode: "local" });
    t.act(() => t.api().makeMove(0));
    t.act(() => t.api().makeMove(3));
    t.act(() => t.api().makeMove(1));
    t.act(() => t.api().makeMove(4));
    t.act(() => t.api().makeMove(2));
    expect(t.api().status).toBe("won");

    t.act(() => t.api().reset());
    expect(t.api().status).toBe("playing");
    expect(t.api().winner).toBeNull();
    expect(t.api().winLine).toBeNull();
    expect(t.api().current).toBe("X");
    expect(t.api().moveCount).toBe(0);
    expect(t.api().elapsed).toBe(0);
    expect(t.api().canUndo).toBe(false);
    t.unmount();
  });
});

describe("AI timer safety around reset", () => {
  test("resetting while the AI is thinking cannot place a stone or score a win later", () => {
    const t = setup();
    t.act(() => t.api().makeMove(4));
    expect(t.api().current).toBe("O");

    t.act(() => t.api().reset());
    expect(t.api().board.every((v) => v === null)).toBe(true);

    t.advance(3000);
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().moveCount).toBe(0);
    expect(t.api().status).toBe("playing");
    expect(t.api().winner).toBeNull();
    expect(t.onWin).not.toHaveBeenCalled();
    expect(t.onDraw).not.toHaveBeenCalled();
    t.unmount();
  });

  test("human O: undo before ever moving falls back to an empty board with the first player to move", () => {
    const t = setup({ humanSymbol: "O" });
    // The AI opens; let it play.
    t.advance(2000);
    expect(filled(t.api().board)).toBe(1);
    expect(t.api().current).toBe("O");

    t.act(() => t.api().undo());
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().current).toBe("X"); // first mover (the AI) is up
    expect(t.api().moveCount).toBe(0);
    t.advance(2000);
    expect(filled(t.api().board)).toBe(1);
    expect(t.api().current).toBe("O");
    t.unmount();
  });

  test("human O: undo right after the AI opened (insufficient history) still reports plays", () => {
    const t = setup({ humanSymbol: "O" });
    t.advance(2000); // AI opening: one stone, nothing to pair it with
    expect(filled(t.api().board)).toBe(1);

    t.act(() => t.api().undo());
    expect(t.api().board.every((v) => v === null)).toBe(true);
    expect(t.api().current).toBe("X");

    const before = t.onPlace.mock.calls.length;
    t.advance(2000); // AI re-opens after the fallback
    expect(filled(t.api().board)).toBe(1);
    // The fallback must not break the placement-notification counter.
    expect(t.onPlace.mock.calls.length).toBe(before + 1);
    t.unmount();
  });

  test("human O: undo after a full round returns the move to the human", () => {
    const t = setup({ humanSymbol: "O" });
    t.advance(2000); // AI opening
    const afterOpening = t.api().board.slice();
    expect(t.api().current).toBe("O");

    t.act(() => t.api().makeMove(freeCell(t, 8))); // human
    t.advance(2000); // AI reply
    expect(filled(t.api().board)).toBe(3);
    expect(t.api().current).toBe("O");

    t.act(() => t.api().undo());
    expect(sameBoard(t.api().board, afterOpening)).toBe(true);
    expect(t.api().current).toBe("O");
    expect(t.api().moveCount).toBe(1);
    expect(t.api().isAITurn).toBe(false);
    t.unmount();
  });
});
