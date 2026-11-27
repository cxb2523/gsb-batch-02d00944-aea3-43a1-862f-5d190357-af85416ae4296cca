# Liquid glass orb — lifecycle notes

The hero orb (`app/components/LiquidGlassOrb.tsx`) coordinates three
asynchronous actors that must never overlap:

1. the first-emission ("first glow") callback, which schedules a delayed
   material commit (`ENTRY_REFRACTION_DELAY_MS`);
2. the snap animation that moves the orb to its anchor (rAF frames);
3. repeat gestures (another swipe, a tap, a fast reverse drag) and unmount.

## State machine

`app/components/orbEntryLifecycle.ts` owns the mutual-exclusion rules and has
no React/DOM imports, so it is covered by deterministic unit tests:

- `scheduleEntry` is idempotent while a delay is pending — the first glow
  cannot restart or duplicate a running timer.
- `beginSnap` cancels any pending entry delay and bumps a monotonic
  generation token; the component's rAF loop validates every frame against
  `isSnapCurrent(token)`, so a snap replaced by a newer gesture stops at once.
- `finishSnap` re-arms the entry delay when the glow arrived mid-snap, so the
  material never gets stuck at the hold progress after a tap/reset.
- `dispose` clears the timer and makes every subsequent call inert, so
  nothing can fire after unmount.

## WebGL context loss / restore

The renderer listens on the orb canvas:

- `webglcontextlost` — `preventDefault()` is required so restore is allowed;
  the render loop stops, GPU handles are dropped, and the canvas/orb switch to
  `data-renderer="fallback"`, which reveals the CSS glass sphere instead of a
  blank canvas.
- `webglcontextrestored` — every texture, buffer and program is rebuilt from
  scratch and the loop resumes, replaying the latest renderer state so the orb
  reappears at its current progress.

`destroy()` releases the texture, buffer, program and shaders, disconnects
both observers and the visibility listener, and is idempotent. After destroy,
`setState`/`setReducedMotion` perform no GL work and schedule no frames.

## Debugging in a browser

With a live WebGL context the canvas exposes a handle (DevTools console):

```js
const canvas = document.querySelector("section button canvas");
canvas.__orbLifecycle.simulateContextLoss();    // forces webglcontextlost
canvas.__orbLifecycle.simulateContextRestore(); // forces webglcontextrestored
```

It wraps the `WEBGL_lose_context` extension; if the extension is unavailable
the handle is simply absent.

## Tests

- Unit (state machine, no browser): `npm test`
  (`node --test "app/**/*.test.ts"`).
- Real-browser lifecycle (gestures, context loss/restore, reduced motion,
  unmount): start the app, then run
  `node scripts/orb-lifecycle.cdp.mjs [baseUrl]`. The script launches its own
  isolated headless Chrome over the DevTools protocol. The Chrome profile is
  created under `C:\temp` by default because a virtualized workspace drive can
  make Chromium reject remote debugging as if it were the default data dir.
