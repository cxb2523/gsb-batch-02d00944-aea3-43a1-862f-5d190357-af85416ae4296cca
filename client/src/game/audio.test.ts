/**
 * Lifecycle tests for the AeroFlap media/audio helpers.
 * Uses a minimal AudioLike fake so the rules run in a node environment.
 */
import { describe, expect, it } from "vitest";
import {
  applyAudioSettings,
  playFlapSound,
  stopAudio,
  syncAmbientPlayback,
  type AudioLike,
} from "./audio";

function fakeAudio() {
  return {
    volume: 1,
    muted: false,
    currentTime: 4.2,
    paused: true,
    playCalls: 0,
    pauseCalls: 0,
    play() {
      this.playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.pauseCalls += 1;
      this.paused = true;
    },
  } satisfies AudioLike & { playCalls: number; pauseCalls: number };
}

describe("applyAudioSettings", () => {
  it("applies volume and mute to the element", () => {
    const audio = fakeAudio();
    applyAudioSettings(audio, { volume: 0.35, muted: true });
    expect(audio.volume).toBe(0.35);
    expect(audio.muted).toBe(true);
  });

  it("tolerates a missing element", () => {
    expect(() => applyAudioSettings(null, { volume: 1, muted: false })).not.toThrow();
  });
});

describe("stopAudio", () => {
  it("pauses immediately and rewinds so a swapped source cannot keep sounding", () => {
    const audio = fakeAudio();
    audio.paused = false;
    stopAudio(audio);
    expect(audio.pauseCalls).toBe(1);
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(0);
  });
});

describe("syncAmbientPlayback", () => {
  it("loops the ambient track only while playing, unmuted, and sourced", () => {
    const audio = fakeAudio();
    syncAmbientPlayback(audio, { phase: "playing", muted: false, hasSource: true });
    expect(audio.playCalls).toBe(1);
    expect(audio.pauseCalls).toBe(0);
  });

  it.each([
    { phase: "idle" as const, muted: false, hasSource: true },
    { phase: "gameover" as const, muted: false, hasSource: true },
    { phase: "playing" as const, muted: true, hasSource: true },
    { phase: "playing" as const, muted: false, hasSource: false },
  ])("pauses otherwise (%o)", (state) => {
    const audio = fakeAudio();
    syncAmbientPlayback(audio, state);
    expect(audio.playCalls).toBe(0);
    expect(audio.pauseCalls).toBe(1);
  });

  it("stops the loop when the run ends", () => {
    const audio = fakeAudio();
    syncAmbientPlayback(audio, { phase: "playing", muted: false, hasSource: true });
    syncAmbientPlayback(audio, { phase: "gameover", muted: false, hasSource: true });
    expect(audio.playCalls).toBe(1);
    expect(audio.pauseCalls).toBe(1);
    expect(audio.paused).toBe(true);
  });
});

describe("playFlapSound", () => {
  it("restarts and plays the lift sound when unmuted and sourced", () => {
    const audio = fakeAudio();
    playFlapSound(audio, { muted: false, hasSource: true });
    expect(audio.currentTime).toBe(0);
    expect(audio.playCalls).toBe(1);
  });

  it("stays silent when muted", () => {
    const audio = fakeAudio();
    playFlapSound(audio, { muted: true, hasSource: true });
    expect(audio.playCalls).toBe(0);
  });

  it("stays silent without a source", () => {
    const audio = fakeAudio();
    playFlapSound(audio, { muted: false, hasSource: false });
    expect(audio.playCalls).toBe(0);
  });
});
