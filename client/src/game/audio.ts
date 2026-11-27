/**
 * Audio lifecycle helpers for AeroFlap.
 *
 * These functions are the single source of truth for how custom audio behaves:
 * - the ambient track loops only while the flight phase is "playing";
 * - muting or swapping a source stops the old playback immediately;
 * - the lift (flap) sound only plays when unmuted and a source exists.
 *
 * They operate on a minimal `AudioLike` interface so the lifecycle can be
 * unit-tested without a DOM, and GameCanvas wires real <audio> elements to them.
 */
import type { FlightPhase } from "./GameWorld";

export type AudioSettingsLike = {
  volume: number;
  muted: boolean;
};

export interface AudioLike {
  volume: number;
  muted: boolean;
  currentTime: number;
  paused: boolean;
  play(): Promise<void> | void;
  pause(): void;
}

/** Applies master volume/mute to an element. Does not start or stop playback. */
export function applyAudioSettings(audio: AudioLike | null, settings: AudioSettingsLike) {
  if (!audio) return;
  audio.volume = settings.volume;
  audio.muted = settings.muted;
}

/** Hard-stops an element so a replaced or cleared source can never keep sounding. */
export function stopAudio(audio: AudioLike | null) {
  if (!audio) return;
  audio.pause();
  try {
    audio.currentTime = 0;
  } catch {
    // Some streams disallow seeking; pausing is still enough to silence them.
  }
}

/**
 * Drives the ambient loop from the flight phase.
 * The track only sounds while a run is actively playing, unmuted, and sourced.
 */
export function syncAmbientPlayback(
  audio: AudioLike | null,
  state: { phase: FlightPhase; muted: boolean; hasSource: boolean },
) {
  if (!audio) return;
  if (state.phase === "playing" && !state.muted && state.hasSource) {
    void Promise.resolve(audio.play()).catch(() => undefined);
  } else {
    audio.pause();
  }
}

/** Plays the lift sound from the start, respecting mute and source availability. */
export function playFlapSound(
  audio: AudioLike | null,
  state: { muted: boolean; hasSource: boolean },
) {
  if (!audio || state.muted || !state.hasSource) return;
  try {
    audio.currentTime = 0;
  } catch {
    // Seeking is best-effort; playback still restarts from the current offset.
  }
  void Promise.resolve(audio.play()).catch(() => undefined);
}
