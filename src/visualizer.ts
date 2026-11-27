import * as mm from '@magenta/music/esm/core.js';
import {NoteSequence, INoteSequence} from '@magenta/music/esm/protobuf.js';

import {visualizerTemplate} from './assets';

const VISUALIZER_TYPES = ['piano-roll', 'waterfall', 'staff'] as const;
type VisualizerType = typeof VISUALIZER_TYPES[number];
type Visualizer = mm.PianoRollSVGVisualizer | mm.WaterfallSVGVisualizer | mm.StaffSVGVisualizer;


/**
 * MIDI visualizer element.
 *
 * The visualizer is implemented via SVG elements which support styling as described
 * [here](https://magenta.github.io/magenta-js/music/demos/visualizer.html).
 *
 * See also the
 * [`@magenta/music/core/visualizer` docs](https://magenta.github.io/magenta-js/music/modules/_core_visualizer_.html).
 *
 * @prop src - MIDI file URL
 * @prop type - Visualizer type
 * @prop noteSequence - Magenta note sequence object representing the currently displayed content
 * @prop config - Magenta visualizer config object
 */
export class VisualizerElement extends HTMLElement {
  private domInitialized = false;
  private initTimeout: number = null;

  // Bumped whenever a rebuild is requested. Asynchronous loads capture this
  // value and bail out if it changed, so only the latest request can render.
  private requestVersion = 0;
  private needsReinit = false;

  protected wrapper: HTMLDivElement;
  protected visualizer: Visualizer = null;

  protected ns: INoteSequence = null;
  protected _config: mm.VisualizerConfig = {};

  static get observedAttributes() { return ['src', 'type']; }

  connectedCallback() {
    if (!this.shadowRoot) {
      this.attachShadow({mode: 'open'});
      this.shadowRoot.appendChild(visualizerTemplate.content.cloneNode(true));
    }

    if (this.domInitialized) {
      // Reconnected after being removed: rebuild from the retained sequence.
      if (this.needsReinit) {
        this.needsReinit = false;
        void this.initVisualizerNow();
      }
      return;
    }
    this.domInitialized = true;

    this.wrapper = document.createElement('div');
    this.appendChild(this.wrapper);

    // An attribute may have changed before the element was connected; make
    // sure the pending request is not dropped by its timeout.
    if (this.initTimeout != null) {
      clearTimeout(this.initTimeout);
      this.initTimeout = null;
    }
    this.initVisualizerNow();
  }

  disconnectedCallback() {
    // Drop the current SVG instance and any in-flight load. Resources created
    // by Magenta (including the scroll listener registered by the staff
    // renderer) are released together with the DOM nodes they were bound to.
    this.needsReinit = true;
    this.requestVersion++;
    if (this.initTimeout != null) {
      clearTimeout(this.initTimeout);
      this.initTimeout = null;
    }
    this.destroyVisualizer();
    this.clearWrapper();
  }

  attributeChangedCallback(name: string, _oldValue: string, _newValue: string) {
    if (name === 'src' || name === 'type') {
      if (!this.isConnected) {
        this.needsReinit = true;
        return;
      }
      this.initVisualizer();
    }
  }

  protected initVisualizer() {
    this.requestVersion++;
    if (this.initTimeout == null) {
      this.initTimeout = window.setTimeout(() => {
        this.initTimeout = null;
        this.initVisualizerNow();
      });
    }
  }

