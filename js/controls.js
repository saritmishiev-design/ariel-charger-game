// Touch pedals, H-pattern shifter, tilt steering (DeviceOrientation), touch wheel & keyboard.
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

/**
 * Multi-touch-safe "hold" control (pedal, slider, button). Each finger is tracked by its own
 * Touch.identifier (touch events) or pointerId (mouse / pen), so steering with one finger while
 * holding GAS with another can never leave a pedal stuck on:
 *  • touchend / touchcancel remove exactly the fingers that lifted (changedTouches);
 *  • every touch event anywhere on the page re-checks the fingers still on the glass (e.touches)
 *    and drops any this control still thinks is down — so a lost touchend (iOS does lose them when
 *    a finger slides off the button, during a system gesture or a multi-finger swipe) is healed
 *    by the very next touch;
 *  • pointerup / pointercancel / lostpointercapture are listened for on the window, so a mouse
 *    released outside the control still lets go;
 *  • release() (window blur, page hidden, menu) clears everything.
 * Touch events take priority where they exist; pointer events then only drive mouse and pen.
 */
const HAS_TOUCH = typeof window !== 'undefined' && 'ontouchstart' in window;
const allTrackers = new Set();
if (HAS_TOUCH) {
  const heal = (e) => { for (const t of allTrackers) t.reconcile(e.touches); };
  // Capture phase on the document: runs even if a control stops propagation or the finger is elsewhere
  for (const ev of ['touchstart', 'touchend', 'touchcancel']) document.addEventListener(ev, heal, { capture: true, passive: true });
}

export function holdTracker(el, { value = () => 1, onChange, onPress, register } = {}) {
  const held = new Map();   // key ('t<id>' touch, 'p<id>' pointer) → value
  const emit = () => onChange && onChange([...held.values()], held.size);
  const t = {
    get size() { return held.size; },
    release() { if (held.size) { held.clear(); emit(); } },
    reconcile(touches) {
      if (!held.size) return;
      const live = new Set();
      for (let i = 0; i < touches.length; i++) live.add(`t${touches[i].identifier}`);
      let changed = false;
      for (const k of [...held.keys()]) if (k[0] === 't' && !live.has(k)) { held.delete(k); changed = true; }
      if (changed) emit();
    },
  };
  if (HAS_TOUCH) {
    el.addEventListener('touchstart', (e) => {
      e.preventDefault();
      for (const tc of e.changedTouches) held.set(`t${tc.identifier}`, value(tc.clientY, tc.clientX));
      onPress && onPress();
      emit();
    }, { passive: false });
    // A touch keeps reporting to the element it started on, even after sliding outside it
    el.addEventListener('touchmove', (e) => {
      e.preventDefault();
      let changed = false;
      for (const tc of e.changedTouches) {
        const k = `t${tc.identifier}`;
        if (held.has(k)) { held.set(k, value(tc.clientY, tc.clientX)); changed = true; }
      }
      if (changed) emit();
    }, { passive: false });
    const end = (e) => {
      let changed = false;
      for (const tc of e.changedTouches) changed = held.delete(`t${tc.identifier}`) || changed;
      t.reconcile(e.touches);
      if (changed) emit();
    };
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
  }
  const isTouchPtr = (e) => HAS_TOUCH && e.pointerType === 'touch';
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (isTouchPtr(e)) return;
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
    held.set(`p${e.pointerId}`, value(e.clientY, e.clientX));
    onPress && onPress();
    emit();
  });
  window.addEventListener('pointermove', (e) => {
    const k = `p${e.pointerId}`;
    if (!held.has(k)) return;
    held.set(k, value(e.clientY, e.clientX));
    emit();
  });
  const pend = (e) => { if (held.delete(`p${e.pointerId}`)) emit(); };
  for (const ev of ['pointerup', 'pointercancel']) window.addEventListener(ev, pend);
  el.addEventListener('lostpointercapture', pend);
  allTrackers.add(t);
  register && register(t);
  return t;
}

