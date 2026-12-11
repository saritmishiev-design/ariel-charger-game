// 50,000 Nm launches through every transmission (billet reinforced), drivetrain-only and full 3D.
// Run: node tools/tests/launch-test.mjs
import * as CANNON from '../../vendor/cannon-es.js';
import { Vehicle } from '../../js/vehicle.js';
import { carSpec, CARS, TUNE_DEFAULT } from '../../js/cars.js';
import { TRANS, engineModel, dragRun, sanitize, spaceGears } from '../../js/build.js';
import { PHYSICS_DT } from '../../js/config.js';
import { makeWorld } from './brake-test.mjs';

// A monster: methanol V24 on a Top Fuel bottom end, boost tuned to ~50-55 kNm
function monster(trans, extra = {}) {
  const t = TRANS[trans];
  return {
    engine: 'piston', cyl: 24, layout: 'V', bore: 140, stroke: 150, cr: 6.5, induction: 'sc', boost: 30, tier: 'topfuel', fuel: 'nitro',
    trans, gears: t.fixed ? t.gears.slice() : spaceGears(extra.n || 5, 2.6, 1.0), final: t.final, billet: true, tireDia: 30, tireRear: 355, ...extra,
  };
}

const rows = [];
for (const trans of Object.keys(TRANS)) {
  for (const n of TRANS[trans].fixed ? [1] : [1, 3, 8]) {
    const b = sanitize(monster(trans, { n }), CARS.charger.build);
    const { spec, engine } = carSpec('charger', { ...TUNE_DEFAULT, tires: 'drag' }, b);
    const r = dragRun(spec, 20);
    rows.push({ trans, gears: spec.gears.length, peakNm: Math.round(engine.peakTorque), rating: spec.transRating, hp: Math.round(engine.peakHp),
      t100: r.t100 && +r.t100.toFixed(2), quarter: r.quarter && +r.quarter.t.toFixed(2), trap: r.quarter && Math.round(r.quarter.kmh), failure: r.failure ? `${r.failure.what}:${r.failure.cause || ''}` : '-' });
  }
}
// Same engine without billet: the street boxes must still shred (failure mechanic preserved)
for (const trans of ['manual', 'dct']) {
  const b = sanitize({ ...monster(trans), billet: false }, CARS.charger.build);
  const { spec, engine } = carSpec('charger', { ...TUNE_DEFAULT, tires: 'drag' }, b);
  const r = dragRun(spec, 10);
  rows.push({ trans: trans + ' (no billet)', gears: 5, peakNm: Math.round(engine.peakTorque), rating: Math.round(spec.transRating), failure: r.failure ? r.failure.what : '-' });
}
console.table(rows);

// Full 3D: launch control + release, 8 s, every car body, every layout
const pitchOf = (b) => Math.asin(Math.max(-1, Math.min(1, b.quaternion.vmult(new CANNON.Vec3(0, 0, -1)).y)));
const r3 = [];
for (const car of Object.keys(CARS)) for (const drive of ['RWD', 'AWD', 'FWD']) for (const trans of ['lenco', 'direct']) {
  const { world, materials } = makeWorld();
  const b = sanitize({ ...monster(trans), drive, diff: 'locked' }, CARS[car].build);
  const { spec, engine } = carSpec(car, { ...TUNE_DEFAULT, tires: 'drag' }, b);
  const v = new Vehicle(world, spec, materials);
  v.reset(0, 0, 0, 0);
  const d = v.drivetrain;
  d.running = true; d.engineW = spec.idleRpm * Math.PI / 30; d.autoClutch = true; d.tractionControl = true; d.tcsLevel = 3;
  d.requestGear(1, 0);
  let maxP = 0, minP = 0, flipped = false, t = 0, maxRise = 0;
  const y0 = v.body.position.y;
  const step = (inp) => { v.update(PHYSICS_DT, { clutch: 0, steer: 0, ...inp }); world.step(PHYSICS_DT); t += PHYSICS_DT; };
  for (let i = 0; i < 120; i++) step({ throttle: 1, brake: 1 });       // armed
  let maxV = 0;
  for (let i = 0; i < 8 * 120; i++) {
    step({ throttle: 1, brake: 0 });
    if (d.gear < spec.gears.length && d.rpm > spec.redlineRpm - 100) d.requestGear(d.gear + 1, v.speed);
    const p = pitchOf(v.body); maxP = Math.max(maxP, p); minP = Math.min(minP, p);
    maxRise = Math.max(maxRise, v.body.position.y - y0);
    maxV = Math.max(maxV, v.speed);
    if (v.isUpsideDown() || !Number.isFinite(v.body.position.x)) { flipped = true; break; }
  }
  r3.push({ car, drive, trans, Nm: Math.round(engine.peakTorque), kmh8s: Math.round(maxV * 3.6), maxUpDeg: +(maxP * 57.3).toFixed(1), maxDownDeg: +(minP * 57.3).toFixed(1), riseM: +maxRise.toFixed(2), flipped, transBroken: d.transBroken, blown: d.blown, lateral: +Math.abs(v.body.position.x).toFixed(2) });
}
console.table(r3);
