// Real-browser lifecycle smoke test for the LiquidGlassOrb.
//
// Launches an isolated headless Chrome with an ephemeral DevTools port and a
// C:\Temp profile (the workspace temp dir is virtualized, which makes Chromium
// treat it as the default user-data dir and refuse debugging), then drives the
// production app over the raw Chrome DevTools Protocol with the `ws` package.
// Real CDP input events are used so pointer capture behaves as in production.
//
// Asserts:
//   1. mount in WebGL mode with no console/page errors;
//   2. swipe-up entry + first-glow material commit; repeated, reversed and tap
//      gestures never error or leave the orb in a half-entered state;
//   3. WEBGL_lose_context loss -> CSS fallback, restore -> rebuilt GL resuming
//      at the current progress with a live render loop;
//   4. unmount (navigation) / remount raise no errors;
//   5. prefers-reduced-motion renders bounded static frames, not a busy loop.
//
// Run: node scripts/orb-lifecycle.cdp.mjs [baseUrl]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";

const BASE = process.argv[2] ?? process.env.ORB_BASE_URL ?? "http://localhost:3100";
const CHROME = process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
// Must live outside the virtualized workspace drive or Chromium rejects
// remote debugging as if it were the default data directory.
const PROFILE_ROOT = process.env.ORB_PROFILE_ROOT ?? "C:\\temp";

const results = [];
const failures = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
  if (!condition) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs, intervalMs = 150) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
};

