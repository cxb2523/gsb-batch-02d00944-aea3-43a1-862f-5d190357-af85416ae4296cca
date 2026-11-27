# Change Trace
<!-- DYNAMIC FILE — updated by AI agents after each meaningful implementation sub-step -->
<!-- Newest entries first -->

## Entry Template
### 2026-11-24 — v2.0 Release (Steps 1–4 Completed)
- Implemented `BASE_MODE`/`MODES` registry, atomic spawners, story hook, opt-in lore card, and reversible responsive zoom floor (Step 1).
- Implemented Hero mode 3 inline-SVG buttons (Pit, Bush, Purple Hero), shared deterministic cooldown with refill-wipe animation and tweakable `cooldownScale: 0.75`, Havoc / Min Havoc HUD, and `VILLAGE SAVED!` end screen (Step 2).
- Embedded trained `[21, 64, 64, 5]` DQN RL bot (`RL_WEIGHTS_B64`) with step-level `no-op` key-release fix (Step 3).
- Verified 24/24 automated tests (10 legacy non-regression + 14 Hero/RL/cooldown checks) and synced repo + Drive documentation (Step 4).

```
### [TIMESTAMP] — <Change Title>
- **What Changed**: 
- **Why**: 
- **Affected Areas**: 
- **Related Commit**: 
- **Risks / Follow-ups**: 
```

---

### [2026-11-28] — Observable trap cooldown & 120 s multiplayer round countdown
- **What Changed**:
  - `src/sim/core.js` (SIM_VERSION `2.6.0-sim1` → `2.6.1-sim2`): added observable state `heroCooldownTotal`, `heroCooldownJustReady` (one-frame edge on the tick cooldown reaches 0), `roundTimeTotal`, `roundTimeRemaining`; all five are exposed in `getSnapshot()`. Round countdown accumulates purely from fixed 1/60 s ticks; reaching 0 ends the run with stop cause `timeout` and the world (cooldown + countdown) freezes. Rejected trap placements (cooldown active / illegal kind) never mutate cooldown fields. Added `MP_ROUND_SECONDS = 120` and `roundDurationSec` mode config; explicit `maxTicks` overrides derive a matching countdown so test boundaries also reach 0.
  - `src/sim/replay.js`: replay validation now accepts `multiplayer` mode and the `timeout` stop cause.
  - `src/template.html`: cooldown fill/aria-disabled/ready-flash and the new `#roundTag` countdown render exclusively from snapshot fields (no wall-clock estimation); ready flash uses a one-frame latch so the edge cannot be missed between animation frames; multiplayer start card, score bucket/tab, and end-of-round flavor wired in.
  - Restored missing `src/bridge/contract.js` (extracted from the previously inlined copy in `index.html`), fixing `scripts/build.js`, which had been failing with ENOENT.
  - Tests: new `tests/run_m5_s1_observable_timers.js` (9 tests: cooldown decrement, rejected-placement no-op, early-end freeze, timeout boundary, post-timeout freeze, snapshot contract, replay round-trip, UI cooldown, UI countdown); extended `tests/run_m3_s1_pure_sim.js` parity probe with the new snapshot fields (golden regenerated, bit-exact Node-vs-HTML parity retained).
- **Why**: Cooldown only advanced inside the simulation, so the UI could not reliably show remaining time; multiplayer needed an observable 120 s countdown ending with the "Survived the full 120 seconds!" timeout, with everything frozen after the run ends.
- **Affected Areas**: `src/sim/core.js`, `src/sim/replay.js`, `src/template.html`, `src/bridge/contract.js` (restored), `tests/`, rebuilt `index.html`, `docs/ai/decision-log.md`.
- **Risks / Follow-ups**: SIM_VERSION bump invalidates replays recorded under `2.6.0-sim1` by design (integrity check rejects them with a clear message); legacy M1/M2 Node suites remain red from a pre-M3 stale `update()` reference and were not in scope.



### [2026-07-08 02:50 IST] — Full repo audit: fixed CI and documentation drift
- **What Changed**: Replaced stub `.github/workflows/ci.yml` with a working Playwright smoke test; filled in TODO/TIMESTAMP placeholders in `.github/copilot-instructions.md` and `docs/ai/engineering-rules.md`; backfilled `docs/ai/decision-log.md` with 4 real decisions already referenced by `architecture.md`; backfilled `docs/ai/mistakes.md` with the CI failure and doc-drift findings; rewrote `docs/ai/testing-strategy.md` to describe the actual Playwright approach instead of a generic TODO stub.
- **Why**: User requested a full audit for discrepancies/misrepresentations across the repo (title, docs, everything) and asked for all CI errors to be fixed. Found and corrected 5 distinct sync/drift issues.
- **Affected Areas**: `.github/workflows/ci.yml`, `.github/copilot-instructions.md`, `docs/ai/engineering-rules.md`, `docs/ai/decision-log.md`, `docs/ai/mistakes.md`, `docs/ai/testing-strategy.md`
- **Related Commit**: See commit history on `main` around 2026-07-08 02:50 IST
- **Risks / Follow-ups**: Should verify the new CI workflow produces a green run on the next push; consider extending the Playwright smoke test to cover bush/pit/barrel collision scenarios in future CI runs, not just start/score/jump.
