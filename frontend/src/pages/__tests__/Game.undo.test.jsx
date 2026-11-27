import React, { act } from "react";
import { createRoot } from "react-dom/client";
import Game from "../Game";
import { AppSettingsProvider } from "../../context/AppSettingsContext";

// jsdom has no audio backend; Howler's CDN sources would try to load.
jest.mock("../../hooks/useSound", () => ({
  useSound: () => ({ play: jest.fn() }),
}));

// jsdom has no canvas, so the confetti burst would throw inside requestAnimationFrame.
jest.mock("canvas-confetti", () => jest.fn());

// CRA 5's Jest resolver cannot read react-router-dom v7's "exports" map (its
// "main" points at a file the package does not ship), so stub the two router
// hooks the page consumes.
let mockSearchParams = new URLSearchParams();
jest.mock(
  "react-router-dom",
  () => ({
    useNavigate: () => jest.fn(),
    useSearchParams: () => [mockSearchParams, jest.fn()],
  }),
  { virtual: true },
);

global.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Framer Motion drives enter/exit animations off real frame timing, so page
// tests run on real timers and wait on the wall clock instead of jest timers.
const wait = async (ms = 0) => {
  await act(async () => {
    await sleep(ms);
  });
};

const mountedRoots = [];

function renderGame(initialEntry) {
  mockSearchParams = new URLSearchParams(initialEntry.split("?")[1] || "");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  act(() => {
    root.render(
      <AppSettingsProvider>
        <Game />
      </AppSettingsProvider>,
    );
  });
  const cell = (i) => container.querySelector(`[data-testid="cell-${i}"]`);
  // Marks render as SVG, so read the cell's accessible label instead of text.
  const markAt = (i) => {
    const label = cell(i)?.getAttribute("aria-label") || "";
    const value = label.split(",")[1]?.trim();
    return value && value !== "empty" ? value : null;
  };
  const stoneCount = () =>
    [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => markAt(i) !== null).length;
  const undoBtn = () => container.querySelector('[data-testid="undo-btn"]');
  const popup = () => container.querySelector('[data-testid="win-popup"]');
  const click = (el) =>
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  const playToWin = () => {
    click(cell(0));
    click(cell(3));
    click(cell(1));
    click(cell(4));
    click(cell(2)); // X wins on the top row
  };
  return {
    container,
    root,
    cell,
    markAt,
    stoneCount,
    undoBtn,
    popup,
    click,
    playToWin,
  };
}

beforeEach(() => {
  jest.spyOn(Math, "random").mockReturnValue(0);
  window.localStorage.clear();
});

afterEach(() => {
  // Unmount so the hook clears its clock/AI timers before the DOM goes away.
  while (mountedRoots.length) {
    const root = mountedRoots.pop();
    act(() => root.unmount());
  }
  jest.restoreAllMocks();
  document.body.innerHTML = "";
});

const undoDisabled = (el) =>
  el.disabled === true || el.getAttribute("disabled") !== null;

test("undo is disabled while the end-of-game popup is open and does not resurrect the round", async () => {
  const g = renderGame("/play?mode=local&symbol=X");
  g.playToWin();
  await wait(600);

  expect(g.popup()).not.toBeNull();
  expect(undoDisabled(g.undoBtn())).toBe(true);

  // Force a click anyway; the finished board must survive untouched.
  g.click(g.undoBtn());
  await wait(50);
  expect(g.markAt(0)).toBe("X");
  expect(g.markAt(2)).toBe("X");
  expect(g.popup()).not.toBeNull();
});

test("play again closes the popup and starts a clean round with undo available", async () => {
  const g = renderGame("/play?mode=local&symbol=X");
  g.playToWin();
  await wait(600);
  expect(g.popup()).not.toBeNull();

  const playAgain = g.container.querySelector('[data-testid="play-again-btn"]');
  g.click(playAgain);
  await wait(1200);

  expect(g.popup()).toBeNull();
  expect(g.stoneCount()).toBe(0);
  expect(undoDisabled(g.undoBtn())).toBe(true);

  // A move in the new round makes undo available again.
  g.click(g.cell(4));
  await wait(50);
  expect(g.markAt(4)).toBe("X");
  expect(undoDisabled(g.undoBtn())).toBe(false);
});

test("undoing in AI mode during the AI's think leaves the player to move and stops the AI reply", async () => {
  const g = renderGame("/play?mode=ai&difficulty=impossible&symbol=X");
  g.click(g.cell(4)); // human; the AI's reply is 380-700ms away
  expect(g.markAt(4)).toBe("X");

  // Undo before the AI timer fires.
  g.click(g.undoBtn());
  expect(g.markAt(4)).toBeNull();

  // Past every possible AI delay: the stale timer must not have landed a stone
  // and there must be nothing left to undo.
  await wait(900);
  expect(g.stoneCount()).toBe(0);
  expect(undoDisabled(g.undoBtn())).toBe(true);
});

test("after an undo the AI still takes its turn (thinking state is not stuck)", async () => {
  const g = renderGame("/play?mode=ai&difficulty=impossible&symbol=X");
  g.click(g.cell(4)); // human, then undo while the AI is thinking
  g.click(g.undoBtn());
  await wait(900);
  expect(g.stoneCount()).toBe(0);

  // New human move: the AI must reply, not stay frozen from the cancelled turn.
  g.click(g.cell(4));
  await wait(900);
  expect(g.stoneCount()).toBe(2);
  expect(g.markAt(4)).toBe("X");
});

test("when the human plays O, the AI opens the game", async () => {
  const g = renderGame("/play?mode=ai&difficulty=impossible&symbol=O");
  await wait(900);
  // The AI must not be stuck behind its "thinking" guard from the initial mount.
  expect(g.stoneCount()).toBe(1);
});