// Shifter slots: [column, row(-1 top / +1 bottom)] → gear. An n-speed H-pattern: 1/2 in the
// first plane, 3/4 in the next … and reverse in the slot after the top gear.
function makeSlots(n) {
  const slots = [];
  for (let g = 1; g <= n + 1; g++) slots.push({ gear: g > n ? -1 : g, col: Math.floor((g - 1) / 2), row: g % 2 ? -1 : 1 });
  return slots;
}

export class Controls {
  constructor({ onGear, onIgnition, haptic }) {
    this.onGear = onGear;
    this.onIgnition = onIgnition;
    this.haptic = haptic || (() => {});
    this.pedals = { gas: 0, brake: 0, clutch: 0 };
    this.gasMode = 'slider';   // 'slider' (analog 0-100 %, finger height) or 'pedal'
    this.keys = new Set();
    this.steerMode = 'tilt';
    this.tiltRange = 32;          // degrees of phone rotation for full lock
    this.tiltDeadzone = 4;        // ±4° around centre does nothing (kills hand tremor and bumps)
    this.tiltCenter = 0;
    this.tiltRaw = 0;
    this.tiltSmooth = 0;          // filtered steering output, -1..1
    this.tiltSeen = false;
    this.touchSteer = 0;
    this.keySteer = 0;
    this.enabled = true;
    this.trackers = [];

    this.bindPedal('gas');
    this.bindPedal('brake');
    this.bindPedal('clutch');
    this.bindShifter();
    this.bindWheel();
    this.bindKeyboard();
    window.addEventListener('deviceorientation', (e) => this.onOrientation(e));
    // Anything that can swallow a finger's touchend resets every pedal to 0 %
    const lost = () => this.releaseAll();
    window.addEventListener('blur', lost);
    window.addEventListener('pagehide', lost);
    document.addEventListener('visibilitychange', () => { if (document.hidden) lost(); });
  }

  // ---------------- Tilt ----------------
  static async requestTiltPermission() {
    try {
      const DOE = window.DeviceOrientationEvent;
      if (DOE && typeof DOE.requestPermission === 'function') {
        const r = await DOE.requestPermission();
        return r === 'granted';
      }
      return !!DOE;
    } catch (e) { return false; }
  }

