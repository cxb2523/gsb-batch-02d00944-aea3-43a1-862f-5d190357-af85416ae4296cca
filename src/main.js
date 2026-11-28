// TIDELINE — bootstrap, game loop, state machine wiring and input routing.

import * as THREE from "three";
import { CONFIG } from "./data/config.js";
import { LOCATION_BY_ID } from "./data/locationData.js";
import { S, events, machine, Phase, isGameplayPhase, MAP_OPEN_PHASES } from "./state/gameState.js";
import { loadGame, saveGame, resetSave } from "./state/saveLoad.js";
import { audio } from "./audio/audioManager.js";
import { createCore } from "./core/scene.js";
import { GameClock } from "./core/time.js";
import { CameraRig } from "./core/cameraRig.js";
import { WaterSurface } from "./world/water.js";
import { SkySystem } from "./world/sky.js";
import { EnvironmentManager } from "./world/environment.js";
import { Effects } from "./world/effects.js";
import { CastingSystem } from "./gameplay/casting.js";
import { Bobber } from "./gameplay/bobber.js";
import { BiteSystem } from "./gameplay/biteSystem.js";
import { ReelFight } from "./gameplay/reelMinigame.js";
import * as economy from "./economy/economy.js";
import { HUD } from "./ui/hud.js";
import { Screens } from "./ui/screens.js";
import { ShopUI } from "./ui/shop.js";
import { JournalUI } from "./ui/journal.js";
import { MapUI } from "./ui/map.js";
import { CatchCard } from "./ui/catchCard.js";
import { lerp, randRange, projectToScreen } from "./utils/utils.js";

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

// Input hold state lives up here because clearCast() runs during boot and at
// every cast boundary; the input handlers further down mutate these.
let inputHeld = false;
let waitingHoldT = 0;
let spaceHeld = false;

loadGame();

const container = document.getElementById("canvas-wrap");
const core = createCore(container);
const { renderer, scene, camera } = core;

const gclock = new GameClock(S.world.hour);
const rig = new CameraRig(camera);
const water = new WaterSurface(scene, S.settings.quality);
const sky = new SkySystem(scene, renderer, core.sunLight, core.hemiLight, core.ambient, water);
const env = new EnvironmentManager(scene);
const effects = new Effects(scene);
const casting = new CastingSystem(scene);
const bobber = new Bobber(scene, effects);
const bite = new BiteSystem(
  () => ({
    location: currentLoc(),
    hours: gclock.hours,
    weather: S.world.weather,
    bait: economy.getStats().bait,
  }),
  bobber
);
const fight = new ReelFight(scene, effects, audio);

const hud = new HUD();
const catchCard = new CatchCard();
const shopUI = new ShopUI(() => machine.set(Phase.IDLE));
const journalUI = new JournalUI(() => machine.set(Phase.IDLE));
const mapUI = new MapUI(
  () => closeMap(),
  (locId) => {
    // travelling always lands in a clean idle state at the new spot
    mapReturnPhase = null;
    travelTo(locId);
    machine.set(Phase.IDLE);
  }
);
const screens = new Screens({
  onPlay: () => machine.set(Phase.IDLE),
  onResume: () => setPaused(false),
  onQuitToMenu: () => {
    saveGame();
    setPaused(false);
    machine.set(Phase.MENU);
    hud.toast("Progress saved", "success");
  },
  onResetSave: () => {
    resetSave();
    applySettings();
    travelTo(S.world.current, true);
    gclock.hours = S.world.hour;
    screens.showMenu(false);
    if (machine.current !== Phase.MENU) machine.set(Phase.MENU);
    hud.refreshAll();
    hud.toast("Save erased — fresh logbook ready", "warn");
  },
  onQualityChange: (q) => {
    core.setQuality(q);
    water.setQuality(q);
    saveGame();
  },
});

const currentLoc = () => LOCATION_BY_ID[S.world.current] ?? LOCATION_BY_ID.lake;

function applySettings() {
  audio.setVolume(S.settings.volume);
  audio.setMuted(S.settings.muted);
  core.setQuality(S.settings.quality);
  water.setQuality(S.settings.quality);
}

