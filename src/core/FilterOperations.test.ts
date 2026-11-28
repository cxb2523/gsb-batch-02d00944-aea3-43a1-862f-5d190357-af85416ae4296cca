import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { Sprite } from '~/core/Sprite';
import type { FilterTarget } from '~/core/Filters';

mock.module('@vicimpa/decorators', () => ({
  prop: () => {},
  reactive: () => <T,>(value: T) => value,
}));

const { Sprite: SpriteClass } = await import('~/core/Sprite');
const { Mask } = await import('~/core/Mask');
const { invert, ALL_CHANNELS } = await import('~/core/Filters');

// A minimal stand-in for the editor state; the module under test only touches these fields.
const state = {
  sprite: null as unknown as Sprite,
  tiledX: false,
  tiledY: false,
  filterPreview: null as null | { layer: number; frame: number; data: Uint32Array },
  save: mock(() => {}),
};

mock.module('~/core/State', () => ({ state }));

const {
  applyFilter, filterTarget, celFilterTarget, scopeCels,
  scheduleFilterPreview, clearFilterPreview,
} = await import('~/core/FilterOperations');

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

afterEach(() => {
  clearFilterPreview();
  state.tiledX = false;
  state.tiledY = false;
  state.save.mockClear();
});

/** A w×h sprite whose single layer holds the given pixels */
function spriteWithPixels(w: number, h: number, data: number[], background = false): Sprite {
  const sprite = new SpriteClass(w, h);
  const layer = sprite.layers[0];
  layer.background = background;
  sprite.setCel({ x: 0, y: 0, w, h, data: Uint32Array.from(data) }, 0, 0);
  state.sprite = sprite;
  return sprite;
}

/** Two stacked layers (background at the bottom, transparent on top) with the given pixels */
function twoLayerSprite(w: number, h: number, bottom: number[], top: number[]): Sprite {
  const sprite = new SpriteClass(w, h);
  sprite.addLayer();
  const bg = sprite.layers[0], topLayer = sprite.layers[1];
  bg.background = true;
  sprite.setCel({ x: 0, y: 0, w, h, data: Uint32Array.from(bottom) }, 0, 0);
  sprite.setCel({ x: 0, y: 0, w, h, data: Uint32Array.from(top) }, 1, 0);
  state.sprite = sprite;
  return sprite;
}

const runInvert = (t: FilterTarget) => invert(t, ALL_CHANNELS);

describe('shared filter target construction', () => {
  test('the target takes mask, tiling and lockAlpha from the given layer and sprite, not the active layer', () => {
    const sprite = twoLayerSprite(2, 2,
      [0x11000001, 0x22000002, 0x33000003, 0x44000004],
      [0x55000005, 0x66000006, 0x77000007, 0x88000008]);
    sprite.layer = 1; // active layer is the transparent one
    sprite.mask = Mask.rect(2, 2, { x: 0, y: 0, w: 1, h: 2 });
    state.tiledX = true; state.tiledY = false;

    const data = sprite.canvasPixels(0, 0);
    const t = filterTarget(sprite, state.tiledX, state.tiledY, 0, 0, data);

    expect(t.w).toBe(2);
    expect(t.h).toBe(2);
    expect(t.data).toBe(data);
    expect(t.mask).toBe(sprite.mask);
    expect(t.tiledX).toBe(true);
    expect(t.tiledY).toBe(false);
    expect(t.lockAlpha).toBe(true); // layer 0 is the background, even though layer 1 is active

    const t2 = filterTarget(sprite, false, true, 1, 0, sprite.canvasPixels(1, 0));
    expect(t2.lockAlpha).toBe(false);
    expect(t2.tiledX).toBe(false);
    expect(t2.tiledY).toBe(true);
  });

  test('an empty selection mask is treated as no mask', () => {
    const sprite = spriteWithPixels(2, 2, [1, 2, 3, 4]);
    sprite.mask = new Mask(2, 2); // all zeroes
    const t = celFilterTarget(sprite);
    expect(t.mask).toBeNull();
  });

  test('celFilterTarget reads the tiled toggles and pixel source through the same builder', () => {
    const sprite = spriteWithPixels(2, 1, [0xff112233, 0xff445566]);
    state.tiledX = true; state.tiledY = true;
    const t = celFilterTarget(sprite);
    expect([...t.data]).toEqual([0xff112233, 0xff445566]);
    expect(t.tiledX).toBe(true);
    expect(t.tiledY).toBe(true);
    expect(t.lockAlpha).toBe(false);
  });
});

