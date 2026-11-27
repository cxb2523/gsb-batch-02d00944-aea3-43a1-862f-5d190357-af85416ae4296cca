// Web Audio / SpeechSynthesis mocks installed before client modules load.
import assert from "node:assert";

let now = 100;
globalThis.__mockNow = () => now;
globalThis.__advance = s => {
    now += s;
};

class MockNode {
    constructor() {
        this.connected = [];
        this.disconnected = false;
    }
    connect(dest) {
        this.connected.push(dest);
        return dest;
    }
    disconnect() {
        this.disconnected = true;
        this.connected.length = 0;
    }
}
class MockParam {
    constructor(initial = 0) {
        this.value = initial;
        this.scheduled = [];
    }
    setValueAtTime(v, t) {
        this.scheduled.push(["set", v, t]);
    }
    linearRampToValueAtTime(v, t) {
        this.scheduled.push(["ramp", v, t]);
    }
    cancelScheduledValues(t) {
        this.scheduled = this.scheduled.filter(s => s[2] > t);
    }
}
class MockSource extends MockNode {
    constructor() {
        super();
        this.started = false;
        this.startTime = null;
        this.stopped = false;
        this.onended = null;
        this.detune = new MockParam();
        this.buffer = null;
        MockSource.instances.push(this);
    }
    start(when) {
        if (this.started) throw new Error("double start");
        this.started = true;
        this.startTime = when ?? globalThis.__mockNow();
    }
    stop() {
        if (this.stopped) throw new Error("double stop");
        this.stopped = true;
    }
    // a source is still live once scheduled, until stop() or natural end
    get live() {
        return this.started && !this.stopped;
    }
}
MockSource.instances = [];
class MockGain extends MockNode {
    constructor() {
        super();
        // real GainNode.gain defaults to 1
        this.gain = new MockParam(1);
    }
}
class MockPanner extends MockNode {
    constructor() {
        super();
        this.pan = new MockParam();
    }
}
class MockFilter extends MockNode {
    constructor() {
        super();
        this.frequency = new MockParam();
        this.Q = new MockParam();
    }
}
class MockAudioContext {
    constructor() {
        this.destination = new MockNode();
        this.state = "running";
    }
    get currentTime() {
        return globalThis.__mockNow();
    }
    createGain() {
        return new MockGain();
    }
    createStereoPanner() {
        return new MockPanner();
    }
    createBufferSource() {
        return new MockSource();
    }
    createBiquadFilter() {
        return new MockFilter();
    }
    createBuffer(ch, len) {
        return {getChannelData: () => new Float32Array(len), length: len};
    }
    resume() {
        return Promise.resolve();
    }
}

const speechLog = {spoken: 0, cancelled: 0};
globalThis.__speechLog = speechLog;

globalThis.window = globalThis;
globalThis.AudioContext = MockAudioContext;
globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
        this.text = text;
    }
};
globalThis.speechSynthesis = {
    speak: () => speechLog.spoken++,
    cancel: () => speechLog.cancelled++,
};
globalThis.localStorage = {
    _m: new Map(),
    getItem(k) {
        return this._m.has(k) ? this._m.get(k) : null;
    },
    setItem(k, v) {
        this._m.set(k, String(v));
    },
};
globalThis.__assert = assert;
globalThis.__MockSource = MockSource;
