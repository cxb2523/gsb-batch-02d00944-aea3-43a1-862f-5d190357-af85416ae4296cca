# Viewport sync end-to-end checks

Browser-level verification that every view derived from object placement follows the
**composite position** — base transform + simulation displacement + hierarchical explosion
offset — which `DecoderViewport.stepSimulation()` writes into each part's
`position`/`rotation`/`scale`.

Covered behaviour:

- selection outline, relationship line endpoints and DOF focus track exploded / parameter-driven /
  time-seeked composite positions while playback is paused;
- relationship tubes rebuild only when an endpoint actually drifts (stationary frames are no-ops);
- section clipping never affects relationship endpoints (tubes keep their own unclipped material);
- `loadProject()` disposes overlay geometry/materials, clears the outline selection, drops stale
  selection ids, and rebuilds against the new object graph;
- paused explosion slider changes keep rendering through damping convergence.

## Running

```sh
npm run test:e2e                 # SwiftShader (no post-processing passes)
GL_BACKEND=d3d11 npm run test:e2e   # hardware ANGLE: also exercises OutlinePass and BokehPass
```

`run-e2e.mjs` starts the throwaway Vite harness in `harness/`, runs the Playwright spec
(`viewport-sync.test.mjs`) against it, and tears the server down. Requires
`npx playwright install chromium` once. Nothing in this directory is bundled into the app.