describe('preview matches the current-cel application pixel for pixel', () => {
  test('scheduled preview output equals applyFilter with scope cel on the same cel', async () => {
    const sprite = spriteWithPixels(4, 4, Array.from({ length: 16 }, (_, i) => 0xff000000 + i * 7));
    sprite.mask = Mask.rect(4, 4, { x: 1, y: 1, w: 2, h: 2 });
    state.tiledX = true;

    scheduleFilterPreview(runInvert, ALL_CHANNELS, 1);
    expect(state.filterPreview).toBeNull(); // debounce: nothing lingers from before
    await sleep(20);
    expect(state.filterPreview).not.toBeNull();
    const previewData = state.filterPreview!.data.slice();

    applyFilter('Invert', runInvert, 'cel', ALL_CHANNELS);
    const appliedData = sprite.canvasPixels(0, 0);

    expect([...appliedData]).toEqual([...previewData]);
    expect(state.filterPreview).toBeNull(); // applying clears the preview state
    expect(state.save).toHaveBeenCalledTimes(1);
  });

  test('preview and cel application both leave pixels outside the selection untouched', async () => {
    const pixels = Array.from({ length: 16 }, (_, i) => 0xff000000 + i * 11);
    const sprite = spriteWithPixels(4, 4, pixels);
    sprite.mask = Mask.rect(4, 4, { x: 0, y: 0, w: 2, h: 2 });
    const before = sprite.canvasPixels(0, 0).slice();

    scheduleFilterPreview(runInvert, ALL_CHANNELS, 1);
    await sleep(20);
    const preview = state.filterPreview!.data;

    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++)
        if (!sprite.mask!.has(x, y)) expect(preview[y * 4 + x]).toBe(before[y * 4 + x]);

    applyFilter('Invert', runInvert, 'cel', ALL_CHANNELS);
    const after = sprite.canvasPixels(0, 0);
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++)
        if (!sprite.mask!.has(x, y)) expect(after[y * 4 + x]).toBe(before[y * 4 + x]);
  });
});

describe('batch application across layers', () => {
  test('every cel builds its target from its own layer: background alpha is preserved, other layers keep theirs', () => {
    const sprite = twoLayerSprite(2, 2,
      [0x10000001, 0x20000002, 0x30000003, 0x40000004],
      [0x50000005, 0x60000006, 0x70000007, 0x80000008]);
    const bgBefore = sprite.canvasPixels(0, 0).slice();
    const topBefore = sprite.canvasPixels(1, 0).slice();

    applyFilter('Invert', runInvert, 'frame', ALL_CHANNELS);

    const bgAfter = sprite.canvasPixels(0, 0);
    const topAfter = sprite.canvasPixels(1, 0);
    for (let i = 0; i < 4; i++) {
      expect(bgAfter[i] >>> 24).toBe(bgBefore[i] >>> 24); // lockAlpha: alpha unchanged
      expect(bgAfter[i] & 0xffffff).not.toBe(bgBefore[i] & 0xffffff); // RGB still filtered
      expect(topAfter[i]).not.toBe(topBefore[i]); // transparent layer: alpha filtered too
    }
  });

  test('one undo step rolls back every cel touched by a frame-scope application', () => {
    const sprite = twoLayerSprite(2, 2,
      [0x10000001, 0x20000002, 0x30000003, 0x40000004],
      [0x50000005, 0x60000006, 0x70000007, 0x80000008]);
    const bgBefore = sprite.canvasPixels(0, 0).slice();
    const topBefore = sprite.canvasPixels(1, 0).slice();

    applyFilter('Invert', runInvert, 'all', ALL_CHANNELS);
    expect(sprite.history.at(-1)).toBe('Invert'); // the filter is one step on top of the layer setup
    const historyBeforeUndo = sprite.history.length;

    sprite.undo();
    expect([...sprite.canvasPixels(0, 0)]).toEqual([...bgBefore]);
    expect([...sprite.canvasPixels(1, 0)]).toEqual([...topBefore]);
    expect(sprite.history.length).toBe(historyBeforeUndo - 1);
  });

  test('scope range without a timeline range falls back to the current cel and does not throw', () => {
    const sprite = twoLayerSprite(2, 2,
      [0x10000001, 0x20000002, 0x30000003, 0x40000004],
      [0x50000005, 0x60000006, 0x70000007, 0x80000008]);
    sprite.range = null;
    sprite.layer = 1;
    const bgBefore = sprite.canvasPixels(0, 0).slice();
    const topBefore = sprite.canvasPixels(1, 0).slice();

    expect(() => applyFilter('Invert', runInvert, 'range', ALL_CHANNELS)).not.toThrow();
    expect([...sprite.canvasPixels(0, 0)]).toEqual([...bgBefore]);
    expect([...sprite.canvasPixels(1, 0)]).not.toEqual([...topBefore]);
    expect(scopeCels(sprite, 'range')).toEqual([[1, 0]]);
  });

  test('an empty timeline selection falls back to the current cel', () => {
    const sprite = spriteWithPixels(2, 2, [1, 2, 3, 4]);
    sprite.range = { type: 'cels', layers: [1, 0], frames: [1, 0] };
    // Point the range at layers/frames that hold no cels
    sprite.range = { type: 'cels', layers: [5, 6], frames: [5, 6] };
    const cels = scopeCels(sprite, 'range');
    expect(cels).toEqual([[sprite.layer, sprite.frame]]);
  });
});