function travelTo(locId, silent = false) {
  const loc = LOCATION_BY_ID[locId] ?? LOCATION_BY_ID.lake;
  S.world.current = loc.id;
  clearCast();
  env.load(loc);
  casting.attachTo(env.playerSpot);
  rig.setAnchor(env.playerSpot);
  water.setParams(loc.water);
  effects.setLocationAmbient(loc);
  audio.setAmbience(loc.ambience, gclock.segment);
  hud.updateLocation();
  hud.setZone(null);
  events.emit("location", { id: loc.id });
  if (!silent) {
    saveGame();
    hud.toast(`Now fishing: ${loc.name}`);
  }
}

/**
 * Cancels whatever the current cast is doing: the bite wait / hook window,
 * the bobber (flight, float or retrieve), the fight, and the line target.
 * Every state boundary (travel, menu, screen switch, new cast) goes through
 * here so no wait timer, depth zone or rolled fish can leak into the next one.
 */
function clearCast() {
  bite.cancel();
  bobber.hide();
  if (fight.active) fight.end();
  casting.cancelCharge();
  casting.setBend(0);
  casting.setLineTension(0);
  casting.setLineTarget(null);
  inputHeld = false;
  spaceHeld = false;
  waitingHoldT = 0;
}

// ---------------------------------------------------------------------------
// pause (an overlay flag, not a phase — resuming never re-enters a phase)
// ---------------------------------------------------------------------------

let paused = false;
/** True while the Map (travel screen) overlay is up. */
let mapOpen = false;
/** Phase to return to when the map is closed without travelling. */
let mapReturnPhase = null;

/**
 * Single source of truth for whether fishing clocks are frozen. They freeze
 * while the Esc pause overlay is up and while the Map (travel screen) is open;
 * everything that changes either condition calls this.
 */
function syncFreeze() {
  const frozen = paused || mapOpen;
  bobber.setPaused(frozen);
  bite.setPaused(frozen);
  fight.setPaused(frozen);
  casting.setPaused(frozen);
}

function setPaused(on) {
  if (on && !isGameplayPhase(machine.current)) return;
  paused = on;
  if (on) {
    fight.setReeling(false);
  }
  // A pause overlay always releases held input and resets the retrieve hold so
  // neither a click that dismissed the overlay nor a stale hold leaks into the
  // first resumed frame.
  inputHeld = false;
  spaceHeld = false;
  waitingHoldT = 0;
  syncFreeze();
  if (on) {
    screens.showPause();
    saveGame();
  } else {
    screens.hideAll();
  }
}

// ---------------------------------------------------------------------------
// state machine
// ---------------------------------------------------------------------------

machine.register(Phase.MENU, {
  enter() {
    // leaving gameplay always ends any cast and releases the pause freeze
    setPaused(false);
    clearCast();
    hud.hide();
    rig.setMode("menu");
    screens.showMenu(S.stats.catches > 0 || S.profile.money !== CONFIG.economy.startMoney || S.profile.level > 1);
  },
});

machine.register(Phase.IDLE, {
  enter() {
    setPaused(false);
    screens.hideAll();
    shopUI.close();
    journalUI.close();
    mapUI.close();
    clearCast();
    rig.setMode("play");
    rig.setFocus(null);
    hud.show();
    hud.setClock(gclock.hours, gclock.segment);
  },
});

machine.register(Phase.CHARGING, {
  enter() {
    casting.beginCharge();
    hud.showPower(true);
  },
  exit() {
    hud.showPower(false);
    rig.setFovPulse(0);
  },
});

machine.register(Phase.FLYING, {
  enter() {
    S.stats.casts += 1;
    audio.play("whoosh");
  },
});

machine.register(Phase.WAITING, {});

machine.register(Phase.BITE, {});

machine.register(Phase.REELING, {
  enter({ fish }) {
    bobber.hide();
    hud.showReel(true, fish);
    fight.start(fish, lastBobberPos.clone(), env.playerSpot, economy.getStats());
    fight.setReeling(inputHeld);
    rig.setFocus(fight.fishPoint);
    audio.play("hook");
  },
  exit() {
    rig.setFocus(null);
    casting.setBend(0);
    casting.setLineTension(0);
    hud.showReel(false);
  },
});

machine.register(Phase.CATCH, {});

machine.register(Phase.RETRIEVING, {
  enter() {
    bite.cancel();
    bobber.startRetrieve();
  },
});

machine.register(Phase.SHOP, {
  enter(data) {
    shopUI.open(data?.tab ?? "rods");
  },
  exit() {
    shopUI.close();
  },
});

machine.register(Phase.JOURNAL, {
  enter() {
    journalUI.open();
  },
  exit() {
    journalUI.close();
  },
});

