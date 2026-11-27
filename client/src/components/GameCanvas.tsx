/**
 * Sunlit Paper Skies component contract: canvas-first game with a sparse, ink-navy flight-deck overlay.
 * React frames the game and Babylon owns the continuous world simulation.
 */
import { useEffect, useRef, useState } from "react";
import { Engine } from "@babylonjs/core/Engines/engine";
import { ArrowUp, Crosshair, Keyboard, Play, RotateCcw } from "lucide-react";
import { createGameScene, type GameHandle } from "@/game/scene";
import { assets } from "@/game/assets";
import {
  applyAudioSettings,
  playFlapSound,
  stopAudio,
  syncAmbientPlayback,
} from "@/game/audio";
import type { FlightState } from "@/game/GameWorld";
import CustomizationStudio from "./CustomizationStudio";
import {
  CUSTOMIZATION_DEFAULTS,
  type CustomizationSnapshot,
} from "../../../shared/customization";

const initialState: FlightState = { score: 0, best: 0, phase: "idle" };
const initialCustomization: CustomizationSnapshot = {
  settings: CUSTOMIZATION_DEFAULTS,
  assets: {},
};

export default function GameCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const startedRef = useRef(false);
  const gameHandleRef = useRef<GameHandle | null>(null);
  const [flight, setFlight] = useState<FlightState>(initialState);
  const [customization, setCustomization] = useState<CustomizationSnapshot>(initialCustomization);
  const customizationRef = useRef(customization);
  customizationRef.current = customization;
  const ambientAudioRef = useRef<HTMLAudioElement>(null);
  const flapAudioRef = useRef<HTMLAudioElement>(null);

  const ambientUrl = customization.assets.ambientAudio?.url ?? null;
  const flapUrl = customization.assets.flapAudio?.url ?? null;

  useEffect(() => {
    const onState = (event: Event) => {
      setFlight((event as CustomEvent<FlightState>).detail);
    };
    window.addEventListener("aeroflap:state", onState);
    return () => window.removeEventListener("aeroflap:state", onState);
  }, []);

  // Panel changes reach the live scene first; HUD-affecting effects below run after.
  // Applying is idempotent, so repeats of the same snapshot are cheap no-ops.
  useEffect(() => {
    gameHandleRef.current?.applyCustomization(customization);
  }, [customization]);

  // Volume/mute apply to both elements; muting silences any in-flight sound at once.
  useEffect(() => {
    applyAudioSettings(ambientAudioRef.current, customization.settings);
    applyAudioSettings(flapAudioRef.current, customization.settings);
    if (customization.settings.muted) {
      stopAudio(ambientAudioRef.current);
      stopAudio(flapAudioRef.current);
    }
  }, [customization.settings]);

  // Swapping or clearing a source stops the previous stream immediately,
  // even if it was mid-loop when the panel changed.
  useEffect(() => {
    const element = ambientAudioRef.current;
    return () => stopAudio(element);
  }, [ambientUrl]);
  useEffect(() => {
    const element = flapAudioRef.current;
    return () => stopAudio(element);
  }, [flapUrl]);

  // The ambient track loops only while a run is actively playing.
  useEffect(() => {
    syncAmbientPlayback(ambientAudioRef.current, {
      phase: flight.phase,
      muted: customization.settings.muted,
      hasSource: Boolean(ambientUrl),
    });
  }, [flight.phase, customization.settings.muted, ambientUrl]);

  useEffect(() => {
    const onFlap = () => {
      playFlapSound(flapAudioRef.current, {
        muted: customization.settings.muted,
        hasSource: Boolean(flapUrl),
      });
    };
    window.addEventListener("aeroflap:flap", onFlap);
    return () => window.removeEventListener("aeroflap:flap", onFlap);
  }, [customization.settings.muted, flapUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || startedRef.current) return;
    startedRef.current = true;
    const engine = new Engine(canvas, true, {
      preserveDrawingBuffer: true,
      stencil: true,
      adaptToDeviceRatio: true,
      alpha: true,
    });

    let handle: GameHandle | null = null;
    let active = true;
    createGameScene(engine, canvas).then((gameHandle) => {
      if (!active) {
        gameHandle.dispose();
        return;
      }
      handle = gameHandle;
      gameHandleRef.current = gameHandle;
      // The scene is created asynchronously; push whatever the panel currently
      // holds so the world never runs on a stale startup snapshot.
      gameHandle.applyCustomization(customizationRef.current);
      engine.runRenderLoop(() => gameHandle.scene.render());
      engine.resize();
      gameHandle.resize();
    });

    const onResize = () => {
      engine.resize();
      handle?.resize();
    };
    window.addEventListener("resize", onResize);

    return () => {
      active = false;
      gameHandleRef.current = null;
      window.removeEventListener("resize", onResize);
      stopAudio(ambientAudioRef.current);
      stopAudio(flapAudioRef.current);
      handle?.dispose();
      engine.dispose();
      startedRef.current = false;
    };
  }, []);

  const requestFlap = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    window.dispatchEvent(new Event("aeroflap:flap"));
  };

  const statusCopy =
    flight.phase === "idle"
      ? { eyebrow: "Flight path 01", title: "Clear the clouds.\nKeep the line.", action: "Launch flight" }
      : { eyebrow: "Flight log complete", title: "Air current lost.\nTry the line again.", action: "Fly again" };

  const hasImageBackground =
    customization.settings.backgroundMode === "image" &&
    Boolean(customization.assets.backgroundImage?.url);
  const hasVideoBackground =
    customization.settings.backgroundMode === "video" &&
    Boolean(customization.assets.backgroundVideo?.url);

  return (
    <main className="aeroflap-shell" aria-label="AeroFlap endless flying game">
      {hasImageBackground && (
        <div
          className="custom-media-background custom-image-background"
          style={{ backgroundImage: `url(${customization.assets.backgroundImage?.url})` }}
          aria-hidden="true"
        />
      )}
      {hasVideoBackground && (
        <video
          className="custom-media-background custom-video-background"
          src={customization.assets.backgroundVideo?.url}
          autoPlay
          loop
          muted
          playsInline
          aria-hidden="true"
        />
      )}
      <canvas
        ref={canvasRef}
        className="aeroflap-canvas"
        style={{ touchAction: "none" }}
        aria-label="AeroFlap game canvas. Tap, click, Space, or Arrow Up to lift the plane."
        tabIndex={0}
      />

      <section className="flight-overlay" aria-live="polite">
        <header className="flight-brand">
          <span className="brand-mark" aria-hidden="true"><img src={assets.wingMark} alt="" /></span>
          <div>
            <p className="brand-kicker">Endless aviation test</p>
            <h1>AeroFlap</h1>
          </div>
        </header>

        <aside className="instrument-rail" aria-label="Flight instruments">
          <div className="rail-chip">
            <Crosshair size={15} strokeWidth={2.3} aria-hidden="true" />
            <span>Route</span>
            <strong>01</strong>
          </div>
          <div className="rail-divider" />
          <div className="rail-score">
            <span>Best</span>
            <strong>{String(flight.best).padStart(2, "0")}</strong>
          </div>
        </aside>

        <div className="score-dial" aria-label={`Current score ${flight.score}`}>
          <span>Altitude cleared</span>
          <strong>{String(flight.score).padStart(2, "0")}</strong>
          <i />
        </div>

        {flight.phase !== "playing" && (
          <div className={`flight-prompt ${flight.phase === "gameover" ? "is-gameover" : ""}`}>
            <p className="prompt-eyebrow">{statusCopy.eyebrow}</p>
            <h2>{statusCopy.title.split("\n").map((line) => <span key={line}>{line}</span>)}</h2>
            {flight.phase === "gameover" && (
              <p className="run-summary">You cleared <strong>{flight.score}</strong> {flight.score === 1 ? "gate" : "gates"} this run.</p>
            )}
            <button data-aeroflap-control type="button" onClick={requestFlap} className="flight-action">
              {flight.phase === "idle" ? <Play size={16} fill="currentColor" aria-hidden="true" /> : <RotateCcw size={17} aria-hidden="true" />}
              <span>{statusCopy.action}</span>
            </button>
            <p className="control-hint">
              <Keyboard size={15} aria-hidden="true" /> <span>or tap anywhere to lift</span> <ArrowUp size={15} aria-hidden="true" />
            </p>
          </div>
        )}

        <footer className="flight-footer">
          <span>Tap · Click · Space</span>
          <span>—</span>
          <span>stay inside the skyway</span>
        </footer>
      </section>
      <audio ref={ambientAudioRef} src={ambientUrl ?? undefined} loop preload="metadata" />
      <audio ref={flapAudioRef} src={flapUrl ?? undefined} preload="auto" />
      <CustomizationStudio onChange={setCustomization} />
    </main>
  );
}
