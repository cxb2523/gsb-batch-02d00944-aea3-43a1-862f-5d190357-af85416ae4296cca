// Procedural Web Audio engine — no assets required, constructed after first
// user gesture to satisfy autoplay policies.
//
// Timing model: the AudioContext is the single clock for every sound. Pausing
// suspends that clock (freezing engine oscillators, one-shot explosions and
// scheduled ramps together) and stops the music scheduler, so no second
// oscillator set or music timer is ever stacked. Resuming restores the
// existing graph at the current speed / slow-mo state.

export class GameAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private engineOscs: OscillatorNode[] = [];
  private engineGain: GainNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private musicGain: GainNode | null = null;
  private musicTimer: number | null = null;
  private musicRunning = false; // logical music state across suspend/resume
  private musicStep = 0;
  private _muted = false;
  private timeScale = 1;
  private suspended = false;
  private lastSpeedRatio = 1;
  // Every started source (loops + one-shots), so a run teardown can stop them
  // all. Sources remove themselves via onended; repeat runs never pile up.
  private voices = new Set<AudioScheduledSourceNode>();

  get muted() {
    return this._muted;
  }

  /** Must be called from a user gesture handler. Safe to call every run: it
   *  resumes a live context or builds a fresh one after dispose(). */
  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended' && !this.suspended) void this.ctx.resume();
      return;
    }
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    this.ctx = new Ctx();
    this.master = this.ctx.createGain();
    this.master.gain.value = this._muted ? 0 : 0.55;
    this.master.connect(this.ctx.destination);
    this.suspended = false;
  }

  toggleMute(): boolean {
    this.setMuted(!this._muted);
    return this._muted;
  }

  setMuted(muted: boolean) {
    this._muted = muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this._muted ? 0 : 0.55, this.ctx.currentTime, 0.05);
    }
  }

  /** Slow-mo drives both the engine tape pitch and the music level. */
  setTimeScale(scale: number) {
    this.timeScale = scale;
    this.applyMusicGain();
    // re-assert engine pitch at the new tape speed
    if (this.engineOscs.length) this.applyEngineFrequency();
  }

  // ---------- pause / resume: freeze and thaw the single audio clock ----------

  /** Suspend the shared AudioContext clock and park the music scheduler.
   *  Engine, music and any in-flight one-shot freeze exactly where they are. */
  suspend() {
    if (!this.ctx || this.suspended) return;
    this.suspended = true;
    this.stopMusicTimer();
    void this.ctx.suspend();
  }

  /** Thaw the clock and rebuild the music scheduler on the existing graph —
   *  no new oscillators or gain nodes are created for the engine. */
  resume() {
    if (!this.ctx || !this.suspended) return;
    this.suspended = false;
    void this.ctx.resume?.().then(() => {
      if (!this.ctx || this.suspended) return;
      this.applyMusicGain();
      this.applyEngineFrequency();
      if (this.musicRunning) this.startMusicTimer();
    });
  }

  /** Full teardown: stop every source, clear timers and close the context.
   *  The next init() builds a clean graph, so repeated runs never accumulate
   *  oscillators, timers or gain nodes. The mute preference is preserved. */
  dispose() {
    this.suspended = false;
    this.stopMusicTimer();
    this.musicRunning = false;
    this.stopVoices();
    this.engineOscs = [];
    this.engineGain = null;
    this.engineFilter = null;
    this.musicGain = null;
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      this.master = null;
      void ctx.resume?.().then(
        () => void ctx.close().catch(() => {}),
        () => void ctx.close().catch(() => {})
      );
    }
  }

  // ---------- engine loop ----------

  startEngine() {
    if (!this.ctx || !this.master || this.engineOscs.length) return;
    this.engineGain = this.ctx.createGain();
    this.engineGain.gain.value = 0.16;
    this.engineFilter = this.ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.value = 420;
    this.engineFilter.connect(this.engineGain);
    this.engineGain.connect(this.master);
    for (const detune of [0, 8]) {
      const osc = this.ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 55;
      osc.detune.value = detune;
      osc.connect(this.engineFilter);
      osc.start();
      this.trackVoice(osc);
      this.engineOscs.push(osc);
    }
    this.applyEngineFrequency();
  }

  /** speedRatio: 1 = base speed. Pitch follows speed; slow-mo drops it (tape effect). */
  setEngineSpeed(speedRatio: number) {
    this.lastSpeedRatio = speedRatio;
    this.applyEngineFrequency();
  }

  private applyEngineFrequency() {
    if (!this.ctx || !this.engineOscs.length) return;
    const freq = 50 * this.lastSpeedRatio * (0.55 + 0.45 * this.timeScale);
    const t = this.ctx.currentTime;
    for (const osc of this.engineOscs) osc.frequency.setTargetAtTime(freq, t, 0.1);
    this.engineFilter?.frequency.setTargetAtTime(300 + 260 * this.lastSpeedRatio, t, 0.1);
  }

  stopEngine() {
    for (const osc of this.engineOscs) {
      try {
        osc.stop();
      } catch {
        /* already stopped */
      }
      this.voices.delete(osc);
    }
    this.engineOscs = [];
    this.engineFilter?.disconnect();
    this.engineFilter = null;
    this.engineGain?.disconnect();
    this.engineGain = null;
    this.lastSpeedRatio = 1;
  }

  // ---------- voice bookkeeping ----------

  private trackVoice(source: AudioScheduledSourceNode) {
    this.voices.add(source);
    source.onended = () => this.voices.delete(source);
  }

  /** Stop any sound still ringing (e.g. a crash one-shot at end of run). */
  stopVoices() {
    for (const source of this.voices) {
      try {
        source.stop();
      } catch {
        /* already stopped */
      }
    }
    this.voices.clear();
  }

  private cachedNoise: AudioBuffer | null = null;

  private noiseBuffer(): AudioBuffer {
    if (this.cachedNoise) return this.cachedNoise;
    const ctx = this.ctx!;
    const buf = ctx.createBuffer(1, ctx.sampleRate * 0.5, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    this.cachedNoise = buf;
    return buf;
  }

  whoosh() {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer();
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 1.2;
    filter.frequency.setValueAtTime(400, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(2400, ctx.currentTime + 0.12);
    filter.frequency.exponentialRampToValueAtTime(300, ctx.currentTime + 0.3);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.5, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.32);
    src.connect(filter).connect(gain).connect(this.master);
    src.start();
    src.stop(ctx.currentTime + 0.35);
    this.trackVoice(src);
  }

  comboChime(level: number) {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    const base = 520 + Math.min(level, 8) * 70;
    for (let i = 0; i < 2; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = base * (i === 0 ? 1 : 1.5);
      const gain = ctx.createGain();
      const t0 = ctx.currentTime + i * 0.07;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.25);
      osc.connect(gain).connect(this.master);
      osc.start(t0);
      osc.stop(t0 + 0.3);
      this.trackVoice(osc);
    }
  }

  coin() {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    for (const [i, freq] of [1318.5, 1975.5].entries()) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = freq;
      const gain = ctx.createGain();
      const t0 = ctx.currentTime + i * 0.08;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.16, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
      osc.connect(gain).connect(this.master);
      osc.start(t0);
      osc.stop(t0 + 0.3);
      this.trackVoice(osc);
    }
  }

  checkpointDing() {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = 880;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
    osc.connect(gain).connect(this.master);
    osc.start();
    osc.stop(ctx.currentTime + 0.65);
    this.trackVoice(osc);
  }

  crash() {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    // sub-bass explosion boom
    const boom = ctx.createOscillator();
    boom.type = 'sine';
    boom.frequency.setValueAtTime(95, ctx.currentTime);
    boom.frequency.exponentialRampToValueAtTime(24, ctx.currentTime + 0.9);
    const boomGain = ctx.createGain();
    boomGain.gain.setValueAtTime(1.1, ctx.currentTime);
    boomGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 1.1);
    boom.connect(boomGain).connect(this.master);
    boom.start();
    boom.stop(ctx.currentTime + 1.1);
    this.trackVoice(boom);
    // delayed debris crackles
    for (let i = 0; i < 5; i++) {
      const t0 = ctx.currentTime + 0.15 + i * 0.13 + Math.random() * 0.05;
      const crack = ctx.createBufferSource();
      crack.buffer = this.noiseBuffer();
      const cf = ctx.createBiquadFilter();
      cf.type = 'bandpass';
      cf.frequency.value = 900 + Math.random() * 2200;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0.18, t0);
      cg.gain.exponentialRampToValueAtTime(0.001, t0 + 0.12);
      crack.connect(cf).connect(cg).connect(this.master);
      crack.start(t0);
      crack.stop(t0 + 0.13);
      this.trackVoice(crack);
    }
    // muffled thud
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(120, ctx.currentTime);
    thud.frequency.exponentialRampToValueAtTime(35, ctx.currentTime + 0.4);
    const thudGain = ctx.createGain();
    thudGain.gain.setValueAtTime(0.9, ctx.currentTime);
    thudGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    thud.connect(thudGain).connect(this.master);
    thud.start();
    thud.stop(ctx.currentTime + 0.5);
    this.trackVoice(thud);
    // crunch noise
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer();
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1800, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(120, ctx.currentTime + 0.45);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.7, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    src.connect(filter).connect(gain).connect(this.master);
    src.start();
    src.stop(ctx.currentTime + 0.55);
    this.trackVoice(src);
  }

  // ---------- background music: light Web Audio arpeggio ----------

  startMusic() {
    if (!this.ctx || !this.master || this.musicRunning) return;
    this.musicRunning = true;
    // one gain node per run; never recreated while music is live
    if (!this.musicGain) {
      this.musicGain = this.ctx.createGain();
      this.musicGain.connect(this.master);
    }
    this.applyMusicGain();
    this.startMusicTimer();
  }

  private startMusicTimer() {
    if (!this.ctx || this.musicTimer !== null) return;
    this.musicTimer = window.setInterval(this.playMusicStep, 280);
  }

  private stopMusicTimer() {
    if (this.musicTimer !== null) {
      clearInterval(this.musicTimer);
      this.musicTimer = null;
    }
  }

  private applyMusicGain() {
    if (!this.ctx || !this.musicGain) return;
    // tape-slowdown feel: music dips in level during slow-mo
    this.musicGain.gain.setTargetAtTime(this.timeScale < 1 ? 0.05 : 0.12, this.ctx.currentTime, 0.15);
  }

  private playMusicStep = () => {
    if (!this.ctx || !this.musicGain || this.suspended) return;
    // C major pentatonic-ish cheery loop
    const notes = [261.6, 329.6, 392.0, 523.3, 392.0, 329.6, 440.0, 329.6];
    const freq = notes[this.musicStep % notes.length] * (this.timeScale < 1 ? 0.5 : 1);
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    const gain = this.ctx.createGain();
    const t = this.ctx.currentTime;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.5, t + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
    osc.connect(gain).connect(this.musicGain);
    osc.start(t);
    osc.stop(t + 0.45);
    this.trackVoice(osc);
    this.musicStep++;
  };

  stopMusic() {
    this.musicRunning = false;
    this.stopMusicTimer();
    this.musicGain?.disconnect();
    this.musicGain = null;
  }
}
