'use strict';
// Corner-pin calibration: drag the 4 corners of the game onto your wall.
// The whole game canvas is warped with a CSS matrix3d homography, so it
// stays playable while distorted. Mouse input is un-warped with the inverse.
//
// Calibration is a session-level setting, not an editor-only mode:
//   • the warp stays applied in every state (title / edit / play);
//   • `active` only controls the draggable corner overlay, and can be
//     toggled from the editor or from inside a match with C;
//   • corners persist with the arena (and mirror to the legacy key) so a
//     page reload restores the same projection.

const Calib = {
  KEY: 'wallbrawl_calib',
  corners: null,
  custom: false,
  active: false,
  H: null,
  invH: null,
  stage: null,
  handleEls: [],
  dragging: -1,

  init() {
    this.stage = document.getElementById('stage');
    const wrap = document.getElementById('handles');
    for (let i = 0; i < 4; i++) {
      const el = document.createElement('div');
      el.className = 'handle';
      wrap.appendChild(el);
      this.handleEls.push(el);
      el.addEventListener('pointerdown', e => {
        this.dragging = i;
        try { el.setPointerCapture(e.pointerId); } catch (err) {}
        e.stopPropagation();
        e.preventDefault();
      });
      el.addEventListener('pointermove', e => {
        if (this.dragging !== i) return;
        // keep corners on-screen so they can't be lost
        this.corners[i] = [
          clamp(e.clientX, 6, window.innerWidth - 6),
          clamp(e.clientY, 6, window.innerHeight - 6),
        ];
        this.custom = true;
        this.apply();
        this.save(); // corners survive a reload even mid-drag
      });
      const end = () => { this.dragging = -1; };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('lostpointercapture', end);
    }
    // A pointerup outside a handle should never leave a stale drag behind.
    window.addEventListener('pointerup', () => { this.dragging = -1; });
    window.addEventListener('blur', () => { this.dragging = -1; });

    // Prefer the calibration saved with the arena; fall back to the legacy
    // standalone key so existing installs keep their pin.
    let fromLegacy = false;
    if (!this.restore(ArenaStore.current && ArenaStore.current.calib)) {
      try {
        const raw = localStorage.getItem(this.KEY);
        if (raw) fromLegacy = this.restore(JSON.parse(raw));
      } catch (e) {}
    }
    if (!this.corners) {
      this.fit(); // no saved pin anywhere: centered rectangle
    } else if (!this.custom) {
      this.fit(); // default (auto-fit) pin is recomputed for this window size
    } else {
      if (fromLegacy) this.syncArena(); // migrate old standalone pin into the arena
      else this.persistLegacy();        // keep the legacy mirror in step with the arena
      this.apply();
    }
    window.addEventListener('resize', () => { if (!this.custom) this.fit(); else this.apply(); });
    this.apply();
  },

  validCorners(c) {
    return Array.isArray(c) && c.length === 4 && c.every(p =>
      Array.isArray(p) && p.length >= 2 && isFinite(p[0]) && isFinite(p[1]));
  },

  // Snapshot for storage / arena export.
  data() {
    return {
      corners: this.corners ? this.corners.map(p => [p[0], p[1]]) : null,
      custom: !!this.custom,
    };
  },

  // Adopt saved calibration without touching localStorage. Returns true on success.
  restore(d) {
    if (!d || !this.validCorners(d.corners)) return false;
    this.corners = d.corners.map(p => [Number(p[0]), Number(p[1])]);
    this.custom = !!d.custom;
    return true;
  },

  fit() {
    const vw = window.innerWidth, vh = window.innerHeight;
    const sc = Math.min(vw / W, vh / H) * 0.97;
    const w = W * sc, h = H * sc;
    const x = (vw - w) / 2, y = (vh - h) / 2;
    this.corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    this.custom = false;
    this.apply();
    this.save();
  },

  apply() {
    if (!this.stage) return;
    this.H = computeH([[0, 0], [W, 0], [W, H], [0, H]], this.corners);
    this.invH = invertH(this.H);
    // The warp is always applied; only the corner handles are conditional.
    this.stage.style.transform = matrix3d(this.H);
    this.handleEls.forEach((el, i) => {
      el.style.left = this.corners[i][0] + 'px';
      el.style.top = this.corners[i][1] + 'px';
      el.style.display = this.active ? 'block' : 'none';
    });
  },

  save() {
    this.persistLegacy();
    this.syncArena();
  },

  persistLegacy() {
    try { localStorage.setItem(this.KEY, JSON.stringify(this.data())); } catch (e) {}
  },

  // Keep the projection in the arena payload too, so exports/imports and
  // `ArenaStore.save()` carry it alongside the level.
  syncArena() {
    if (typeof ArenaStore === 'undefined' || !ArenaStore.current) return;
    ArenaStore.current.calib = this.data();
    ArenaStore.save();
  },

  // Adopt the calibration attached to the current arena (used after import);
  // if it has none, keep the live pin and write it into the new arena.
  syncFromArena() {
    if (this.restore(ArenaStore.current && ArenaStore.current.calib)) {
      this.apply();
      this.persistLegacy();
      return true;
    }
    this.syncArena();
    return false;
  },

  // Toggle the draggable overlay. The warp itself is never removed here, so
  // closing the layer (C / Esc) leaves the match exactly as warped as before.
  setActive(v) {
    this.active = !!v;
    if (!this.active) this.dragging = -1;
    this.apply();
  },

  // Drop only transient interaction state (used on title / new match);
  // corners, custom and the applied warp are preserved.
  resetTransient() {
    this.setActive(false);
  },

  worldFromClient(x, y) { return applyH(this.invH, x, y); },
};