machine.register(Phase.MAP, {
  enter() {
    // The map is the travel screen, so it may be opened on top of a live cast.
    // Freeze every fishing clock while it is up and remember where to return
    // to: closing it just unfreezes (the cast carries on from where it was),
    // while travelling cancels the old cast in travelTo().
    mapReturnPhase = isGameplayPhase(machine.prev) ? machine.prev : Phase.IDLE;
    mapOpen = true;
    syncFreeze();
    mapUI.open();
  },
  exit() {
    mapUI.close();
    mapOpen = false;
    syncFreeze();
  },
});

/** Close the map and return to the phase that opened it (IDLE by default). */
function closeMap() {
  const back = mapReturnPhase && machine.is(Phase.MAP) ? mapReturnPhase : Phase.IDLE;
  mapReturnPhase = null;
  machine.set(back);
}

// ---------------------------------------------------------------------------
// gameplay event wiring
// ---------------------------------------------------------------------------

const lastBobberPos = new THREE.Vector3();

events.on("bobber:landed", ({ distance, zone }) => {
  audio.play("splash", { strength: 0.9 });
  hud.setZone(`${CONFIG.zones.labels[zone]} waters · ${Math.round(distance)}m out`);
  bite.begin(zone);
  machine.set(Phase.WAITING);
});

events.on("bobber:retrieved", () => {
  machine.set(Phase.IDLE);
});

events.on("bite:nibble", () => {
  audio.play("plip");
  effects.ripple(bobber.pos, 1.5, 0.8);
});

events.on("bite:start", () => {
  lastBobberPos.copy(bobber.pos);
  audio.play("bite");
  hud.shake();
  rig.addShake(0.3);
  effects.splash(bobber.pos, 0.7);
  effects.ripple(bobber.pos, 2.2, 0.9);
  machine.set(Phase.BITE);
});

events.on("bite:missed", () => {
  hud.toast("Too slow — it spat the hook...", "warn");
  audio.play("escape");
  machine.set(Phase.WAITING);
});

events.on("bite:hooked", ({ fish }) => {
  lastBobberPos.copy(bobber.pos);
  machine.set(Phase.REELING, { fish });
});

events.on("fight:update", (data) => {
  hud.updateFight(data);
  casting.setLineTension(data.tension / 100);
  casting.setBend(0.25 + (data.tension / 100) * 0.75);
  if (data.surge === "active") rig.addShake(0.018);
});

events.on("fight:snap", () => {
  S.stats.snaps += 1;
  audio.play("snap");
  hud.shake();
  rig.addShake(0.5);
  hud.toast("SNAP! The line broke — it got away.", "warn");
  machine.set(Phase.IDLE);
});

events.on("fight:escape", ({ reason }) => {
  audio.play("escape");
  hud.toast(reason, "warn");
  machine.set(Phase.IDLE);
});

events.on("fight:landed", ({ fish }) => {
  const result = economy.registerCatch(fish);
  rig.addShake(0.25);
  machine.set(Phase.CATCH);
  catchCard.show(fish, result, () => machine.set(Phase.IDLE));
});

events.on("gear", () => {
  casting.castMult = economy.getStats().castMult;
});
casting.castMult = economy.getStats().castMult;

// ---------------------------------------------------------------------------
// input
// ---------------------------------------------------------------------------

function pressDown() {
  if (paused) return;
  audio.init();
  switch (machine.current) {
    case Phase.IDLE:
      machine.set(Phase.CHARGING);
      break;
    case Phase.BITE:
      bite.hookAttempt();
      break;
    case Phase.REELING:
      fight.setReeling(true);
      break;
    default:
      break;
  }
}

function pressUp() {
  if (paused) return;
  switch (machine.current) {
    case Phase.CHARGING: {
      const power = casting.endCharge();
      const { origin, velocity } = casting.computeLaunch(power, economy.getStats().castMult);
      bobber.launch(origin, velocity, env.playerSpot);
      machine.set(Phase.FLYING);
      break;
    }
    case Phase.REELING:
      fight.setReeling(false);
      break;
    default:
      break;
  }
}

container.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  // While paused or a screen overlay is up, a click belongs to the overlay —
  // do not latch it as a held cast/reel that would leak into the resume frame.
  if (paused || mapOpen || !isGameplayPhase(machine.current)) return;
  inputHeld = true;
  waitingHoldT = 0;
  pressDown();
});

