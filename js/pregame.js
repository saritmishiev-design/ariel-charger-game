// Pre-game garage: pick a track and a car, toggle the tunes, watch the performance bars move.
import { CARS, TRACKS, TUNES, TUNE_DEFAULT, carSpec, performance, carSummary, limits } from './cars.js';
import { trackOutline } from './track.js';
import { BRAKES, BRAKE_LIMITS } from './brakes.js';
import { TRANS } from './build.js';

const PRESET_KEY = 'charger.presets';
const PRESET_MAX = 16;

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

// Side silhouettes (viewBox 0 0 200 60): body path + wheel centres
const SILHOUETTES = {
  charger: { d: 'M7 43 L9 34 Q12 30 30 29 L72 27 Q80 26 86 21 L101 14 Q106 12 119 12 L134 13 Q141 15 151 25 L184 27 Q192 28 194 34 L194 43 Z', wheels: [44, 158] },
  gtr: { d: 'M6 43 L8 36 Q12 31 40 29 L76 26 L101 14 Q108 11 124 12 L141 14 Q157 20 177 26 L190 27 L192 34 L193 43 Z M168 21 L195 19 L195 22 L170 23 Z', wheels: [42, 160] },
  amg: { d: 'M5 43 L7 35 Q11 30 34 28 L72 26 L94 14 Q100 11 118 11 L136 12 Q150 15 172 25 L190 27 Q194 29 195 34 L195 43 Z', wheels: [40, 160] },
  sentra: { d: 'M8 43 L9 34 Q12 29 36 27 L64 25 L90 12 Q96 10 116 10 L134 11 Q146 14 162 24 L186 25 Q192 26 193 33 L193 43 Z', wheels: [44, 156] },
};

function silhouette(id) {
  const s = SILHOUETTES[id];
  return `<svg viewBox="0 0 200 60" aria-hidden="true"><path d="${s.d}" />${s.wheels.map(x => `<circle cx="${x}" cy="44" r="10.5" /><circle class="hub" cx="${x}" cy="44" r="4.5" />`).join('')}</svg>`;
}

