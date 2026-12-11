// Tachometer (canvas), speed, gear, shift lights, lap timing, toasts.

export function fmtTime(t) {
  if (t == null || !isFinite(t)) return '--:--.---';
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

export class HUD {
  constructor() {
    this.canvas = document.getElementById('tach');
    this.ctx = this.canvas.getContext('2d');
    this.speedEl = document.getElementById('speed');
    this.unitEl = document.getElementById('speed-unit');
    this.gearEl = document.getElementById('gear');
    this.lights = [...document.querySelectorAll('#shiftlights i')];
    this.lapEl = document.getElementById('lap-time');
    this.lastEl = document.getElementById('lap-last');
    this.bestEl = document.getElementById('lap-best');
    this.lapNoEl = document.getElementById('lap-no');
    this.toastEl = document.getElementById('toast');
    this.startBtn = document.getElementById('btn-start');
    this.toastTimer = 0;
    this.units = 'kmh';
    this.fmt = fmtTime;        // the drag strip shows plain seconds
    this.setRange(6500);
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = this.canvas.getBoundingClientRect();
    this.size = Math.max(60, r.width);
    this.canvas.width = this.size * dpr;
    this.canvas.height = this.size * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.bg = null;
  }

  /** Tach scale for the engine's redline (garage builds rev from ~5,600 to ~10,500 rpm). */
  setRange(redline) {
    this.red = redline;
    this.maxRpm = Math.ceil((redline + 1200) / 1000) * 1000;
    if (this.maxRpm > 12000) this.maxRpm = Math.ceil(this.maxRpm / 2000) * 2000;
    this.bg = null;
  }

  angleFor(rpm) {
    const a0 = Math.PI * 0.75, a1 = Math.PI * 2.25;
    return a0 + (a1 - a0) * Math.min(rpm, this.maxRpm) / this.maxRpm;
  }

  drawBackground() {
    const s = this.size, dpr = this.canvas.width / s;
    const c = document.createElement('canvas');
    c.width = this.canvas.width; c.height = this.canvas.height;
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cx = s / 2, cy = s / 2, R = s / 2 - 4;
    g.fillStyle = 'rgba(8,8,10,0.78)';
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.18)'; g.lineWidth = 2;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
    // redline arc
    g.strokeStyle = '#e0141e'; g.lineWidth = s * 0.05;
    g.beginPath(); g.arc(cx, cy, R * 0.86, this.angleFor(this.red), this.angleFor(this.maxRpm)); g.stroke();
    // ticks
    // (F1 engines rev to 20,000: coarser ticks and a number every 2,000)
    const tick = this.maxRpm > 12000 ? 1000 : this.maxRpm > 9000 ? 500 : 250;
    const majorStep = this.maxRpm > 12000 ? 2000 : 1000;
    for (let r = 0; r <= this.maxRpm; r += tick) {
      const a = this.angleFor(r), major = r % majorStep === 0;
      const r0 = R * (major ? 0.74 : 0.8), r1 = R * 0.9;
      g.strokeStyle = r >= this.red ? '#ff4040' : '#e8e8e8';
      g.lineWidth = major ? 2.4 : 1;
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      g.stroke();
      if (major) {
        g.fillStyle = r >= this.red ? '#ff4040' : '#f0f0f0';
        g.font = `600 ${Math.round(s * 0.085)}px system-ui, sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(String(r / 1000), cx + Math.cos(a) * R * 0.6, cy + Math.sin(a) * R * 0.6);
      }
    }
    g.fillStyle = 'rgba(255,255,255,0.45)';
    g.font = `500 ${Math.round(s * 0.055)}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.fillText('x1000 rpm', cx, cy + R * 0.62);
    this.bg = c;
  }

  update(t) {
    if (!this.bg) this.drawBackground();
    const g = this.ctx, s = this.size, cx = s / 2, cy = s / 2, R = s / 2 - 4;
    g.clearRect(0, 0, s, s);
    g.drawImage(this.bg, 0, 0, s, s);
    const a = this.angleFor(t.rpm);
    g.strokeStyle = '#ff7a00'; g.lineWidth = 3.5; g.lineCap = 'round';
    g.shadowColor = '#ff7a00'; g.shadowBlur = 8;
    g.beginPath();
    g.moveTo(cx - Math.cos(a) * R * 0.12, cy - Math.sin(a) * R * 0.12);
    g.lineTo(cx + Math.cos(a) * R * 0.86, cy + Math.sin(a) * R * 0.86);
    g.stroke();
    g.shadowBlur = 0;
    g.fillStyle = '#222'; g.beginPath(); g.arc(cx, cy, R * 0.08, 0, Math.PI * 2); g.fill();

    const sp = Math.abs(t.speed) * (this.units === 'mph' ? 2.23694 : 3.6);
    this.speedEl.textContent = Math.round(sp);
    this.unitEl.textContent = this.units === 'mph' ? 'MPH' : 'KM/H';
    const gear = t.broken ? '✕' : t.gear === -1 ? 'R' : t.gear === 0 ? 'N' : t.autoDrive ? `D${t.gear}` : String(t.gear);
    if (this.gearEl.textContent !== gear) this.gearEl.textContent = gear;

    // Shift lights: from 1,500 rpm below the redline, flashing at the redline
    const n = this.lights.length, red = this.red;
    const flash = t.rpm > red - 100 && (performance.now() % 160) < 80;
    this.lights.forEach((el, i) => {
      const win = Math.max(1500, red * 0.2);
      const th = red - win + i * ((win - 100) / (n - 1));
      el.className = t.rpm >= th ? (flash ? 'flash' : i < 2 ? 'g' : i < 4 ? 'y' : 'r') : '';
    });

    if (!t.noLaps) {
      this.lapEl.textContent = this.fmt(t.lapTime);
      this.lastEl.textContent = this.fmt(t.lastLap);
      this.bestEl.textContent = this.fmt(t.bestLap);
      this.lapNoEl.textContent = t.lap;
    }
    this.startBtn.classList.toggle('show', !t.running && !t.cranking);

    if (this.toastTimer > 0) {
      this.toastTimer -= t.dt;
      if (this.toastTimer <= 0) this.toastEl.classList.remove('show');
    }
  }

  /** Engine / gearbox health gauge: shows itself once anything is under strain (1 = at the limit). */
  health(eng, trans, blown, broken, brake = 0) {
    if (!this.healthEl) {
      this.healthEl = document.getElementById('health');
      this.hEng = this.healthEl.querySelector('.h-eng i');
      this.hTr = this.healthEl.querySelector('.h-tr i');
      this.hBr = this.healthEl.querySelector('.h-br i');
    }
    const show = blown || broken || eng > 0.75 || trans > 0.75 || brake > 0.75;
    this.healthEl.classList.toggle('show', show);
    if (!show) return;
    const set = (el, x, dead) => {
      el.style.width = `${Math.min(100, x * 100).toFixed(0)}%`;
      el.parentNode.className = `${el.parentNode.className.split(' ')[0]} ${dead ? 'dead' : x > 1 ? 'bad' : x > 0.85 ? 'edge' : ''}`;
    };
    set(this.hEng, eng, blown);
    set(this.hTr, trans, broken);
    set(this.hBr, brake, false);
  }

  /** Tyre temperature / grip per axle: a coloured dot (blue cold → green → red hot) and grip %. */
  tyres(temp, grip, type) {
    if (!this.tyreEl) {
      this.tyreEl = document.getElementById('tyrebar');
      if (!this.tyreEl) return;
      this.tyreParts = [...this.tyreEl.querySelectorAll('.ty')].map(e => ({ dot: e.querySelector('i'), t: e.querySelector('b'), g: e.querySelector('em') }));
      this.tyreShown = '';
    }
    const key = `${Math.round(temp[0] / 2)}|${Math.round(temp[1] / 2)}|${Math.round(grip[0] * 100)}|${Math.round(grip[1] * 100)}`;
    if (key === this.tyreShown) return;
    this.tyreShown = key;
    const win = { street: [45, 95], slick: [75, 110], drag: [55, 120] }[type] || [45, 95];
    for (let a = 0; a < 2; a++) {
      const T = temp[a], P = this.tyreParts[a];
      const col = T < win[0] ? '#4aa8ff' : T <= win[1] ? '#5fe08a' : T < win[1] + 25 ? '#ffb347' : '#ff3b30';
      P.dot.style.background = col;
      P.dot.style.boxShadow = `0 0 6px ${col}`;
      P.t.textContent = `${Math.round(T)}°`;
      P.g.textContent = `${Math.round(grip[a] * 100)}%`;
      P.g.className = grip[a] < 0.94 ? 'low' : '';
    }
  }

  toast(msg, secs = 2) {
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('show');
    this.toastTimer = secs;
  }
}