window.addEventListener("pointerup", (e) => {
  if (e.button !== 0) return;
  if (!inputHeld) return;
  inputHeld = false;
  waitingHoldT = 0;
  pressUp();
});

window.addEventListener("pointermove", (e) => {
  casting.setPointerX(e.clientX / window.innerWidth);
});

window.addEventListener("contextmenu", (e) => {
  if (e.target.closest("#canvas-wrap")) e.preventDefault();
});

window.addEventListener("keydown", (e) => {
  if (e.code === "Space") e.preventDefault();
  if (e.repeat) return;

  switch (e.code) {
    case "Space":
      if (catchCard.active) return; // the card handles its own dismissal
      // ignore Space that is just dismissing the pause/map overlay
      if (paused || mapOpen || !isGameplayPhase(machine.current)) return;
      spaceHeld = true;
      inputHeld = true;
      waitingHoldT = 0;
      pressDown();
      break;
    case "KeyR":
      if (!paused && !mapOpen && machine.is(Phase.WAITING)) machine.set(Phase.RETRIEVING);
      break;
    case "KeyM":
      toggleScreen(Phase.MAP);
      break;
    case "KeyB":
      toggleScreen(Phase.SHOP);
      break;
    case "KeyJ":
      toggleScreen(Phase.JOURNAL);
      break;
    case "Escape":
      handleEscape();
      break;
    default:
      break;
  }
});

window.addEventListener("keyup", (e) => {
  if (e.code === "Space" && spaceHeld) {
    spaceHeld = false;
    inputHeld = false;
    waitingHoldT = 0;
    pressUp();
  }
});

function toggleScreen(phase) {
  if (paused) return;
  if (machine.is(phase)) {
    audio.play("click");
    if (phase === Phase.MAP) closeMap();
    else machine.set(Phase.IDLE);
    return;
  }
  if (mapOpen) return; // another screen can't stack on top of the map
  // The map is the travel screen, so it may be opened while a bobber is out:
  // it freezes the fishing timers and closing it resumes them untouched.
  // Travelling from it cancels the interrupted cast. Other screens stay
  // IDLE-only, and the map stays closed mid-flight/mid-fight so it can't be
  // used to cheat past a landing or a reel.
  const allowed = phase === Phase.MAP ? MAP_OPEN_PHASES.has(machine.current) : machine.is(Phase.IDLE);
  if (allowed) {
    audio.init();
    audio.play("click");
    machine.set(phase);
  }
}

function handleEscape() {
  if (catchCard.active) return;
  if (paused) {
    setPaused(false);
    return;
  }
  switch (machine.current) {
    case Phase.MENU:
      break;
    case Phase.CHARGING:
      casting.cancelCharge();
      machine.set(Phase.IDLE);
      break;
    case Phase.SHOP:
    case Phase.JOURNAL:
      machine.set(Phase.IDLE);
      break;
    case Phase.MAP:
      // Esc closes the map like its close button: the frozen cast resumes.
      closeMap();
      break;
    default:
      if (isGameplayPhase(machine.current)) setPaused(true);
      break;
  }
}

document.getElementById("btn-map").addEventListener("click", () => toggleScreen(Phase.MAP));
document.getElementById("btn-shop").addEventListener("click", () => toggleScreen(Phase.SHOP));
document.getElementById("btn-journal").addEventListener("click", () => toggleScreen(Phase.JOURNAL));
document.getElementById("btn-pause").addEventListener("click", () => {
  audio.play("click");
  setPaused(true);
});
document.getElementById("hud-bag").addEventListener("click", () => {
  if (machine.is(Phase.IDLE)) {
    audio.play("click");
    machine.set(Phase.SHOP, { tab: "sell" });
  }
});

window.addEventListener("pointerdown", () => audio.init(), { once: true });

// ---------------------------------------------------------------------------
// weather
// ---------------------------------------------------------------------------

let weatherTimer = randRange(...CONFIG.weather.changeEvery);
let cloudFactor = S.world.weather === "cloudy" ? 1 : 0;

function updateWeather(dt) {
  weatherTimer -= dt;
  if (weatherTimer <= 0) {
    weatherTimer = randRange(...CONFIG.weather.changeEvery);
    const next = Math.random() < CONFIG.weather.cloudyChance ? "cloudy" : "clear";
    if (next !== S.world.weather) {
      S.world.weather = next;
      events.emit("weather", { weather: next });
    }
  }
  const target = S.world.weather === "cloudy" ? 1 : 0;
  cloudFactor = lerp(cloudFactor, target, 1 - Math.exp(-0.35 * dt));
}

