import type { DitheringMode } from '@/webgl/utils/ordered-ditherers'

/**
 * Synchronization gate between the ordered-dither matrix texture lifecycle and
 * the imperative capture actions (PNG export / WebM recording).
 *
 * A mode transition starts synchronously when the mode commit happens
 * (`beginMatrixSwitch`). It stays pending until the effect composer has
 * rendered at least one frame with the new uniform state
 * (`notifyMatrixFrame`), which is also the frame in which three.js uploads the
 * freshly built matrix texture to the GPU. Capture actions call
 * `waitForMatrixReady` and, while a switch is pending, wait for the next
 * rendered frame instead of sampling a stale / disposed / mismatched texture.
 *
 * The app mounts a single canvas with a single DitheringEffect, so module
 * level state is sufficient and mirrors the existing module-level singletons.
 */

let pendingMode: DitheringMode | null = null

/** Mark a mode transition as in progress (called synchronously at commit). */
export function beginMatrixSwitch(mode: DitheringMode): void {
  pendingMode = mode
}

/** Resolve the pending transition after the composer has rendered a frame. */
export function notifyMatrixFrame(): void {
  pendingMode = null
}

/** Mode whose texture state is still awaiting its first rendered frame, if any. */
export function getPendingMatrixMode(): DitheringMode | null {
  return pendingMode
}

/** Whether the latest mode switch is still waiting for its first rendered frame. */
export function isMatrixSwitchPending(): boolean {
  return pendingMode !== null
}

/**
 * Resolve once the matrix texture state for the current mode has been
 * committed to a rendered frame. If no switch is pending this resolves on the
 * current microtask; otherwise it keeps waiting across animation frames until
 * the post-processing loop confirms the transition was rendered.
 */
export function waitForMatrixReady(): Promise<void> {
  if (pendingMode === null) return Promise.resolve()

  return new Promise((resolve) => {
    const check = () => {
      if (pendingMode === null) {
        resolve()
        return
      }
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })
}
