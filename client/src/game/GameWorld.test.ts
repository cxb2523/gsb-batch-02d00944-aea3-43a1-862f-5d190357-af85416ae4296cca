/**
 * GameWorld media-lifecycle tests, run headless against Babylon's NullEngine.
 *
 * Covers the contract between the customization panel and the live scene:
 * - custom plane art is created once per URL, released when the slot clears;
 * - background mode switches hide/show the built-in sky without stacking;
 * - restarting after a crash reuses the latest panel settings, not a stale snapshot.
 */
import { beforeAll, describe, expect, it } from "vitest";

// --- Minimal browser globals required by GameWorld (node environment) -------
class TestCustomEvent<T> extends Event {
  readonly detail: T;
  constructor(type: string, init?: { detail?: T }) {
    super(type);
    this.detail = init?.detail as T;
  }
}

beforeAll(() => {
  const target = new EventTarget() as EventTarget & Record<string, unknown>;
  target.location = { search: "" };
  const store = new Map<string, string>();
  target.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  (globalThis as Record<string, unknown>).window = target;
  if (typeof globalThis.CustomEvent === "undefined") {
    (globalThis as Record<string, unknown>).CustomEvent = TestCustomEvent;
  }
});

import { NullEngine } from "@babylonjs/core/Engines/nullEngine";
import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Scene } from "@babylonjs/core/scene";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import { GameWorld } from "./GameWorld";
import {
  CUSTOMIZATION_DEFAULTS,
  type CustomizationAssetSlot,
  type CustomizationSettings,
  type CustomizationSnapshot,
} from "../../../shared/customization";

type WorldInternals = {
  player: Mesh;
  background: Mesh;
  customPlaneArt: Mesh | null;
  gates: Array<{ gapSize: number }>;
  paceMultiplier: number;
  phase: string;
  flap: () => void;
  crash: () => void;
};

function createWorld() {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const camera = new FreeCamera("test-camera", new Vector3(0, 0, -10), scene);
  const canvas = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as HTMLCanvasElement;
  const world = new GameWorld(scene, canvas, camera);
  return { engine, scene, world, internals: world as unknown as WorldInternals };
}

function asset(slot: CustomizationAssetSlot, url: string) {
  return { slot, url, fileName: `${slot}-file`, mimeType: "application/octet-stream" };
}

function snapshot(
  settings: Partial<CustomizationSettings> = {},
  assets: CustomizationSnapshot["assets"] = {},
): CustomizationSnapshot {
  return { settings: { ...CUSTOMIZATION_DEFAULTS, ...settings }, assets };
}

const PLANE_URL = "data:image/png;base64,cGxhbmU=";

describe("custom plane art lifecycle", () => {
  it("creates the art once, reuses it for the same URL, and releases it when cleared", () => {
    const { scene, world, internals } = createWorld();

    world.applyCustomization(snapshot({}, { planeImage: asset("planeImage", PLANE_URL) }));
    const art = internals.customPlaneArt;
    expect(art).not.toBeNull();
    expect(internals.player.isVisible).toBe(false);

    // Re-applying the same URL must not recreate mesh or material.
    world.applyCustomization(snapshot({}, { planeImage: asset("planeImage", PLANE_URL) }));
    expect(internals.customPlaneArt).toBe(art);

    // Clearing the slot disposes the mesh/material and restores the fallback plane.
    world.applyCustomization(snapshot());
    expect(internals.customPlaneArt).toBeNull();
    expect(art?.isDisposed()).toBe(true);
    expect(internals.player.isVisible).toBe(true);
    expect(scene.materials.some((material) => material.name === "custom-plane-art")).toBe(false);

    world.dispose();
  });

  it("replaces art and releases the old material when the URL changes", () => {
    const { scene, world, internals } = createWorld();

    world.applyCustomization(snapshot({}, { planeImage: asset("planeImage", PLANE_URL) }));
    const first = internals.customPlaneArt;
    world.applyCustomization(
      snapshot({}, { planeImage: asset("planeImage", "data:image/png;base64,b3RoZXI=") }),
    );

    expect(internals.customPlaneArt).not.toBe(first);
    expect(first?.isDisposed()).toBe(true);
    expect(
      scene.materials.filter((material) => material.name === "custom-plane-art"),
    ).toHaveLength(1);

    world.dispose();
  });
});

describe("background mode lifecycle", () => {
  it("hides the built-in sky while a custom background is active and restores it on default", () => {
    const { scene, world, internals } = createWorld();

    world.applyCustomization(
      snapshot(
        { backgroundMode: "image" },
        { backgroundImage: asset("backgroundImage", "data:image/png;base64,c2t5") },
      ),
    );
    expect(internals.background.isVisible).toBe(false);
    expect(scene.clearColor.a).toBe(0);

    world.applyCustomization(snapshot());
    expect(internals.background.isVisible).toBe(true);
    expect(scene.clearColor.a).toBe(1);

    world.dispose();
  });

  it("keeps the default sky when the mode requests media that is not uploaded", () => {
    const { scene, world, internals } = createWorld();

    world.applyCustomization(snapshot({ backgroundMode: "video" }));
    expect(internals.background.isVisible).toBe(true);
    expect(scene.clearColor.a).toBe(1);

    world.dispose();
  });
});

describe("restart after gameover", () => {
  it("uses the latest panel settings and keeps custom media consistent", () => {
    const { scene, world, internals } = createWorld();

    world.applyCustomization(snapshot({}, { planeImage: asset("planeImage", PLANE_URL) }));
    internals.flap(); // idle -> playing
    internals.crash(); // playing -> gameover
    expect(internals.phase).toBe("gameover");

    // The player keeps tuning on the settlement screen.
    world.applyCustomization(
      snapshot(
        { gateOpening: 1.2, pace: 1.3 },
        { planeImage: asset("planeImage", PLANE_URL) },
      ),
    );

    const materialsBefore = scene.materials.length;
    internals.flap(); // restart

    expect(internals.phase).toBe("playing");
    expect(internals.paceMultiplier).toBe(1.3);
    // The first gate of the new run reflects the latest gate-opening setting.
    expect(internals.gates[0].gapSize).toBeCloseTo(7.65 * 1.2);
    // Custom plane art survives the restart; the fallback stays hidden.
    expect(internals.customPlaneArt).not.toBeNull();
    expect(internals.player.isVisible).toBe(false);
    // Old gate materials were released, so the scene does not accumulate them.
    expect(scene.materials.length).toBe(materialsBefore);

    world.dispose();
  });

  it("drops custom art on restart when the slot was cleared during gameover", () => {
    const { world, internals } = createWorld();

    world.applyCustomization(snapshot({}, { planeImage: asset("planeImage", PLANE_URL) }));
    internals.flap();
    internals.crash();

    world.applyCustomization(snapshot()); // back to defaults on the settlement screen
    internals.flap();

    expect(internals.customPlaneArt).toBeNull();
    expect(internals.player.isVisible).toBe(true);
    expect(internals.gates[0].gapSize).toBeCloseTo(7.65);

    world.dispose();
  });
});
