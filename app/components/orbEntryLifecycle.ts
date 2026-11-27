// Entry lifecycle state machine for the liquid glass orb.
//
// The entry beat involves asynchronous actors that used to be able to step on
// each other:
//
//   1. the first-emission ("first glow") callback from the radiating field,
//      which schedules a delayed material commit (ENTRY_REFRACTION_DELAY_MS);
//   2. the snap animation that moves the orb to its anchor (rAF frames owned
//      by the component);
//   3. repeat gestures (another swipe, a tap, a fast reverse drag) and,
//      finally, component unmount.
//
// This module owns the mutual-exclusion rules so the component never has to
// reason about which timer is currently live:
//
//   - scheduleEntry is idempotent while an entry delay is pending, so the
//     first glow cannot restart or duplicate a running delay;
//   - beginSnap cancels any pending entry delay and bumps a monotonic
//     generation token; the component's own rAF loop checks isSnapCurrent()
//     on every frame, so a snap replaced by a newer gesture stops at once;
//   - finishSnap re-arms the entry delay when the glow arrived while the snap
//     was still animating, which keeps the material from getting stuck at the
//     hold progress after a tap/reset during the pending window;
//   - cancelEntry/cancelSnap/dispose clear the pending handle, and dispose
//     makes every subsequent call a no-op so nothing fires after unmount.
//
// The module deliberately has no React or DOM imports: timers are injected,
// which lets node:test exercise the whole state machine deterministically
// (see orbEntryLifecycle.test.ts).

export type EntryPhase = "resting" | "snap" | "delay" | "committed";

export type EntryTimers = {
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (handle: number) => void;
};

export type EntryLifecycleOptions = {
  delayMs: number;
  timers: EntryTimers;
  // Called when the delayed material commit finally wins the mutex.
  onCommitMaterial: () => void;
  // Called by finishSnap for a reset so the state machine returns to rest.
  onReset?: () => void;
};

export type EntryLifecycle = {
  readonly phase: () => EntryPhase;
  // First-glow callback / reduced-motion immediate entry entry point.
  scheduleEntry: () => void;
  // Open a snap generation, cancelling any pending entry delay. Returns the
  // generation token the component's rAF loop should validate against.
  beginSnap: () => number;
  // True while the supplied token still identifies the live gesture.
  isSnapCurrent: (token: number) => boolean;
  // Called by the component's own snap rAF when it reaches its last frame.
  finishSnap: (entered: boolean) => void;
  // Cancel the delayed material commit only (e.g. on pointer down).
  cancelEntry: () => void;
  // Invalidate the current snap generation without touching an entry delay.
  cancelSnap: () => void;
  // Tear everything down; the instance becomes permanently inert.
  dispose: () => void;
};

export function createEntryLifecycle({
  delayMs,
  timers,
  onCommitMaterial,
  onReset,
}: EntryLifecycleOptions): EntryLifecycle {
  let phase: EntryPhase = "resting";
  let generation = 0;
  let entryTimer: number | null = null;
  let entryWanted = false;
  let disposed = false;

  const clearEntryTimer = () => {
    if (entryTimer !== null) {
      timers.clearTimeout(entryTimer);
      entryTimer = null;
    }
  };

  const scheduleEntry = () => {
    if (disposed || phase === "committed" || entryTimer !== null) return;
    entryWanted = true;

    // A snap animation owns the gesture while it is running. Its final frame
    // re-evaluates the pending entry instead of letting the two overlap.
    if (phase === "snap") return;

    phase = "delay";
    const token = generation;
    entryTimer = timers.setTimeout(() => {
      entryTimer = null;
      // A later gesture (new snap, cancelEntry, dispose) invalidated this
      // delay; it must never touch React/renderer state.
      if (disposed || token !== generation) return;
      phase = "committed";
      entryWanted = false;
      onCommitMaterial();
    }, delayMs);
  };

  const beginSnap = () => {
    if (disposed) return generation;
    generation += 1;
    clearEntryTimer();
    phase = "snap";
    return generation;
  };

  const isSnapCurrent = (token: number) => !disposed && token === generation;

  const finishSnap = (entered: boolean) => {
    if (disposed) return;
    if (!entered) {
      generation += 1;
      clearEntryTimer();
      entryWanted = false;
      phase = "resting";
      onReset?.();
      return;
    }
    if (phase === "committed") return;
    phase = "resting";
    // The glow was reported while the snap was animating: honor it now that
    // the snap owns no more frames, preserving the delayed material beat.
    if (entryWanted) scheduleEntry();
  };

  const cancelEntry = () => {
    if (disposed) return;
    generation += 1;
    clearEntryTimer();
    entryWanted = false;
    if (phase === "delay") phase = "resting";
  };

  const cancelSnap = () => {
    if (disposed) return;
    generation += 1;
    if (phase === "snap") phase = "resting";
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    clearEntryTimer();
    entryWanted = false;
    phase = "resting";
  };

  return {
    phase: () => phase,
    scheduleEntry,
    beginSnap,
    isSnapCurrent,
    finishSnap,
    cancelEntry,
    cancelSnap,
    dispose,
  };
}