async function launchChrome() {
  const profile = mkdtempSync(join(PROFILE_ROOT, "orb-cdp-"));
  const chrome = spawn(CHROME, [
    "--headless=new",
    "--enable-unsafe-swiftshader",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--no-sandbox",
    "--disable-gpu-sandbox",
    "--window-size=1280,1000",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let stderr = "";
  const browserWsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DevTools did not start: ${stderr.slice(0, 300)}`)), 25000);
    chrome.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    chrome.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${stderr.slice(0, 300)}`)); });
  });

  // Discover the page target, then open a dedicated page-level WebSocket so
  // every command runs in the page session without Target.attachToTarget
  // (which the browser endpoint rejects over a direct connection).
  const httpBase = browserWsUrl.replace(/^ws/, "http").replace(/\/devtools\/.*$/, "");
  const targetsResponse = await fetch(`${httpBase}/json`);
  const targets = await targetsResponse.json();
  const pageTarget = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
  if (!pageTarget) throw new Error("No page target with a DevTools WebSocket.");

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  ws.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject, method } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        reject(new Error(`${method}: ${message.error.message}`));
      } else {
        resolve(message.result);
      }
    } else if (message.method) {
      (listeners.get(message.method) ?? []).forEach((fn) => fn(message.params, message.sessionId));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const on = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(fn);
  };

  return {
    profile,
    send,
    on,
    async close() {
      try { ws.close(); } catch { /* already closed */ }
      chrome.kill();
      await new Promise((resolve) => chrome.once("exit", resolve)).catch(() => {});
      // Chrome releases the profile directory a beat after exit.
      await sleep(300);
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

async function main() {
  const browser = await launchChrome();
  const send = browser.send;
  const pageErrors = [];
  browser.on("Runtime.exceptionThrown", (params) => {
    pageErrors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
  });
  browser.on("Runtime.consoleAPICalled", (params) => {
    if (params.type === "error" || params.type === "warning") {
      pageErrors.push(`console.${params.type}: ${params.args.map((a) => a.value ?? a.description ?? a.type).join(" ")}`);
    }
  });
  browser.on("Log.entryAdded", (params) => {
    // External image/network hosts can be unreachable in an isolated sandbox;
    // those 4xx/5xx resource failures are environmental, not orb lifecycle
    // errors. Surface everything else.
    if (params.entry.level === "error" && !/status of (4|5)\d\d/.test(params.entry.text)) {
      pageErrors.push(`log: ${params.entry.text}`);
    }
  });

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  const installDrawCounter = () => evaluate(`(() => {
    if (window.__drawCalls === undefined) {
      window.__drawCalls = 0;
      const originalDraw = WebGL2RenderingContext.prototype.drawArrays;
      WebGL2RenderingContext.prototype.drawArrays = function(...args) {
        window.__drawCalls += 1;
        return originalDraw.apply(this, args);
      };
    }
  })()`);
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(`Page exception: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    }
    return result.result.value;
  };
  const navigate = async (url) => {
    await send("Page.navigate", { url });
    await sleep(1200);
    await installDrawCounter();
  };

  const orbState = () => evaluate(`(() => {
    const button = document.querySelector('section[aria-label="Interactive liquid glass orb hero"] button');
    const canvas = button.querySelector('canvas');
    return {
      sectionState: button.closest('section').dataset.state,
      renderer: button.dataset.renderer,
      materialProgress: button.dataset.materialProgress,
      canvasReady: canvas.dataset.ready,
      hasDebugHandle: Boolean(canvas.__orbLifecycle),
    };
  })()`);

  // The WebGL renderer is created in a layout effect after hydration; poll
  // instead of assuming it is ready on the first post-navigation frame.
  const waitForRenderer = async (timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await orbState();
      if (state.renderer === "webgl" || state.renderer === "fallback") return state;
      await sleep(150);
    }
    return orbState();
  };

  const dispatchSwipe = async (direction, { steps = 12, distance = 320 } = {}) => {
    const center = await evaluate(`(() => {
      const rect = document.querySelector('section button').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    const sign = direction === "up" ? -1 : 1;
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: center.x, y: center.y, button: "left", clickCount: 1 });
    for (let step = 1; step <= steps; step += 1) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved", x: center.x, y: center.y + sign * distance * (step / steps), buttons: 1,
      });
    }
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: center.x, y: center.y + sign * distance, button: "left", clickCount: 1,
    });
  };

  try {
    // 1. initial mount
    await navigate(`${BASE}/`);
    let state = await waitForRenderer();
    check("mounts in WebGL mode", state.renderer === "webgl", `renderer=${state.renderer}`);
    check("canvas is ready and marked", state.canvasReady === "true", `ready=${state.canvasReady}`);
    check("debug lifecycle handle exposed", state.hasDebugHandle === true);
    check("starts in resting state", state.sectionState === "resting", state.sectionState);
    check("no page errors on load", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));

    // 2. gesture lifecycle
    await dispatchSwipe("up");
    // Wait for the snap (820ms) plus the first-glow material delay (500ms).
    const entered = await waitFor(
      async () => (await orbState()).sectionState === "entered",
      5000,
    );
    check("swipe-up enters the hero", entered, (await orbState()).sectionState);
    const committed = await waitFor(
      async () => Number((await orbState()).materialProgress) >= 0.999,
      4000,
    );
    state = await orbState();
    check("first-glow material commit reaches progress 1", committed,
      `material=${state.materialProgress}`);

    await dispatchSwipe("down", { distance: 360 });
    const reset = await waitFor(async () => (await orbState()).sectionState === "resting", 4000);
    check("swipe-down resets to rest", reset, (await orbState()).sectionState);

    await dispatchSwipe("up", { steps: 4, distance: 300 });
    await sleep(120);
    await dispatchSwipe("up", { steps: 4, distance: 300 });
    const reentered = await waitFor(async () => (await orbState()).sectionState === "entered", 5000);
    check("repeated rapid swipes converge to entered", reentered, (await orbState()).sectionState);

    const center = await evaluate(`(() => {
      const rect = document.querySelector('section button').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: center.x, y: center.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: center.x, y: center.y, button: "left", clickCount: 1 });
    await sleep(900);
    state = await orbState();
    check("tap while entered stays entered", state.sectionState === "entered", state.sectionState);
    check("no errors after gesture stress", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));

    // 3. context loss / restore
    const progressAtLoss = Number((await orbState()).materialProgress);
    const lossResult = await evaluate(`(() => {
      const handle = document.querySelector('section button canvas').__orbLifecycle;
      if (!handle || !handle.simulateContextLoss) return 'no-extension';
      handle.simulateContextLoss();
      return 'triggered';
    })()`);
    check("WEBGL_lose_context extension available", lossResult === "triggered", lossResult);
    await sleep(600);
    state = await orbState();
    check("context loss switches to fallback appearance",
      state.renderer === "fallback" && state.canvasReady === "fallback",
      `renderer=${state.renderer} ready=${state.canvasReady}`);

    await evaluate(`document.querySelector('section button canvas').__orbLifecycle.simulateContextRestore()`);
    await sleep(1500);
    state = await orbState();
    check("context restore rebuilds WebGL renderer",
      state.renderer === "webgl" && state.canvasReady === "true",
      `renderer=${state.renderer} ready=${state.canvasReady}`);
    check("restore resumes near the previous progress",
      Math.abs(Number(state.materialProgress) - progressAtLoss) < 0.02,
      `before=${progressAtLoss} after=${state.materialProgress}`);
    const drawsAfterRestore = await evaluate("window.__drawCalls");
    await sleep(500);
    const drawsLater = await evaluate("window.__drawCalls");
    check("render loop resumes after restore", drawsLater > drawsAfterRestore, `${drawsAfterRestore} -> ${drawsLater}`);
    check("no errors across loss/restore", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));

    // 4. unmount / remount
    await navigate(`${BASE}/orbs`);
    await sleep(600);
    await navigate(`${BASE}/`);
    state = await waitForRenderer();
    check("remounts cleanly after unmount", state.renderer === "webgl" && state.sectionState === "resting",
      `renderer=${state.renderer} state=${state.sectionState}`);
    check("no errors across unmount/remount", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));

    // 5. reduced motion
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await navigate(`${BASE}/`);
    state = await waitForRenderer();
    await sleep(800);
    const drawsBefore = await evaluate("window.__drawCalls");
    await sleep(1500);
    const drawsAfter = await evaluate("window.__drawCalls");
    state = await orbState();
    check("reduced-motion still mounts WebGL", state.renderer === "webgl", state.renderer);
    check("reduced-motion renders a static frame (no busy loop)", drawsAfter - drawsBefore <= 1,
      `${drawsBefore} -> ${drawsAfter}`);
    await dispatchSwipe("up");
    const rmEntered = await waitFor(async () => (await orbState()).sectionState === "entered", 4000);
    check("reduced-motion swipe still enters", rmEntered, (await orbState()).sectionState);
    // Let the one-time static renders for the snap and material commits drain
    // before measuring quiescence; reduced motion must then draw nothing more.
    await sleep(1200);
    const quietBefore = await evaluate("window.__drawCalls");
    await sleep(1200);
    const quietAfter = await evaluate("window.__drawCalls");
    check("reduced-motion goes quiet after state settles", quietAfter - quietBefore <= 1,
      `${quietBefore} -> ${quietAfter}`);
    check("no errors under reduced motion", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));
  } finally {
    await send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
    await browser.close();
  }

  console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
  if (failures.length) {
    console.error("\nFAILURES:\n" + failures.map((failure) => `  - ${failure}`).join("\n"));
    process.exit(1);
  }
  console.log("All orb lifecycle checks passed.");
}

main().catch((error) => {
  console.error("Harness error:", error);
  process.exit(2);
});
