// Headless physics check: max-brake stops from 300+ km/h and huge-torque launches.
// Run: node tools/tests/brake-test.mjs
import * as CANNON from '../../vendor/cannon-es.js';
import { Vehicle } from '../../js/vehicle.js';
import { carSpec, TUNE_DEFAULT } from '../../js/cars.js';
import { PHYSICS_DT } from '../../js/config.js';

export function makeWorld() {
  const world = new CANNON.World({ gravity: new CANNON.Vec3(0, -9.81, 0) });
  world.broadphase = new CANNON.SAPBroadphase(world);
  world.broadphase.useBoundingBoxes = true;
  world.solver.iterations = 10;
  const materials = { ground: new CANNON.Material('ground'), chassis: new CANNON.Material('chassis'), wall: new CANNON.Material('wall') };
  const gc = globalThis.CHASSIS_GROUND || { friction: 0.45, restitution: 0.02 };
  world.addContactMaterial(new CANNON.ContactMaterial(materials.chassis, materials.ground, gc));
  const ground = new CANNON.Body({ mass: 0, material: materials.ground });
  ground.addShape(new CANNON.Plane());
  ground.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
  world.addBody(ground);
  return { world, materials };
}

const up = new CANNON.Vec3();
function pitchOf(b) { const f = b.quaternion.vmult(new CANNON.Vec3(0, 0, -1)); return Math.asin(Math.max(-1, Math.min(1, f.y))); }

export function brakeStop(carId, tune, build, kmh, { seconds = 12, drive } = {}) {
  const { world, materials } = makeWorld();
  const { spec } = carSpec(carId, { ...TUNE_DEFAULT, ...tune }, build);
  if (drive) spec.drive = drive;
  const v = new Vehicle(world, spec, materials);
  v.reset(0, 0, 0, 0);
  // settle
  for (let i = 0; i < 120; i++) { v.update(PHYSICS_DT, { throttle: 0, brake: 0, clutch: 1, steer: 0 }); world.step(PHYSICS_DT); }
  const speed = kmh / 3.6;
  const f = v.body.quaternion.vmult(new CANNON.Vec3(0, 0, -speed));
  v.body.velocity.copy(f);
  v.drivetrain.wheelW = speed / spec.wheelRadius;
  for (const w of v.vehicle.wheelInfos) w.deltaRotation = 0;
  let minPitch = 0, maxPitch = 0, maxY = 0, flipped = false, t = 0, peakDecel = 0, prevV = speed, dist = 0, maxAir = 0;
  const y0 = v.body.position.y;
  // a little cruise first so the suspension is loaded at speed
  for (let i = 0; i < 60; i++) { v.update(PHYSICS_DT, { throttle: 0, brake: 0, clutch: 1, steer: 0 }); world.step(PHYSICS_DT); }
  prevV = v.speed;
  while (t < seconds) {
    v.update(PHYSICS_DT, { throttle: 0, brake: 1, clutch: 1, steer: 0 });
    world.step(PHYSICS_DT);
    t += PHYSICS_DT;
    const p = pitchOf(v.body);
    minPitch = Math.min(minPitch, p); maxPitch = Math.max(maxPitch, p);
    maxY = Math.max(maxY, v.body.position.y - y0);
    const air = v.vehicle.wheelInfos.filter(w => !w.raycastResult.body).length;
    maxAir = Math.max(maxAir, air);
    const dec = (prevV - v.speed) / PHYSICS_DT; prevV = v.speed;
    if (t > 0.05) peakDecel = Math.max(peakDecel, dec);
    dist += Math.max(0, v.speed) * PHYSICS_DT;
    if (v.isUpsideDown()) flipped = true;
    if (Math.abs(v.speed) < 0.2 && t > 0.5) break;
    if (!Number.isFinite(v.body.position.y)) { flipped = true; break; }
  }
  return { carId, kmh, t: +t.toFixed(2), dist: +dist.toFixed(1), diveDeg: +(minPitch * 57.3).toFixed(2), upDeg: +(maxPitch * 57.3).toFixed(2), riseM: +maxY.toFixed(3), peakG: +(peakDecel / 9.81).toFixed(2), wheelsAir: maxAir, flipped, endKmh: +(v.speed * 3.6).toFixed(1) };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) {
  const hard = { brake: 'carbon', bpress: 1.4, tires: 'slicks' };
  const rows = [];
  for (const car of ['charger', 'gtr', 'sentra', 'amg']) {
    for (const kmh of [150, 320, 420]) rows.push(brakeStop(car, hard, null, kmh));
    rows.push(brakeStop(car, { ...hard, bbias: 0.8 }, null, 330));
    rows.push(brakeStop(car, { ...hard, susp: 'lowered', tires: 'drag' }, null, 340));
  }
  console.table(rows);
}