  protected async initVisualizerNow(): Promise<void> {
    this.initTimeout = null;
    if (!this.domInitialized) {
      return;
    }
    if (!this.isConnected) {
      this.needsReinit = true;
      return;
    }
    this.needsReinit = false;

    const version = this.requestVersion;
    const src = this.src;
    let ns = this.ns;

    if (src) {
      // Fetching a new URL: clear the old score immediately instead of leaving
      // it on screen until the request completes.
      this.ns = null;
      this.destroyVisualizer();
      this.clearWrapper();

      let fetched: INoteSequence;
      try {
        fetched = await mm.urlToNoteSequence(src);
      } catch (error) {
        if (version === this.requestVersion) {
          this.clearWrapper();
        }
        return;
      }
      if (version !== this.requestVersion) {
        // A newer src/type/config request superseded this one.
        return;
      }
      this.ns = fetched;
      ns = fetched;
    }

    if (version !== this.requestVersion) {
      return;
    }

    // Release the previous Magenta visualizer (and its DOM) before building a
    // new one, so that an old instance cannot keep drawing into (or clearing
    // active notes on) the new score.
    this.destroyVisualizer();
    this.clearWrapper();

    if (!ns) {
      return;
    }

    if (!ns.totalTime) {
      // Magenta's visualizers require a total time; refuse to build one that
      // would throw in a way escaping the async task.
      return;
    }

    try {
      if (this.type === 'piano-roll') {
        this.wrapper.classList.add('piano-roll-visualizer');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        this.wrapper.appendChild(svg);
        this.visualizer = new mm.PianoRollSVGVisualizer(ns, svg, this._config);
      } else if (this.type === 'waterfall') {
        this.wrapper.classList.add('waterfall-visualizer');
        this.visualizer = new mm.WaterfallSVGVisualizer(ns, this.wrapper, this._config);
      } else if (this.type === 'staff') {
        this.wrapper.classList.add('staff-visualizer');
        const div = document.createElement('div');
        this.wrapper.appendChild(div);
        this.visualizer = new mm.StaffSVGVisualizer(ns, div, this._config);
      }
    } catch (error) {
      if (version !== this.requestVersion) {
        return;
      }
      this.destroyVisualizer();
      this.clearWrapper();
      // Keep the error visible in the console, as the element has no error UI.
      console.error('Failed to render MIDI visualization', error);
    }
  }

  /**
   * Detach the current Magenta visualizer without touching `ns`, so it can no
   * longer receive `redraw` / `clearActiveNotes` calls from a player.
   */
  protected destroyVisualizer() {
    const visualizer = this.visualizer;
    this.visualizer = null;
    if (visualizer) {
      try {
        visualizer.clearActiveNotes();
      } catch (error) {
        // The underlying DOM may already be detached; nothing else to release.
      }
    }
  }

  protected clearWrapper() {
    if (!this.wrapper) {
      return;
    }
    this.wrapper.innerHTML = '';
    this.wrapper.classList.remove(
        'piano-roll-visualizer', 'waterfall-visualizer', 'staff-visualizer');
  }

  reload() {
    // Force an immediate rebuild from the current note sequence (or a fresh
    // fetch if `src` is set), discarding any request still in flight.
    this.requestVersion++;
    if (this.initTimeout != null) {
      clearTimeout(this.initTimeout);
      this.initTimeout = null;
    }
    void this.initVisualizerNow();
  }

  redraw(activeNote?: NoteSequence.INote) {
    if (this.visualizer) {
      this.visualizer.redraw(activeNote, activeNote != null);
    }
  }

  clearActiveNotes() {
    if (this.visualizer) {
      this.visualizer.clearActiveNotes();
    }
  }

  get noteSequence() {
    return this.ns;
  }

  set noteSequence(value: INoteSequence | null) {
    if (this.ns == value) {
      return;
    }
    this.ns = value;
    this.removeAttribute('src');  // Triggers initVisualizer only if src was present.
    this.initVisualizer();
  }

  get src() {
    return this.getAttribute('src');
  }

  set src(value: string | null) {
    this.ns = null;
    this.setOrRemoveAttribute('src', value);  // Triggers initVisualizer only if src was present.
    this.initVisualizer();
  }

  get type() {
    let value = this.getAttribute('type');
    if ((VISUALIZER_TYPES as readonly string[]).indexOf(value) < 0) {
      value = 'piano-roll';
    }
    return value as VisualizerType;
  }

  set type(value: VisualizerType) {
    if (value != null && VISUALIZER_TYPES.indexOf(value) < 0) {
      throw new Error(
          `Unknown visualizer type ${value}. Allowed values: ${VISUALIZER_TYPES.join(', ')}`);
    }
    this.setOrRemoveAttribute('type', value);
  }

  get config() {
    return this._config;
  }

  set config(value: mm.VisualizerConfig) {
    this._config = value;
    this.initVisualizer();
  }

  protected setOrRemoveAttribute(name: string, value: string) {
    if (value == null) {
      this.removeAttribute(name);
    } else {
      this.setAttribute(name, value);
    }
  }
}
