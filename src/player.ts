import * as mm from '@magenta/music/esm/core.js';
import {NoteSequence, INoteSequence} from '@magenta/music/esm/protobuf.js';

import {controlsTemplate} from './assets';
import * as utils from './utils';
import {VisualizerElement} from './visualizer';


export type NoteEvent = CustomEvent<{note: NoteSequence.INote}>;
const VISUALIZER_EVENTS = ['start', 'stop', 'note'] as const;
const DEFAULT_SOUNDFONT = 'https://storage.googleapis.com/magentadata/js/soundfonts/sgm_plus';

let playingPlayer: PlayerElement = null;

type PlayerLiveCheck = () => boolean;


/**
 * A Magenta player that refuses to resume once it has been released. Magenta's
 * `SoundFontPlayer.start()` is asynchronous (it loads samples first), so a
 * player that gets replaced mid-start would otherwise start playing the old
 * sequence after the new content has already been loaded.
 */
class LivePlayer extends mm.Player {
  private isLive: PlayerLiveCheck;

  constructor(callbackObject: mm.BasePlayerCallback, isLive: PlayerLiveCheck) {
    super(false, callbackObject);
    this.isLive = isLive;
  }

  resumeContext() {
    if (!this.isLive()) {
      throw new Error('Cannot start a released MIDI player.');
    }
    super.resumeContext();
  }
}

class LiveSoundFontPlayer extends mm.SoundFontPlayer {
  private isLive: PlayerLiveCheck;

  constructor(soundFontURL: string, callbackObject: mm.BasePlayerCallback,
              isLive: PlayerLiveCheck) {
    super(soundFontURL, undefined, undefined, undefined, callbackObject);
    this.isLive = isLive;
  }

  resumeContext() {
    if (!this.isLive()) {
      throw new Error('Cannot start a released MIDI player.');
    }
    super.resumeContext();
  }
}


/**
 * MIDI player element.
 * See also the [`@magenta/music/core/player` docs](https://magenta.github.io/magenta-js/music/modules/_core_player_.html).
 *
 * The element supports styling using the CSS [`::part` syntax](https://developer.mozilla.org/docs/Web/CSS/::part)
 * (see the list of shadow parts [below](#css-shadow-parts)). For example:
 * ```css
 * midi-player::part(control-panel) {
 *     background: aquamarine;
 *     border-radius: 0px;
 * }
 * ```
 *
 * @prop src - MIDI file URL
 * @prop soundFont - Magenta SoundFont URL, an empty string to use the default SoundFont, or `null` to use a simple oscillator synth
 * @prop noteSequence - Magenta note sequence object representing the currently loaded content
 * @prop loop - Indicates whether the player should loop
 * @prop currentTime - Current playback position in seconds
 * @prop duration - Content duration in seconds
 * @prop playing - Indicates whether the player is currently playing
 * @attr visualizer - A selector matching `midi-visualizer` elements to bind to this player
 *
 * @fires load - The content is loaded and ready to play
 * @fires start - The player has started playing
 * @fires stop - The player has stopped playing
 * @fires loop - The player has automatically restarted playback after reaching the end
 * @fires note - A note starts
 *
 * @csspart control-panel - `<div>` containing all the controls
 * @csspart play-button - Play button
 * @csspart time - Numeric time indicator
 * @csspart current-time - Elapsed time
 * @csspart total-time - Total duration
 * @csspart seek-bar - `<input type="range">` showing playback position
 * @csspart loading-overlay - Overlay with shimmer animation
 */
export class PlayerElement extends HTMLElement {
  private domInitialized = false;
  private initTimeout: number = null;

  // Content requests (`src` / `noteSequence`) and player rebuilds (`sound-font`)
  // are versioned separately, so that changing the SoundFont while MIDI content
  // is still being fetched does not throw that fetch away.
  private contentVersion = 0;
  private loadedContentVersion = -1;
  private contentSource: string = null;
  private contentPromise: Promise<INoteSequence> = null;
  private contentPromiseVersion = -1;
  private playerVersion = 0;
  private playerGeneration = 0;
  private applyToken = 0;
  private playbackSerial = 0;
  private playbackWaiters = new Set<() => void>();
  private needsReinit = false;
  private visualizerSelector: string = null;
  private visualizerBindingPending = false;

