import { Color } from "./Color";
import { ALL_CHANNELS, type FilterTarget, type Channels } from "./Filters";
import { packRgba } from "./Image";
import { state } from "./State";
import type { Sprite } from "./Sprite";

export type Scope = 'cel' | 'layer' | 'frame' | 'all' | 'range';

export const SCOPES: [Scope, string][] = [
  ['cel', 'Current cel'],
  ['layer', 'All frames of this layer'],
  ['frame', 'All layers of this frame'],
  ['all', 'Everything'],
  ['range', 'Timeline selection'],
];

/**
 * The cels a scope touches. An empty timeline selection (or no range at all)
 * falls back to the current cel instead of throwing or applying to nothing.
 */
export function scopeCels(sprite: Sprite, scope: Scope): [number, number][] {
  const layers = sprite.layers.map((_, i) => i), frames = sprite.frames.map((_, i) => i);
  const fallback: [number, number][] = [[sprite.layer, sprite.frame]];
  switch (scope) {
    case 'layer': return frames.map(f => [sprite.layer, f]);
    case 'frame': return layers.map(l => [l, sprite.frame]);
    case 'all': return layers.flatMap(l => frames.map(f => [l, f] as [number, number]));
    case 'range': {
      if (!sprite.range) return fallback;
      const cels = sprite.selectedCels
        .filter(([l, f]) => l >= 0 && l < sprite.layers.length && f >= 0 && f < sprite.frames.length);
      return cels.length ? cels : fallback;
    }
    default: return fallback;
  }
}

export const toColor = (c: Color) => {
  const [r, g, b, a] = c.rgba;
  return packRgba(r, g, b, Math.round(a * 255));
};

/**
 * The single place a filter target is built. The same builder feeds the live
 * preview and the batch application, so pixel source, selection mask, tiled
 * sampling and alpha locking can never drift between the two paths.
 *
 * Every field comes from the cel's own layer and the current sprite state —
 * never from the active layer, since batch scopes visit other layers too.
 */
export function filterTarget(sprite: Sprite, tiledX: boolean, tiledY: boolean, layer: number, frame: number, data?: Uint32Array): FilterTarget {
  const mask = sprite.mask && !sprite.mask.empty ? sprite.mask : null;
  return {
    w: sprite.width,
    h: sprite.height,
    data: data ?? sprite.canvasPixels(layer, frame),
    mask,
    tiledX,
    tiledY,
    lockAlpha: !!sprite.layers[layer]?.background,
  };
}

/** Target of one cel, using the live editor's tiled-sampling toggles */
export function celFilterTarget(sprite: Sprite, layer = sprite.layer, frame = sprite.frame, data?: Uint32Array): FilterTarget {
  return filterTarget(sprite, state.tiledX, state.tiledY, layer, frame, data);
}

/**
 * Preview scheduling. Every request gets a generation id; a stale timeout
 * (parameter changed, preview switched off, dialog closed, cel switched) can
 * never overwrite a newer preview, and the preview buffer is cleared at once
 * instead of lingering until the debounce fires.
 */
let previewSeq = 0;

export function clearFilterPreview(): void {
  previewSeq++;
  state.filterPreview = null;
}

/** Schedules the current cel's preview; cancels any preview scheduled earlier */
export function scheduleFilterPreview(
  run: (t: FilterTarget, ch: Channels) => Uint32Array,
  ch: Channels,
  delay = 60,
): void {
  const { sprite } = state;
  const seq = ++previewSeq;
  state.filterPreview = null;
  const cel = sprite.getCel();
  if (!cel) return;
  const layer = sprite.layer, frame = sprite.frame;
  setTimeout(() => {
    if (seq !== previewSeq) return;
    // The dialog may have moved to another cel while the timeout was pending
    if (state.sprite !== sprite || sprite.layer !== layer || sprite.frame !== frame) return;
    const target = celFilterTarget(sprite, layer, frame);
    state.filterPreview = { layer, frame, data: run(target, ch) };
  }, delay);
}

/** Applies a filter to the cels of `scope` as one undo step; used by the dialogs and by commands run with arguments */
export function applyFilter(title: string, run: (t: FilterTarget, ch: Channels) => Uint32Array, scope: Scope = 'cel', ch: Channels = ALL_CHANNELS) {
  const { sprite } = state;
  const effectiveScope = scope === 'range' && !sprite.range ? 'cel' : scope;
  const cels = scopeCels(sprite, effectiveScope);
  // Preview state belongs to the dialog run; a confirmed application starts clean
  clearFilterPreview();
  sprite.applyFilter(
    title,
    (data, _mask, layer, frame) => run(celFilterTarget(sprite, layer, frame, data), ch),
    cels,
  );
  state.save();
}