// ---------------------------------------------------------------------------
// main loop
// ---------------------------------------------------------------------------

const clock3 = new THREE.Clock();
let autosaveT = 0;
let lastMinute = -1;
let lastSegment = "";
const biteScreenPos = { x: 0, y: 0 };

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock3.getDelta(), 0.05);
  const phase = machine.current;
  const gameplay = isGameplayPhase(phase) && !paused;

  if (gameplay) {
    gclock.advance(dt);
    S.world.hour = gclock.hours;
    updateWeather(dt);

    autosaveT += dt;
    if (autosaveT >= CONFIG.autosaveEvery) {
      autosaveT = 0;
      saveGame();
    }
  }

  // clock display + ambience mood follow the in-game time
  const minute = Math.floor(gclock.hours * 60);
  if (minute !== lastMinute) {
    lastMinute = minute;
    if (!hud.root.classList.contains("hidden")) hud.setClock(gclock.hours, gclock.segment);
  }
  if (gclock.segment !== lastSegment) {
    lastSegment = gclock.segment;
    audio.setAmbienceSegment(lastSegment);
  }

  // world always breathes, even behind menus
  water.update(dt);
  sky.update(gclock.hours, cloudFactor, currentLoc());
  effects.update(dt, camera, gclock.segment);

  // Paused/map overlay: freeze every fishing clock. The bobber, bite and fight
  // systems are not advanced at all, and each also ignores dt while its own
  // paused flag is set, so nothing can fire a bite, miss, landing or snap
  // behind the overlay. The rod/line are held where the freeze caught them.
  const frozen = paused || mapOpen;
  if (!frozen) {
    const aiming = phase === Phase.IDLE || phase === Phase.CHARGING;
    casting.update(dt, { aiming, previewVisible: aiming });

    switch (phase) {
      case Phase.CHARGING:
        hud.setPower(casting.power);
        rig.setFovPulse(casting.power);
        break;
      case Phase.FLYING:
        bobber.update(dt);
        break;
      case Phase.WAITING:
        bobber.update(dt);
        bite.update(dt);
        if (inputHeld) {
          waitingHoldT += dt;
          if (waitingHoldT >= CONFIG.bite.retrieveHoldTime) {
            waitingHoldT = 0;
            inputHeld = false;
            machine.set(Phase.RETRIEVING);
          }
        }
        break;
      case Phase.BITE: {
        bobber.update(dt);
        bite.update(dt);
        const p = projectToScreen(bobber.pos, camera, window.innerWidth, window.innerHeight, biteScreenPos);
        hud.positionBite(p);
        break;
      }
      case Phase.RETRIEVING:
        bobber.update(dt);
        break;
      case Phase.REELING:
        fight.update(dt);
        audio.reelTick(dt, fight.reeling, economy.getStats().reelSpeed);
        if (fight.active && fight.phase === "fight") {
          casting.aimAtPoint(fight.fishPoint);
        }
        break;
      default:
        break;
    }
  } else {
    // Frozen (Esc pause or map open): holding the rod/line still keeps the
    // frozen bobber visually connected to the rod tip without advancing any
    // clock, and hides the cast preview so it doesn't hover over the overlay.
    casting.update(dt, {});
  }

  // the fishing line follows whatever is on the end of it
  if (bobber.mode !== "hidden") casting.setLineTarget(bobber.pos);
  else if (fight.active) casting.setLineTarget(fight.phase === "landing" && fight.fishMesh ? fight.fishMesh.position : fight.fishPoint);
  else casting.setLineTarget(null);

  rig.setAimYaw(casting.aimYaw);
  rig.update(dt);
  renderer.render(scene, camera);
}

// ---------------------------------------------------------------------------
// go
// ---------------------------------------------------------------------------

applySettings();
travelTo(S.world.current, true);
machine.set(Phase.MENU);

window.addEventListener("beforeunload", () => saveGame());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) saveGame();
});

tick();
requestAnimationFrame(() => {
  document.getElementById("boot-loader")?.remove();
});

// small debug handle (used by automated smoke tests; harmless in production)
window.TIDELINE = {
  S,
  machine,
  events,
  version: 1,
  systems: { bite, bobber, fight, casting, gclock, env },
  travelTo,
  setPaused,
  get paused() {
    return paused;
  },
  get mapOpen() {
    return mapOpen;
  },
};