  protected player: mm.BasePlayer = null;
  protected playerSoundFont = false;
  protected controlPanel: HTMLElement;
  protected playButton: HTMLButtonElement;
  protected seekBar: HTMLInputElement;
  protected currentTimeLabel: HTMLInputElement;
  protected totalTimeLabel: HTMLInputElement;
  protected visualizerListeners = new Map<VisualizerElement, {[name: string]: EventListener}>();

  protected ns: INoteSequence = null;
  protected _playing = false;
  protected seeking = false;

  static get observedAttributes() { return ['sound-font', 'src', 'visualizer']; }

  constructor() {
    super();

    this.attachShadow({mode: 'open'});
    this.shadowRoot.appendChild(controlsTemplate.content.cloneNode(true));

    this.controlPanel = this.shadowRoot.querySelector('.controls');
    this.playButton = this.controlPanel.querySelector('.play');
    this.currentTimeLabel = this.controlPanel.querySelector('.current-time');
    this.totalTimeLabel = this.controlPanel.querySelector('.total-time');
    this.seekBar = this.controlPanel.querySelector('.seek-bar');
  }

  connectedCallback() {
    if (this.domInitialized) {
      if (this.needsReinit) {
        // Reconnected after being removed from the document: re-bind
        // visualizers and rebuild from the retained content.
        this.needsReinit = false;
        if (this.visualizerBindingPending) {
          this.scheduleVisualizerBinding();
        }
        this.initPlayerNow();
      }
      return;
    }
    this.domInitialized = true;

    this.playButton.addEventListener('click', () => {
      if (!this.player) {
        return;
      }
      if (this.player.isPlaying()) {
        this.stop();
      } else {
        this.start();
      }
    });
    this.seekBar.addEventListener('input', () => {
      // Pause playback while the user is manipulating the control
      this.seeking = true;
      if (this.player && this.player.getPlayState() === 'started') {
        this.player.pause();
      }
    });
    this.seekBar.addEventListener('change', () => {
      const time = this.currentTime;  // This returns the seek bar value as a number
      this.displayCurrentTime(time);
      if (this.player) {
        if (this.player.isPlaying()) {
          this.player.seekTo(time);
          if (this.player.getPlayState() === 'paused') {
            this.player.resume();
          }
        }
      }
      this.seeking = false;
    });

    // Attribute changes observed before the element was connected have already
    // bumped the versions and stored the selector; apply them now.
    if (this.initTimeout != null) {
      clearTimeout(this.initTimeout);
      this.initTimeout = null;
    }
    if (this.visualizerBindingPending) {
      // Only re-apply a selector that was set while detached; never clear
      // visualizers that were added manually with `addVisualizer`.
      this.scheduleVisualizerBinding();
    }
    this.initPlayerNow();
  }

  disconnectedCallback() {
    // Invalidate in-flight passes, stop playback and release the Magenta player
    // and its callbacks. The note sequence is retained so that reconnecting
    // does not refetch it; `connectedCallback` rebuilds the player.
    this.needsReinit = true;
    if (this.initTimeout != null) {
      clearTimeout(this.initTimeout);
      this.initTimeout = null;
    }
    this.applyToken++;
    this.stop();
    this.releasePlayer();
  }

  attributeChangedCallback(name: string, _oldValue: string, newValue: string) {
    if (!this.hasAttribute(name)) {
      newValue = null;
    }

    if (name === 'src') {
      // A new (or removed) src always invalidates the current content. This is
      // also how `noteSequence` drops a previously set `src` attribute.
      this.ns = null;
      this.contentSource = newValue;
      this.contentVersion++;
      this.loadedContentVersion = -1;
      this.playerVersion++;
      this.scheduleInit();
    } else if (name === 'sound-font') {
      // Rebuild the player, but keep the current content (and the playback
      // position, if the content is already loaded).
      this.playerVersion++;
      this.scheduleInit();
    } else if (name === 'visualizer') {
      this.visualizerSelector = newValue;
      this.scheduleVisualizerBinding();
    }
  }

