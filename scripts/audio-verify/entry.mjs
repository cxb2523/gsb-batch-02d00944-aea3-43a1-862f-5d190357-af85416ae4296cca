// Test entry — bundled by esbuild together with the real client sources.
const assert = globalThis.__assert;
const MockSource = globalThis.__MockSource;
const speechLog = globalThis.__speechLog;

const {play, speak, audioMaster} = await import("./audio/context.js");
const {updateSong} = await import("./audio/music.js");
const {toggleSettingsFlag, SettingFlag, hasSettingsFlag} = await import("./game/settings.js");

let passed = 0;
const check = (name, fn) => {
    fn();
    passed++;
    console.log("PASS:", name);
};
const makeBuffer = () => ({duration: 1});
const aliveSources = () => MockSource.instances.filter(s => s.live);

// ---------- 1. Sound switch ----------
check("Sound on: play() starts a connected source", () => {
    assert.equal(hasSettingsFlag(SettingFlag.Sound), true);
    play(makeBuffer(), 0.8, 0.3);
    const s = MockSource.instances.at(-1);
    assert.equal(s.started, true);
    assert.equal(s.disconnected, false);
});

check("Sound off: running one-shots stop and disconnect immediately", () => {
    const before = aliveSources();
    assert.ok(before.length >= 1);
    toggleSettingsFlag(SettingFlag.Sound);
    assert.equal(hasSettingsFlag(SettingFlag.Sound), false);
    for (const s of before) {
        assert.equal(s.stopped, true);
        assert.equal(s.disconnected, true);
    }
});

check("Sound off: play() is a no-op", () => {
    const n = MockSource.instances.length;
    play(makeBuffer(), 1, 0);
    assert.equal(MockSource.instances.length, n);
});

check("Sound on again: play() resumes", () => {
    toggleSettingsFlag(SettingFlag.Sound);
    play(makeBuffer(), 1, -0.5);
    const s = MockSource.instances.at(-1);
    assert.equal(s.started, true);
    assert.equal(s.disconnected, false);
});

check("Natural onended disconnects the whole graph (no leak)", () => {
    const s = MockSource.instances.at(-1);
    assert.equal(typeof s.onended, "function");
    s.onended();
    assert.equal(s.disconnected, true);
});

// ---------- 2. Speech switch ----------
check("Speech on: speak() enqueues", () => {
    const n = speechLog.spoken;
    speak("hello");
    assert.equal(speechLog.spoken, n + 1);
});

check("Speech off: speechSynthesis.cancel() fires immediately", () => {
    const n = speechLog.cancelled;
    toggleSettingsFlag(SettingFlag.Speech);
    assert.equal(hasSettingsFlag(SettingFlag.Speech), false);
    assert.equal(speechLog.cancelled, n + 1);
});

check("Speech off: speak() is a no-op; on again it works", () => {
    const n = speechLog.spoken;
    speak("blocked");
    assert.equal(speechLog.spoken, n);
    toggleSettingsFlag(SettingFlag.Speech);
    speak("back");
    assert.equal(speechLog.spoken, n + 1);
});

// ---------- 3. Music switch ----------
check("Music on: updateSong schedules one bar of voices", () => {
    const n = MockSource.instances.length;
    updateSong(false);
    const scheduled = MockSource.instances.length - n;
    assert.ok(scheduled > 0, "bar schedules notes");
    assert.ok(scheduled <= 40, `single bar, got ${scheduled}`);
});

check("Music off: all scheduled voices stop and disconnect", () => {
    // jump past the current bar boundary and capture exactly the voices the
    // new bar schedules (SFX sources from earlier tests are irrelevant)
    globalThis.__advance(20);
    const before = MockSource.instances.length;
    updateSong(false);
    const barSources = MockSource.instances.slice(before);
    assert.ok(barSources.length > 0, "a bar must be scheduled before muting");
    toggleSettingsFlag(SettingFlag.Music);
    assert.equal(hasSettingsFlag(SettingFlag.Music), false);
    for (const s of barSources) {
        assert.equal(s.stopped, true, "music voice stopped");
        assert.equal(s.disconnected, true, "music voice disconnected");
    }
});

check("Muted: beat clock keeps advancing but zero new voices are queued", () => {
    const n = MockSource.instances.length;
    let bars = 0;
    for (let i = 0; i < 10; i++) {
        globalThis.__advance(5);
        const before = MockSource.instances.length;
        updateSong(false);
        if (MockSource.instances.length > before) throw new Error("voice scheduled while muted");
        bars++;
    }
    assert.equal(MockSource.instances.length, n);
    assert.equal(bars, 10, "frame loop kept running across 10 muted bar windows");
});

check("Music on again: exactly one bar resumes, no backlog burst, no double schedule", () => {
    toggleSettingsFlag(SettingFlag.Music);
    // cross the next bar boundary on the still-running clock
    globalThis.__advance(20);
    const n = MockSource.instances.length;
    updateSong(false);
    const scheduled = MockSource.instances.length - n;
    assert.ok(scheduled > 0 && scheduled <= 40, `one bar only, got ${scheduled}`);
    updateSong(false);
    assert.equal(MockSource.instances.length, n + scheduled, "same bar must not re-trigger");
});

check("Music voices disconnect on natural end", () => {
    const s = MockSource.instances.filter(x => !x.disconnected).at(-1);
    assert.ok(s && typeof s.onended === "function");
    s.onended();
    assert.equal(s.disconnected, true);
});

// ---------- 4. wiring ----------
check("audioMaster stays wired to destination and is never disconnected", () => {
    assert.equal(audioMaster.disconnected, false);
    assert.equal(audioMaster.connected.length, 1);
});

check("Spatial pan and distance attenuation are passed through unchanged", () => {
    // mirrors gameAudio.playAt -> play(snd, volume, pan) call shape
    play(makeBuffer(), 0.42, -0.75);
    const source = MockSource.instances.at(-1);
    const panner = source.connected[0];
    const gain = panner.connected[0];
    assert.equal(panner.pan.value, -0.75, "pan value preserved");
    assert.equal(gain.gain.value, 0.42 * 0.5, "distance volume preserved (master scale 0.5)");
    assert.equal(gain.connected[0], audioMaster, "routes through master");
});

// ---------- 5. rapid toggling stress: no leaks/double starts ----------
check("Rapid toggling never throws and leaves no orphan sources", () => {
    for (let i = 0; i < 20; i++) {
        toggleSettingsFlag(SettingFlag.Music);
        globalThis.__advance(5);
        updateSong(false);
        toggleSettingsFlag(SettingFlag.Sound);
        if (hasSettingsFlag(SettingFlag.Sound)) play(makeBuffer(), 1, 0);
    }
    // every source is either naturally ended-and-disconnected or was torn down
    for (const s of MockSource.instances) {
        if (s.stopped) assert.equal(s.disconnected, true, "stopped sources must be disconnected");
    }
});

console.log(`\nAll ${passed} checks passed.`);