  onOrientation(e) {
    if (e.beta == null || e.gamma == null) return;
    const d2r = Math.PI / 180;
    const b = e.beta * d2r, g = e.gamma * d2r;
    // Earth "up" expressed in device coordinates (W3C Z-X'-Y'' Euler angles)
    const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b);
    const ang = ((screen.orientation && screen.orientation.angle) ?? window.orientation ?? 0) * d2r;
    // Rotate into screen coordinates
    const sx = ux * Math.cos(ang) - uy * Math.sin(ang);
    const sy = ux * Math.sin(ang) + uy * Math.cos(ang);
    if (Math.hypot(sx, sy) < 0.15) return;   // phone lying flat: keep last value
    // Angle of "up" within the screen plane: rotating the phone clockwise (steer right) → negative
    this.tiltRaw = Math.atan2(sx, sy) / d2r;
    this.tiltSeen = true;
  }

  calibrate() { this.tiltCenter = this.tiltRaw; this.tiltSmooth = 0; }

  // ---------------- Pedals ----------------
  bindPedal(name) {
    const el = document.getElementById(`pedal-${name}`);
    const fill = el.querySelector('.fill');
    const pct = name === 'gas' ? el.querySelector('.pct') : null;
    const valueFor = (y) => {
      const r = el.getBoundingClientRect();
      const rel = clamp((y - r.top) / r.height, 0, 1);
      // Throttle slider: the finger's height is the throttle, 0 % at the bottom to 100 % at the top
      if (name === 'gas' && this.gasMode === 'slider') return clamp((1 - rel - 0.05) / 0.88, 0, 1);
      // Pedal: upper part feathers it, the lower 35 % is flat-out
      return clamp(0.3 + 0.7 * rel / 0.65, 0.3, 1);
    };
    const render = (v, any) => {
      this.pedals[name] = v;
      fill.style.transform = `scaleY(${v})`;
      el.classList.toggle('down', any);
      if (pct) { pct.textContent = any ? `${Math.round(v * 100)}%` : ''; el.style.setProperty('--v', v.toFixed(3)); }
    };
    holdTracker(el, {
      value: (y) => valueFor(y),
      onChange: (vals) => {
        let v = 0;
        for (const x of vals) v = Math.max(v, x);
        render(v, vals.length > 0);
      },
      onPress: () => { if (name === 'clutch') this.haptic(8); },
      register: (t) => this.trackers.push(t),
    });
  }

  /** Drop every held pedal / button (focus lost, app hidden, menu opened). */
  releaseAll() {
    for (const t of this.trackers) t.release();
    this.touchSteer = 0;
  }

  // ---------------- Shifter ----------------
  /** Lay the H-pattern out for an n-speed box (1–8 forward gears + R). */
  setGearCount(n) {
    n = Math.max(1, Math.min(8, n | 0));
    this.gearCount = n;
    this.slots = makeSlots(n);
    this.cols = Math.floor(n / 2) + 1;
    const el = this.shifterEl;
    if (!el) return;
    const cx = (c) => (c * 2 + 1) / (2 * this.cols);
    const xs = Array.from({ length: this.cols }, (_, c) => 120 * cx(c));
    const svg = el.querySelector('svg');
    svg.innerHTML = `<path d="${xs.map(x => `M${x.toFixed(1)} 19 V101`).join(' ')} M${xs[0].toFixed(1)} 60 H${xs[xs.length - 1].toFixed(1)}" />`;
    el.querySelectorAll('b').forEach(b => b.remove());
    for (const sl of this.slots) {
      const b = document.createElement('b');
      b.style.left = `${(cx(sl.col) * 100).toFixed(2)}%`;
      b.style.top = sl.row < 0 ? '6%' : '94%';
      b.textContent = sl.gear === -1 ? 'R' : String(sl.gear);
      if (sl.gear === -1) b.className = 'rev';
      el.insertBefore(b, this.knobEl);
    }
    el.style.setProperty('--cols', this.cols);
    if (this.renderKnob && this.shift) this.forceNeutral();
  }

  bindShifter() {
    const el = document.getElementById('shifter');
    const knob = document.getElementById('knob');
    this.shifterEl = el;
    this.knobEl = knob;
    const st = { mode: 'neutral', col: 1, x: 0.5, y: 0.5, ptr: null, dragOff: [0, 0] };
    this.shift = st;
    if (!this.slots) this.setGearCount(5);
    const colX = (c) => (c * 2 + 1) / (2 * this.cols);
    this.colX = colX;
    const TOP = 0.16, BOT = 0.84, MID = 0.5;

    const render = () => {
      knob.style.left = `${st.x * 100}%`;
      knob.style.top = `${st.y * 100}%`;
    };
    this.renderKnob = render;

    const slotAt = () => {
      if (st.mode !== 'column') return 0;
      const pick = (row) => { const s = this.slots.find(x => x.col === st.col && x.row === row); return s ? s.gear : 0; };
      if (st.y <= TOP + 0.1) return pick(-1);
      if (st.y >= BOT - 0.1) return pick(1);
      return 0;
    };

    const applyGear = () => {
      const g = slotAt();
      if (g === this.currentGear) return;
      const ok = this.onGear(g);
      if (ok) {
        this.currentGear = g;
        if (g !== 0) this.haptic(18);
      } else {
        // Grind: knob kicked back out of the gate
        st.y = this.slots.find(s => s.gear === g).row === 1 ? MID + 0.12 : MID - 0.12;
        el.classList.remove('grind'); void el.offsetWidth; el.classList.add('grind');
        this.haptic([30, 20, 30, 20, 30]);
        if (this.currentGear !== 0) { this.onGear(0); this.currentGear = 0; }
        st.ptr = null;
      }
      render();
    };

    const move = (nx, ny) => {
      if (st.mode === 'neutral') {
        const last = this.cols - 1;
        st.x = clamp(nx, colX(0), colX(last));
        st.y = MID;
        let best = 0, bd = 9;
        for (let c = 0; c <= last; c++) { const d = Math.abs(st.x - colX(c)); if (d < bd) { bd = d; best = c; } }
        if (Math.abs(ny - MID) > 0.1 && bd < 0.42 / this.cols) {
          st.mode = 'column'; st.col = best; st.x = colX(best);
        }
      }
      if (st.mode === 'column') {
        st.x = colX(st.col);
        st.y = clamp(ny, TOP, BOT);
        if (Math.abs(st.y - MID) < 0.06 && Math.abs(nx - colX(st.col)) > 0.27 / this.cols) {
          st.mode = 'neutral'; st.y = MID; st.x = clamp(nx, colX(0), colX(this.cols - 1));
        }
      }
      render();
      applyGear();
    };
    this.moveKnob = move;

    el.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const nx = (ev.clientX - r.left) / r.width, ny = (ev.clientY - r.top) / r.height;
      const kd = Math.hypot((nx - st.x) * r.width, (ny - st.y) * r.height);
      el.setPointerCapture(ev.pointerId);
      st.ptr = ev.pointerId;
      if (kd > 42) {
        // Tap-to-shift: jump through neutral straight into the touched slot
        const slot = this.slots.reduce((a, s) => {
          const d = Math.hypot(nx - colX(s.col), ny - (s.row < 0 ? TOP : BOT));
          return d < a.d ? { s, d } : a;
        }, { s: null, d: 9 });
        if (slot.d < 0.22) {
          st.mode = 'neutral'; st.y = MID;
          if (this.currentGear !== 0) { this.onGear(0); this.currentGear = 0; }
          move(colX(slot.s.col), MID);
          move(colX(slot.s.col), slot.s.row < 0 ? TOP : BOT);
          st.dragOff = [0, 0];
          return;
        }
        if (Math.abs(ny - MID) < 0.15) { st.mode = 'neutral'; move(nx, MID); }
      }
      st.dragOff = [st.x - nx, st.y - ny];
    });
    el.addEventListener('pointermove', (ev) => {
      if (st.ptr !== ev.pointerId) return;
      const r = el.getBoundingClientRect();
      move((ev.clientX - r.left) / r.width + st.dragOff[0], (ev.clientY - r.top) / r.height + st.dragOff[1]);
    });
    const end = (ev) => {
      if (st.ptr !== ev.pointerId) return;
      st.ptr = null;
      if (st.mode === 'column' && slotAt() === 0) { st.y = MID; render(); }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    this.currentGear = 0;
    render();
  }

  /** Programmatic shift (keyboard): positions the knob too. */
  selectGear(g) {
    const st = this.shift;
    const colX = this.colX;
    if (this.currentGear !== 0) { this.onGear(0); this.currentGear = 0; }
    st.mode = 'neutral'; st.y = 0.5;
    if (g === 0) { this.renderKnob(); return; }
    const s = this.slots.find(x => x.gear === g);
    if (!s) { this.renderKnob(); return; }
    this.moveKnob(colX(s.col), 0.5);
    this.moveKnob(colX(s.col), s.row < 0 ? 0.16 : 0.84);
  }

  /** Force knob to neutral (e.g. after reset). */
  forceNeutral() {
    this.shift.mode = 'neutral'; this.shift.y = 0.5; this.shift.x = 0.5;
    this.currentGear = 0;
    this.renderKnob();
  }

  // ---------------- Touch wheel ----------------
  bindWheel() {
    const el = document.getElementById('touchwheel');
    const thumb = el.querySelector('.thumb');
    // The first finger down owns the wheel; its horizontal offset from the centre is the lock
    holdTracker(el, {
      value: (y, x) => {
        const r = el.getBoundingClientRect();
        return -clamp((x - (r.left + r.width / 2)) / (r.width / 2), -1, 1);
      },
      onChange: (vals) => { this.touchSteer = vals.length ? vals[0] : 0; },
      register: (t) => this.trackers.push(t),
    });
    this.wheelThumb = thumb;
  }

  // ---------------- Keyboard (desktop testing) ----------------
  bindKeyboard() {
    window.addEventListener('keydown', (e) => {
      if (e.repeat) return;
      const k = e.key.toLowerCase();
      this.keys.add(k);
      if ('12345678'.includes(k) && k.length === 1 && +k <= this.gearCount) this.selectGear(+k);
      else if (k === 'r') this.selectGear(-1);
      else if (k === 'n' || k === '0') this.selectGear(0);
      else if (k === 'i' || k === 'enter') this.onIgnition();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
    window.addEventListener('blur', () => this.keys.clear());
  }

  clutchNow() {
    const kc = this.keys.has(' ') || this.keys.has('shift') ? 1 : 0;
    return this.enabled ? Math.max(this.pedals.clutch, kc) : 0;
  }

  /** Sample all inputs for this frame. */
  read(dt) {
    const k = this.keys;
    const kGas = k.has('arrowup') || k.has('w') ? 1 : 0;
    const kBrake = k.has('arrowdown') || k.has('s') ? 1 : 0;
    const kClutch = k.has(' ') || k.has('shift') ? 1 : 0;
    const kl = k.has('arrowleft') || k.has('a'), kr = k.has('arrowright') || k.has('d');
    const kt = (kl ? 1 : 0) - (kr ? 1 : 0);
    this.keySteer += clamp(kt - this.keySteer, -dt * 4, dt * 4);
    if (!kl && !kr) this.keySteer *= Math.max(0, 1 - dt * 8);

    let steer = 0;
    if (this.steerMode === 'tilt' && this.tiltSeen) {
      let a = this.tiltRaw - this.tiltCenter;
      if (a > 180) a -= 360; if (a < -180) a += 360;
      // Wide deadzone, then rescale so steering still starts from zero at its edge
      const dz = this.tiltDeadzone;
      const mag = Math.max(0, Math.abs(a) - dz) / Math.max(1, this.tiltRange - dz);
      // Progressive curve, slightly soft near centre, then strong: ~15° ≈ 1/3 lock, ~20° ≈ half,
      // ~25° ≈ 3/4 and full lock at 32°. The speed-capped lock in vehicle.js keeps the same tilt
      // safe on the straights.
      const target = Math.sign(a) * Math.pow(Math.min(1, mag), 1.15);
      // Light smoothing (≈0.15 s) and ~0.55 s from centre to full lock; unwinding is faster
      const k = 1 - Math.exp(-dt / 0.15);
      const unwinding = Math.abs(target) < Math.abs(this.tiltSmooth) || Math.sign(target) !== Math.sign(this.tiltSmooth);
      const rate = (unwinding ? 2.6 : 1.8) * dt;
      this.tiltSmooth += clamp((target - this.tiltSmooth) * k, -rate, rate);
      steer = this.tiltSmooth;
    } else if (this.steerMode === 'touch') {
      steer = this.touchSteer;
    }
    if (Math.abs(this.keySteer) > 0.01) steer = this.keySteer;
    if (this.wheelThumb) this.wheelThumb.style.transform = `translateX(${-this.touchSteer * 100}%)`;

    return {
      throttle: this.enabled ? Math.max(this.pedals.gas, kGas) : 0,
      brake: this.enabled ? Math.max(this.pedals.brake, kBrake) : 0,
      clutch: this.enabled ? Math.max(this.pedals.clutch, kClutch) : 0,
      steer: this.enabled ? steer : 0,
    };
  }
}