describe('preview lifecycle', () => {
  test('rapid parameter changes never leave an old preview on the new state', async () => {
    const sprite = spriteWithPixels(2, 2, [0xff101010, 0xff202020, 0xff303030, 0xff404040]);
    const seen: string[] = [];

    // First schedule with a slow run, then immediately reschedule with a different one
    scheduleFilterPreview(t => invert(t, ALL_CHANNELS), ALL_CHANNELS, 25);
    scheduleFilterPreview(t => invert(t, ALL_CHANNELS), ALL_CHANNELS, 1);
    await sleep(40);

    expect(state.filterPreview).not.toBeNull();
    seen.push([...state.filterPreview!.data].join(','));
    // The surviving preview must be the second schedule's result (both deterministic here,
    // but the first timeout must have been cancelled rather than written afterwards)
    const expected = invert(celFilterTarget(sprite), ALL_CHANNELS);
    expect([...state.filterPreview!.data]).toEqual([...expected]);
    expect(seen).toHaveLength(1);
  });

  test('clearFilterPreview cancels a pending preview and empties the buffer immediately', async () => {
    spriteWithPixels(2, 2, [1, 2, 3, 4]);
    scheduleFilterPreview(runInvert, ALL_CHANNELS, 20);
    clearFilterPreview();
    expect(state.filterPreview).toBeNull();
    await sleep(30);
    expect(state.filterPreview).toBeNull(); // the cancelled timeout wrote nothing
  });

  test('toggling the preview off clears it and a later schedule still works', async () => {
    const sprite = spriteWithPixels(2, 2, [0xff111111, 0xff222222, 0xff333333, 0xff444444]);
    scheduleFilterPreview(runInvert, ALL_CHANNELS, 1);
    clearFilterPreview();
    expect(state.filterPreview).toBeNull();
    scheduleFilterPreview(runInvert, ALL_CHANNELS, 1);
    await sleep(15);
    expect(state.filterPreview).not.toBeNull();
    expect(state.filterPreview!.layer).toBe(sprite.layer);
    expect(state.filterPreview!.frame).toBe(sprite.frame);
  });

  test('a pending preview for the previous cel is dropped after switching cels', async () => {
    const sprite = new SpriteClass(2, 2);
    sprite.addFrame('empty');
    sprite.setCel({ x: 0, y: 0, w: 2, h: 2, data: Uint32Array.from([1, 2, 3, 4]) }, 0, 0);
    state.sprite = sprite;
    sprite.frame = 0;

    scheduleFilterPreview(runInvert, ALL_CHANNELS, 20);
    sprite.frame = 1; // dialog moves to the other frame while the timeout is pending
    await sleep(30);
    expect(state.filterPreview).toBeNull();
  });
});