  /**
   * Apply `src` / `sound-font` changes, or defer them to reconnection if the
   * element is currently detached (there is no point building a player for a
   * detached element).
   */
  private scheduleInit() {
    if (!this.isConnected) {
      this.needsReinit = true;
      return;
    }
    this.initPlayer();
  }

  private scheduleVisualizerBinding() {
    if (!this.isConnected) {
      this.visualizerBindingPending = true;
      return;
    }
    this.visualizerBindingPending = false;
    const selector = this.visualizerSelector;
    const fn = () => { this.setVisualizerSelector(selector); };
    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', fn);
    } else {
      fn();
    }
  }

  /**
   * Schedule a player rebuild, coalescing multiple synchronous changes into a
   * single asynchronous pass. Playback and note callbacks are stopped right
   * away so that an old instance cannot keep updating the UI in the meantime.
   */
  protected initPlayer() {
    if (this.initTimeout != null) {
      return;
    }
    this.stop();
    this.setLoading();
    this.initTimeout = window.setTimeout(() => {
      this.initTimeout = null;
      this.initPlayerNow();
    });
  }

  /**
   * Fetch the content for the given content version. Concurrent callers for the
   * same version share one request; a newer version starts a new request, and
   * stale results are discarded by the token/version checks in `initPlayerNow`.
   */
  protected getContent(version: number): Promise<INoteSequence> {
    if (this.contentPromiseVersion === version && this.contentPromise) {
      return this.contentPromise;
    }
    const src = this.contentSource;
    const promise = src
      ? mm.urlToNoteSequence(src)
      : Promise.resolve(this.ns);
    this.contentPromise = promise;
    this.contentPromiseVersion = version;
    return promise;
  }

  /**
   * True while the pass identified by `token` still serves the newest content
   * version. Comparing the content version (and not just the token) covers the
   * case where a newer pass has been scheduled but not started yet.
   */
  private isCurrentPass(token: number, contentVersion: number) {
    return token === this.applyToken && contentVersion === this.contentVersion;
  }

  /**
   * The single place where player state is (re)built. Each invocation captures
   * an apply token plus the content/player versions it serves, and all mutations
   * after an `await` are guarded: a superseded invocation can never write the
   * note sequence, update the duration/seek bar, leave the loading state, assign
   * a player instance or dispatch a `load` event.
   */
  protected async initPlayerNow() {
    this.initTimeout = null;
    if (!this.domInitialized) {
      return;
    }
    if (!this.isConnected) {
      // Detached elements do not build players; reconnection applies the
      // accumulated changes.
      this.needsReinit = true;
      return;
    }
    this.needsReinit = false;

    const token = ++this.applyToken;
    const contentVersion = this.contentVersion;
    const playerVersion = this.playerVersion;

    // Detach and stop the previous player before starting anything new. The
    // generation bump invalidates callbacks still held by the old instance.
    this.stop();
    this.releasePlayer();
    this.setLoading();

    let ns = this.ns;
    if (this.loadedContentVersion !== contentVersion) {
      let fetched: INoteSequence;
      try {
        fetched = await this.getContent(contentVersion);
      } catch (error) {
        if (!this.isCurrentPass(token, contentVersion)) {
          return;
        }
        this.ns = null;
        this.setError(String(error));
        return;
      }
      if (!this.isCurrentPass(token, contentVersion)) {
        // A newer content request superseded this one and owns the UI now.
        return;
      }
      ns = fetched;
      this.ns = ns;
      this.loadedContentVersion = contentVersion;
      this.currentTime = 0;
    }

    if (!ns) {
      if (this.isCurrentPass(token, contentVersion)) {
        this.setError('No content loaded');
      }
      return;
    }

    if (!this.isCurrentPass(token, contentVersion) ||
        playerVersion !== this.playerVersion) {
      // Superseded while content was loading (by newer content or by a
      // SoundFont change). A newer pass owns the UI and will write the
      // duration and build the player.
      return;
    }

    this.seekBar.max = String(ns.totalTime);
    this.totalTimeLabel.textContent = utils.formatTime(ns.totalTime);

    const generation = this.playerGeneration;
    const isCurrent = () =>
        this.playerGeneration === generation && this.ns === ns;
    const callbackObject = {
      // Only forward note callbacks from the player instance that is still
      // installed for this exact sequence.
      run: (n: NoteSequence.INote) => {
        if (isCurrent() && this.player) {
          this.noteCallback(n);
        }
      },
      stop: () => {}
    };

    let player: mm.BasePlayer = null;
    let soundFontPlayer = false;
    try {
      let soundFont = this.soundFont;
      if (soundFont === null) {
        player = new LivePlayer(callbackObject, () => this.player === player);
      } else {
        if (soundFont === "") {
          soundFont = DEFAULT_SOUNDFONT;
        }
        soundFontPlayer = true;
        player = new LiveSoundFontPlayer(
            soundFont, callbackObject, () => this.player === player);
        await (player as mm.SoundFontPlayer).loadSamples(ns);
      }
    } catch (error) {
      if (!this.isCurrentPass(token, contentVersion) ||
          playerVersion !== this.playerVersion) {
        return;
      }
      this.setError(String(error));
      return;
    }

    if (!this.isCurrentPass(token, contentVersion) ||
        playerVersion !== this.playerVersion ||
        this.playerGeneration !== generation ||
        this.ns !== ns) {
      // Superseded while the SoundFont samples were loading: never install this
      // instance (and never let its late-resolving samples replace the newest
      // player).
      try {
        player.stop();
      } catch (error) {
        // The discarded player never started; nothing left to release.
      }
      return;
    }

    this.player = player;
    this.playerSoundFont = soundFontPlayer;
    this.refreshVisualizers();
    this.setLoaded();
    this.dispatchEvent(new CustomEvent('load'));
  }

  /**
   * Stop the current player and detach its callbacks. The instance is unusable
   * afterwards, and any of its pending callbacks are ignored thanks to the
   * generation check.
   */
  protected releasePlayer() {
    const player = this.player;
    this.player = null;
    this.playerSoundFont = false;
    this.playerGeneration++;
    this.abortPlayback();
    if (player) {
      try {
        player.stop();
      } catch (error) {
        // The player may already be stopped; nothing else to release.
      }
    }
  }

  /**
   * Resolve any waiters blocked on the current playback (which will never
   * settle once the underlying Magenta player is stopped or replaced).
   */
  protected abortPlayback() {
    const waiters = Array.from(this.playbackWaiters);
    this.playbackWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private addPlaybackWaiter(): {promise: Promise<void>, cancel: () => void} {
    let resolveFn: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
      this.playbackWaiters.add(resolve);
    });
    return {
      promise,
      cancel: () => { this.playbackWaiters.delete(resolveFn); },
    };
  }

  reload() {
    this.playerVersion++;
    if (this.src != null) {
      // Force a fresh fetch (needed to retry a failed URL load).
      this.contentVersion++;
      this.loadedContentVersion = -1;
    } else {
      // Content was supplied as a NoteSequence; reuse it.
      this.loadedContentVersion = this.contentVersion;
    }
    this.scheduleInit();
  }

  start() {
    void this._start();
  }

  protected async _start(looped = false) {
    const player = this.player;
    const ns = this.ns;
    if (!player || !ns) {
      return;
    }

    if (player.getPlayState() == 'stopped') {
      if (playingPlayer && playingPlayer.playing && !(playingPlayer == this && looped)) {
        playingPlayer.stop();
      }
      const generation = this.playerGeneration;
      const serial = ++this.playbackSerial;
      playingPlayer = this;
      this._playing = true;

      let offset = this.currentTime;
      // Jump to the start if there are no notes left to play.
      if (ns.notes.filter((note) => note.startTime > offset).length == 0) {
        offset = 0;
      }
      this.currentTime = offset;

      this.controlPanel.classList.remove('stopped');
      this.controlPanel.classList.add('playing');
      this.playButton.setAttribute('aria-label', 'Stop');
      try {
        // Force reload visualizers to prevent stuttering at playback start
        for (const visualizer of this.visualizerListeners.keys()) {
          if (visualizer.noteSequence != ns) {
            visualizer.noteSequence = ns;
            visualizer.reload();
          }
        }

        // `SoundFontPlayer.start()` loads samples asynchronously before it
        // actually starts. Preload them here so that a `stop()` (or a content
        // switch) issued while they are loading cancels playback instead of
        // letting it begin later.
        if (this.playerSoundFont) {
          await (player as mm.SoundFontPlayer).loadSamples(ns);
          if (!this.isCurrentPlayback(player, ns, generation) ||
              serial !== this.playbackSerial) {
            return;
          }
        }

        const isCurrent = () => this.isCurrentPlayback(player, ns, generation);
        const playback = player.start(ns, undefined, offset).then(
            () => 'finished' as const,
            (error: any) => {
              if (isCurrent()) {
                console.error('MIDI playback failed', error);
              }
              return 'failed' as const;
            });
        if (!looped) {
          this.dispatchEvent(new CustomEvent('start'));
        } else {
          this.dispatchEvent(new CustomEvent('loop'));
        }

        // `player.stop()` clears the scheduled stop, so the Magenta promise
        // would never settle; race it against an explicit release instead of
        // leaking a pending continuation per interrupted playback.
        const waiter = this.addPlaybackWaiter();
        let outcome: 'finished' | 'failed' | 'aborted';
        try {
          outcome = await Promise.race([
            playback,
            waiter.promise.then(() => 'aborted' as const),
          ]);
        } finally {
          waiter.cancel();
        }
        if (!this.isCurrentPlayback(player, ns, generation)) {
          // The old player was replaced (e.g. content switched); it must not
          // touch the current UI or the new score.
          return;
        }
        if (outcome === 'finished') {
          this.handleStop(true);
        } else if (outcome === 'failed') {
          this.handleStop();
        }
      } catch (error) {
        if (this.isCurrentPlayback(player, ns, generation)) {
          console.error('MIDI playback failed', error);
          this.handleStop();
        }
      }
    } else if (player.getPlayState() == 'paused') {
      // This normally should not happen, since we pause playback only when seeking.
      player.resume();
    }
  }

  private isCurrentPlayback(player: mm.BasePlayer, ns: INoteSequence, generation: number) {
    return this.player === player &&
           this.ns === ns &&
           this.playerGeneration === generation;
  }

  stop() {
    // Any start still preloading samples for this player is abandoned.
    this.playbackSerial++;
    this.abortPlayback();
    if (this.player && this.player.isPlaying()) {
      this.player.stop();
    }
    this.handleStop(false);
  }

  addVisualizer(visualizer: VisualizerElement) {
    if (this.visualizerListeners.has(visualizer)) {
      // The visualizer may have been left with another score in the meantime.
      this.syncVisualizer(visualizer);
      return;
    }
    const listeners = {
      start: () => { visualizer.noteSequence = this.noteSequence; },
      stop: () => { visualizer.clearActiveNotes(); },
      note: (event: NoteEvent) => { visualizer.redraw(event.detail.note); },
    } as const;
    for (const name of VISUALIZER_EVENTS) {
      this.addEventListener(name, listeners[name]);
    }
    this.visualizerListeners.set(visualizer, listeners);
    this.syncVisualizer(visualizer);
  }

  /**
   * Point a bound visualizer at this player's content, unless another player is
   * currently playing through it (that player owns the display).
   */
  private syncVisualizer(visualizer: VisualizerElement) {
    if (!this.ns || visualizer.noteSequence === this.ns) {
      return;
    }
    if (playingPlayer && playingPlayer !== this && playingPlayer.playing &&
        playingPlayer.visualizerListeners.has(visualizer)) {
      return;
    }
    visualizer.noteSequence = this.ns;
    visualizer.reload();
  }

  removeVisualizer(visualizer: VisualizerElement) {
    const listeners = this.visualizerListeners.get(visualizer);
    if (!listeners) {
      return;
    }
    for (const name of VISUALIZER_EVENTS) {
      this.removeEventListener(name, listeners[name]);
    }
    this.visualizerListeners.delete(visualizer);
  }

  /**
   * Refresh bound visualizers after new content has been committed. A
   * visualizer is left alone if another player is currently playing through
   * it, so that a shared visualizer keeps following the active player.
   */
  protected refreshVisualizers() {
    for (const visualizer of this.visualizerListeners.keys()) {
      this.syncVisualizer(visualizer);
    }
  }

  protected noteCallback(note: NoteSequence.INote) {
    if (!this.playing) {
      return;
    }
    this.dispatchEvent(new CustomEvent('note', {detail: {note}}));
    if (this.seeking) {
      return;
    }
    this.seekBar.value = String(note.startTime);
    this.displayCurrentTime(note.startTime);
  }

  protected handleStop(finished = false) {
    if (finished) {
      if (this.loop) {
        this.currentTime = 0;
        void this._start(true);
        return;
      }
      this.currentTime = this.duration;
    }
    this.controlPanel.classList.remove('playing');
    this.controlPanel.classList.add('stopped');
    this.playButton.setAttribute('aria-label', 'Play');
    if (this._playing) {
      this._playing = false;
      this.dispatchEvent(new CustomEvent('stop', {detail: {finished}}));
    }
  }

  protected setVisualizerSelector(selector: string) {
    // Remove old listeners
    for (const visualizer of Array.from(this.visualizerListeners.keys())) {
      this.removeVisualizer(visualizer);
    }

    // Match visualizers and add them as listeners
    if (selector != null) {
      for (const element of document.querySelectorAll(selector)) {
        if (!(element instanceof VisualizerElement)) {
          console.warn(`Selector ${selector} matched non-visualizer element`, element);
          continue;
        }

        this.addVisualizer(element);
      }
    }
  }

  protected setLoading() {
    this.playButton.disabled = true;
    this.seekBar.disabled = true;
    this.controlPanel.classList.remove('error');
    this.controlPanel.classList.add('loading', 'frozen');
    this.controlPanel.removeAttribute('title');
  }

  protected setLoaded() {
    this.controlPanel.classList.remove('loading', 'frozen');
    this.playButton.disabled = false;
    this.seekBar.disabled = false;
  }

  protected setError(error: string) {
    this.playButton.disabled = true;
    this.seekBar.disabled = true;
    this.controlPanel.classList.remove('loading', 'stopped', 'playing');
    this.controlPanel.classList.add('error', 'frozen');
    this.controlPanel.title = error;
  }

  get noteSequence() {
    return this.ns;
  }

  set noteSequence(value: INoteSequence | null) {
    if (this.ns == value) {
      return;
    }
    // Removing src triggers an attribute change; set the new value afterwards
    // so that it becomes the content the scheduled pass loads.
    this.removeAttribute('src');
    this.ns = value;
    this.contentSource = null;
    this.contentVersion++;
    this.loadedContentVersion = this.contentVersion;
    this.playerVersion++;
    this.scheduleInit();
  }

  get src() {
    return this.getAttribute('src');
  }

  set src(value: string | null) {
    const normalized = value == null ? null : String(value);
    if (this.getAttribute('src') === normalized) {
      // Setting the same URL should still reload it.
      this.ns = null;
      this.contentSource = normalized;
      this.contentVersion++;
      this.loadedContentVersion = -1;
      this.playerVersion++;
      this.scheduleInit();
    } else {
      this.setOrRemoveAttribute('src', normalized);  // Triggers initPlayer.
    }
  }

  /**
   * @attr sound-font
   */
  get soundFont() {
    return this.getAttribute('sound-font');
  }

  set soundFont(value: string | null) {
    this.setOrRemoveAttribute('sound-font', value);
  }

  /**
   * @attr loop
   */
  get loop() {
    return this.getAttribute('loop') != null;
  }

  set loop(value: boolean) {
    this.setOrRemoveAttribute('loop', value ? '' : null);
  }

  get currentTime() {
    return parseFloat(this.seekBar.value);
  }

  set currentTime(value: number) {
    this.seekBar.value = String(value);
    this.displayCurrentTime(value);
    if (this.player && this.player.isPlaying()) {
      this.player.seekTo(value);
    }
  }

  protected displayCurrentTime(value: number) {
    this.currentTimeLabel.textContent = utils.formatTime(value);
    this.seekBar.setAttribute('aria-valuetext', `Elapsed time: ${utils.formatTime(value)}`);
  }

  get duration() {
    return parseFloat(this.seekBar.max);
  }

  get playing() {
    return this._playing;
  }

  protected setOrRemoveAttribute(name: string, value: string) {
    if (value == null) {
      this.removeAttribute(name);
    } else {
      this.setAttribute(name, value);
    }
  }
}