function drawOutline(canvas, id) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 140, h = canvas.clientHeight || 64;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (id === 'free') {
    // A square of tarmac with the test straight through it
    const sz = Math.min(w, h) - 10, x0 = (w - sz) / 2, y0 = (h - sz) / 2;
    g.fillStyle = 'rgba(255,255,255,0.1)'; g.fillRect(x0, y0, sz, sz);
    g.strokeStyle = 'rgba(255,255,255,0.3)'; g.lineWidth = 1; g.strokeRect(x0, y0, sz, sz);
    g.strokeStyle = '#ff9a3c'; g.lineWidth = 2; g.beginPath(); g.moveTo(x0 + 3, h / 2); g.lineTo(x0 + sz - 3, h / 2); g.stroke();
    g.fillStyle = '#fff'; g.beginPath(); g.arc(w / 2, h / 2, 3, 0, Math.PI * 2); g.fill();
    g.font = '700 9px system-ui, sans-serif'; g.fillStyle = '#ffd08a'; g.textAlign = 'center';
    g.fillText('NO WALLS', w / 2, y0 + 12);
    return;
  }
  const pts = trackOutline(id);
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
  const pad = 8, k = Math.min((w - pad * 2) / Math.max(1, maxX - minX), (h - pad * 2) / Math.max(1, maxZ - minZ));
  const ox = (w - (maxX - minX) * k) / 2, oy = (h - (maxZ - minZ) * k) / 2;
  const P = ([x, z]) => [ox + (x - minX) * k, oy + (z - minZ) * k];
  g.lineJoin = 'round'; g.lineCap = 'round';
  g.beginPath();
  pts.forEach((p, i) => { const [x, y] = P(p); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
  if (id !== 'drag') g.closePath();
  g.strokeStyle = 'rgba(255,255,255,0.18)'; g.lineWidth = id === 'drag' ? 9 : 6; g.stroke();
  g.strokeStyle = '#ff9a3c'; g.lineWidth = 2; g.stroke();
  const [sx, sy] = P(pts[id === 'drag' ? Math.round(pts.length * 0.07) : 0]);
  g.fillStyle = '#fff'; g.beginPath(); g.arc(sx, sy, 3, 0, Math.PI * 2); g.fill();
  if (id === 'drag') {
    const [fx, fy] = P(pts[Math.round(pts.length * 0.353)]);
    g.fillStyle = '#ffd400'; g.fillRect(fx - 1.5, fy - 9, 3, 18);
    g.font = '700 10px system-ui, sans-serif'; g.fillStyle = '#ffd400'; g.textAlign = 'center';
    g.fillText('402 m', (sx + fx) / 2, sy - 11);
  }
}

export class PreGame {
  constructor({ setup, builds, onChange, onRace, onSettings, onEngine, onLoadPreset }) {
    this.onLoadPreset = onLoadPreset;
    this.setup = setup;
    this.builds = builds;
    this.onChange = onChange;
    this.stockPerf = {};
    this.root = $('pregame');
    this.build();
    $('pg-race').addEventListener('click', () => onRace());
    $('pg-settings').addEventListener('click', () => onSettings());
    $('pg-engine').addEventListener('click', () => onEngine());
    window.addEventListener('resize', () => this.drawMaps());
    this.refresh();
  }

  build() {
    const tracks = $('pg-tracks');
    for (const [id, t] of Object.entries(TRACKS)) {
      const b = el('button', 'pg-card', `<canvas></canvas><b>${t.name}</b><small>${t.sub.split('·').pop().trim()}</small>`);
      b.dataset.id = id;
      b.addEventListener('click', () => { this.setup.track = id; this.changed(); });
      tracks.appendChild(b);
    }
    const cars = $('pg-cars');
    for (const [id, c] of Object.entries(CARS)) {
      const b = el('button', `pg-card car-${id}`, `${silhouette(id)}<b>${c.name}</b><small>${c.tag}</small>`);
      b.dataset.id = id;
      b.addEventListener('click', () => { this.setup.car = id; this.changed(); });
      cars.appendChild(b);
    }
    const tunes = $('pg-tunes');
    for (const [key, def] of Object.entries(TUNES)) {
      const row = el('div', 'pg-tune', `<span class="g-l">${def.label}</span>`);
      const seg = el('div', 'seg');
      for (const [v, label] of def.options) {
        const btn = el('button', null, label);
        btn.dataset.k = key; btn.dataset.v = v;
        btn.addEventListener('click', () => { this.setup.tunes[this.setup.car][key] = v; this.changed(); });
        seg.appendChild(btn);
      }
      row.appendChild(seg);
      row.appendChild(el('small', 'pg-hint'));
      tunes.appendChild(row);
    }
    // Brake system: compound + pressure + bias
    const bk = $('pg-brakes');
    const comp = el('div', 'pg-tune', '<span class="g-l">Compound</span>');
    const cseg = el('div', 'seg');
    for (const [k, c] of Object.entries(BRAKES)) {
      const btn = el('button', null, c.name);
      btn.dataset.brake = k;
      btn.addEventListener('click', () => { this.tune.brake = k; this.changed(); });
      cseg.appendChild(btn);
    }
    comp.appendChild(cseg);
    comp.appendChild(el('small', 'pg-hint', ''));
    bk.appendChild(comp);
    this.brakeHint = comp.querySelector('.pg-hint');
    const slider = (key, label, [lo, hi, step], fmt) => {
      const row = el('label', 'pg-tune pg-slider', `<span class="g-l">${label}</span><div><input type="range" min="${lo}" max="${hi}" step="${step}"><b></b></div>`);
      const input = row.querySelector('input'), out = row.querySelector('b');
      input.addEventListener('input', () => { this.tune[key] = +input.value; out.textContent = fmt(+input.value); this.changed(); });
      bk.appendChild(row);
      return { input, out, fmt };
    };
    this.bPress = slider('bpress', 'Pressure', BRAKE_LIMITS.pressure, (v) => `${Math.round(v * 100)}%`);
    this.bBias = slider('bbias', 'Bias (front)', BRAKE_LIMITS.bias, (v) => `${Math.round(v * 100)}%`);
    this.brakeInfo = el('div', 'g-info');
    bk.appendChild(this.brakeInfo);
    // Full-car build presets
    const pr = $('pg-presets');
    const save = el('button', 'ghost pg-psave', '💾 SAVE THIS CAR AS A PRESET');
    save.type = 'button';
    save.addEventListener('click', () => this.savePreset());
    pr.appendChild(save);
    this.presetList = el('div', 'pg-plist');
    pr.appendChild(this.presetList);
    this.renderPresets();
  }

  // ---------------------------------------------------------------- build presets
  static loadPresets() { try { return JSON.parse(localStorage.getItem(PRESET_KEY) || '[]').filter(p => p && CARS[p.car]).slice(0, PRESET_MAX); } catch (e) { return []; } }
  static storePresets(list) { try { localStorage.setItem(PRESET_KEY, JSON.stringify(list.slice(0, PRESET_MAX))); } catch (e) { /* private mode */ } }

  savePreset() {
    const id = this.setup.car, car = CARS[id], custom = this.builds[id];
    const { engine, build } = carSpec(id, this.setup.tunes[id], custom);
    const def = `${car.short} · ${Math.round(engine.peakHp).toLocaleString('en-US')} HP · ${TRANS[build.trans].short}`;
    let name = def;
    try { const r = window.prompt('Name this build', def); if (r === null) return; name = r.trim().slice(0, 40) || def; } catch (e) { /* no prompt: default name */ }
    const list = PreGame.loadPresets();
    list.unshift({ name, car: id, build: custom ? JSON.parse(JSON.stringify(custom)) : null, tune: { ...this.setup.tunes[id] }, hp: Math.round(engine.peakHp), at: Date.now() });
    PreGame.storePresets(list);
    this.renderPresets();
  }

  renderPresets() {
    const list = PreGame.loadPresets(), box = this.presetList;
    box.innerHTML = list.length ? '' : '<p class="pg-blurb">No presets yet. Build a car (engine, gearbox, drivetrain, brakes, tyres, suspension), then save it here.</p>';
    list.forEach((p, i) => {
      const row = el('div', 'pg-preset', `<button type="button" class="pg-pload"><b></b><small></small></button><button type="button" class="pg-pdel" aria-label="Delete preset">✕</button>`);
      row.querySelector('b').textContent = p.name;
      row.querySelector('small').textContent = `${CARS[p.car].short} · ${p.hp ? `${p.hp.toLocaleString('en-US')} hp · ` : ''}${p.build ? 'custom engine' : 'factory engine'} · ${p.tune.tires} tyres · ${p.tune.susp}`;
      row.querySelector('.pg-pload').addEventListener('click', () => this.onLoadPreset && this.onLoadPreset(p));
      row.querySelector('.pg-pdel').addEventListener('click', () => {
        const l = PreGame.loadPresets(); l.splice(i, 1); PreGame.storePresets(l); this.renderPresets();
      });
      box.appendChild(row);
    });
  }

  changed() {
    this.refresh();
    this.onChange && this.onChange(this.setup);
  }

  show() { this.root.classList.add('show'); this.drawMaps(); }
  hide() { this.root.classList.remove('show'); }

  drawMaps() {
    if (!this.root.classList.contains('show')) return;
    document.querySelectorAll('#pg-tracks .pg-card').forEach(b => drawOutline(b.querySelector('canvas'), b.dataset.id));
  }

  setBuilds(builds) { this.builds = builds; this.stockPerf = {}; this.refresh(); }

  refresh() {
    const s = this.setup, carId = s.car, car = CARS[carId], tune = s.tunes[carId];
    this.tune = tune;
    document.querySelectorAll('#pg-tracks .pg-card').forEach(b => b.classList.toggle('on', b.dataset.id === s.track));
    document.querySelectorAll('#pg-cars .pg-card').forEach(b => b.classList.toggle('on', b.dataset.id === carId));
    $('pg-track-blurb').textContent = TRACKS[s.track].blurb;
    $('pg-car-blurb').textContent = car.blurb;
    $('pg-tune-car').textContent = car.short;
    document.querySelectorAll('#pg-tunes button').forEach(b => {
      b.classList.toggle('on', tune[b.dataset.k] === b.dataset.v);
      if (b.dataset.k === 'turbo' && b.dataset.v === 'tt') b.textContent = car.tt.label || 'Twin turbo';
    });
    const custom = this.builds[carId];
    const { spec, engine, build } = carSpec(carId, tune, custom);
    const hints = {
      turbo: tune.turbo === 'tt' ? (build.induction === 'turbo' ? 'More boost: more power, a little more lag' : 'Turbo conversion: big power up top, some lag') : 'As built',
      final: { short: 'Quicker in every gear, lower top speed', stock: 'Factory ratio', long: 'Higher top speed, softer pull' }[tune.final],
      tires: { slicks: 'Massive grip and traction, later braking', drag: 'Huge launch bite for big power; modest in corners', street: 'Lower grip: easier to slide and drift' }[tune.tires],
      susp: tune.susp === 'lowered' ? 'Sits 45 mm lower: low CG, far less roll' : 'Factory ride height',
    };
    document.querySelectorAll('#pg-tunes .pg-tune').forEach((row, i) => { row.querySelector('.pg-hint').textContent = hints[Object.keys(TUNES)[i]]; });

    const p = performance(spec, engine);
    const vals = {
      hp: `${Math.round(p.hp)} hp`,
      accel: p.t100 ? `0–100 ${p.t100.toFixed(1)} s` : '—',
      top: `${Math.round(p.top)} km/h`,
    };
    // Brake system readouts
    document.querySelectorAll('#pg-brakes [data-brake]').forEach(b => b.classList.toggle('on', b.dataset.brake === spec.brakeCompound));
    const bc = BRAKES[spec.brakeCompound];
    this.brakeHint.textContent = { street: 'Fades from ~420 °C — fine on the road, cooks on track', racing: 'More bite, fade-free to ~620 °C; a little weak when cold', carbon: 'Huge bite, shrugs off heat to ~950 °C; wants temperature' }[spec.brakeCompound];
    this.bPress.input.value = tune.bpress; this.bPress.out.textContent = this.bPress.fmt(tune.bpress);
    this.bBias.input.value = spec.brakeBiasFront; this.bBias.out.textContent = this.bBias.fmt(spec.brakeBiasFront) + (tune.bbias ? '' : ' (stock)');
    const lockF = spec.brakeBiasFront > 0.72, lockR = spec.brakeBiasFront < 0.56;
    this.brakeInfo.innerHTML = `<span>100–0 <b>${p.stop100.dist.toFixed(1)} m</b></span><span>200–0 <b>${p.stop200.dist.toFixed(1)} m</b></span>` +
      `<span>Clamp force <b>${Math.round(spec.maxBrakeForce / 1000)} kN</b> · ${spec.abs ? 'ABS' : 'no ABS'}</span>` +
      (lockR ? '<span class="warn">⚠ Rear-biased: the tail will lock and step out under hard braking</span>' : lockF ? '<span class="warn">⚠ Front-heavy bias: long stops, the fronts do all the work</span>' : '') +
      `<span class="muted">${bc.name} · fades from ${bc.fadeStart} °C</span>`;
    const L = limits(spec, engine);
    $('pg-stats').innerHTML = [
      L.engineLevel === 'blow' ? '<span class="warn">💥 Engine over its limit — it will blow</span>' : L.engineLevel === 'edge' ? '<span class="warn">⚠ Engine near its limit</span>' : '',
      L.transLevel === 'break' ? '<span class="warn">⚙ Gearbox too weak — a hard launch will shred it</span>' : L.transLevel === 'edge' ? '<span class="warn">⚠ Gearbox near its limit</span>' : '',
      `<span class="chip">${carSummary(carId, engine, build)} · ${build.gears.length}-SPD ${TRANS[build.trans].short.toUpperCase()}</span>`,
      `<span><b>${vals.accel}</b></span>`,
      `<span>¼ mile <b>${p.quarter ? p.quarter.t.toFixed(2) : '—'} s</b></span>`,
      `<span>top <b>${vals.top}</b></span>`,
      `<span>weight <b>${Math.round(spec.mass)} kg</b></span>`,
    ].join('');
    $('pg-engine').textContent = custom ? `🔧 ENGINE BUILDER · ${Math.round(engine.peakHp).toLocaleString('en-US')} HP CUSTOM BUILD` : '🔧 ENGINE BUILDER · GEARBOX · DRIVETRAIN';
    $('pg-engine').classList.toggle('custom', !!custom);
    $('pg-race').textContent = `RACE ▶`;
    this.spec = spec;
  }
}
