// Cannon-es raycast vehicle wrapped around the custom drivetrain.
import * as CANNON from '../vendor/cannon-es.js';
import { Drivetrain, TCS_LEVELS } from './drivetrain.js';
import { BRAKES, brakeFade, brakeHeat } from './brakes.js';

const WHEELIE_BAR = 0.11;   // rad (~6.3°)
// Braking dive: real cars nose down ~2-4° in a max stop (anti-dive geometry + bump stops). The
// limiter keeps the chassis off the ground however strong the brakes are.
const MAX_DIVE = 0.07;      // rad (~4°) ground-relative nose-down
const ANTI_DIVE = 0.45;     // share of the braking pitch moment the front geometry reacts
// Cap a tyre's load (vs its static share) as the grip/brake reference: a suspension spike on a
// big bump or a hard dive can't turn into a 5 g brake or a launch out of the ground
const LOAD_CAP_F = 1.9, LOAD_CAP_R = 2.4;
const AMBIENT_T = 30;
// Tyre grip vs temperature: [cold limit °C, window start, window end, hot limit, cold grip, hot grip]
const TYRE_WINDOW = {
  street: [AMBIENT_T, 45, 95, 150, 0.95, 0.86],
  slick: [AMBIENT_T, 75, 110, 150, 0.88, 0.84],
  drag: [AMBIENT_T, 55, 120, 165, 0.92, 0.86],
};
export function tyreGripAt(type, T) {
  const [c, a, b, h, cg, hg] = TYRE_WINDOW[type] || TYRE_WINDOW.street;
  if (T < a) return cg + (1 - cg) * clamp((T - c) / (a - c), 0, 1);
  if (T > b) return 1 - (1 - hg) * clamp((T - b) / (h - b), 0, 1);
  return 1;
}
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

export class Vehicle {
  constructor(world, spec, materials) {
    this.spec = spec;
    this.world = world;
    this.drivetrain = new Drivetrain(spec);

    const L = spec.wheelbase;
    this.frontAxleZ = -(1 - spec.frontWeight) * L;   // CoM sits closer to the front axle
    this.rearAxleZ = spec.frontWeight * L;
    const zFront = this.frontAxleZ - spec.frontOverhang;
    const zRear = zFront + spec.length;
    this.bodyZFront = zFront;
    this.bodyZRear = zRear;

    // Driven wheels (0/1 front, 2/3 rear)
    this.drive = spec.drive || 'RWD';
    this.driven = this.drive === 'FWD' ? [0, 1] : this.drive === 'AWD' ? [0, 1, 2, 3] : [2, 3];
    this.diff = spec.diff || 'lsd';                    // open / lsd / locked (welded)
    this.awdSplit = clamp(spec.awdSplit ?? 0.4, 0.1, 0.7);   // AWD: front share of the drive torque
    const g = 9.81;
    const sf = spec.mass * g * spec.frontWeight / 2, sr = spec.mass * g * (1 - spec.frontWeight) / 2;
    this.staticLoad = [sf, sf, sr, sr];
    this.loadCap = [sf * LOAD_CAP_F, sf * LOAD_CAP_F, sr * LOAD_CAP_R, sr * LOAD_CAP_R];

    const body = new CANNON.Body({ mass: spec.mass, material: materials.chassis });
    // Lowered suspension drops the whole body (rideDrop) relative to the wheels
    const drop = spec.rideDrop || 0;
    const groundY = (h) => h - drop - spec.cgHeight;
    // Lower body: 0.25 m → 0.90 m above ground
    const lowerH = 0.65, lowerY = groundY(0.25 + lowerH / 2);
    const lowerBox = new CANNON.Box(new CANNON.Vec3(spec.width / 2, lowerH / 2, spec.length / 2));
    const cabinBox = new CANNON.Box(new CANNON.Vec3(0.72, 0.22, 0.95));
    body.addShape(lowerBox, new CANNON.Vec3(0, lowerY, (zFront + zRear) / 2));
    // Greenhouse
    body.addShape(cabinBox, new CANNON.Vec3(0, groundY(1.12), zFront + 0.6 * spec.length));
    // On hilly terrain (heightfield) the boxes only meet the barriers; spheres at the body corners
    // and roof touch the ground instead (cheap against a heightfield, and only matter in a crash)
    if (materials.terrainGroup) {
      lowerBox.collisionFilterMask = cabinBox.collisionFilterMask = ~materials.terrainGroup;
      // (kept to six: cannon tests every chassis shape against every barrier panel nearby)
      const r = 0.3, hw = spec.width / 2 - r, zc = zFront + 0.6 * spec.length;
      const pts = [];
      for (const z of [zFront + 0.4, zRear - 0.4]) for (const x of [-hw, hw]) pts.push([x, groundY(0.25 + r), z]);
      for (const x of [-0.45, 0.45]) pts.push([x, groundY(1.32 - r), zc]);
      for (const [x, y, z] of pts) {
        const sph = new CANNON.Sphere(r);
        sph.collisionFilterMask = materials.terrainGroup;
        body.addShape(sph, new CANNON.Vec3(x, y, z));
      }
    }
    const I = spec.inertia;
    body.inertia.set(I.pitch, I.yaw, I.roll);
    body.invInertia.set(1 / I.pitch, 1 / I.yaw, 1 / I.roll);
    body.updateInertiaWorld(true);
    body.linearDamping = 0;
    body.angularDamping = 0.06;
    body.allowSleep = false;
    this.body = body;

    const vehicle = new CANNON.RaycastVehicle({
      chassisBody: body, indexRightAxis: 0, indexUpAxis: 1, indexForwardAxis: 2,
    });

    // Wheel hub height: chassis connection placed so that the static ride height
    // puts wheel centres at tyre radius above the ground.
    const staticCompression = 9.81 / (4 * spec.suspensionStiffness);
    const restLen = spec.suspensionRestLength;
    const hubY = spec.wheelRadius - spec.cgHeight;   // wheels stay put when lowered: the body drops round them
    const connY = hubY + (restLen - staticCompression);
    const base = {
      radius: spec.wheelRadius,
      directionLocal: new CANNON.Vec3(0, -1, 0),
      axleLocal: new CANNON.Vec3(1, 0, 0),
      suspensionStiffness: spec.suspensionStiffness,
      suspensionRestLength: restLen,
      dampingRelaxation: spec.dampingRelaxation,
      dampingCompression: spec.dampingCompression,
      maxSuspensionForce: 1e6,
      maxSuspensionTravel: 0.22,
      rollInfluence: spec.rollInfluence,
    };
    const tf = spec.trackFront / 2, tr = spec.trackRear / 2;
    const pts = [
      [-tf, this.frontAxleZ, spec.frictionSlipFront],
      [tf, this.frontAxleZ, spec.frictionSlipFront],
      [-tr, this.rearAxleZ, spec.frictionSlipRear],
      [tr, this.rearAxleZ, spec.frictionSlipRear],
    ];
    // Each spring can push at most ~6× its static load: a bottomed-out corner can't fire the car upward
    pts.forEach(([x, z, fs], i) => {
      vehicle.addWheel({ ...base, frictionSlip: fs, maxSuspensionForce: this.staticLoad[i] * 6, chassisConnectionPointLocal: new CANNON.Vec3(x, connY, z) });
    });
    vehicle.addToWorld(world);
    this.vehicle = vehicle;

    this.steer = 0;            // road-wheel angle (rad), + = left
    this.speed = 0;            // forward m/s
    this.lateralSlip = 0;      // rear lateral slip m/s
    this.rearLoose = 0;        // 0..0.6 rear lateral grip lost to wheelspin
    this.slideAngle = 0;       // body slip angle, degrees
    this.frontSlide = 0;
    this.frontLoose = 0;
    this.wheelSpin = [0, 0, 0, 0];
    this.surfaceMu = 1;
    this.surfaceDrag = 1;
    this.brakeInput = 0;
    this.wallTimer = 0;
    this.wheelie = 0;          // 0..1 wheelie drive this step
    this.wheelieAmt = 0;
    this.wheelieHold = 0;
    this.brakeCompound = BRAKES[spec.brakeCompound] || BRAKES.street;
    this.brakeTemp = 60;       // °C, one lump for the whole brake set
    this.brakeFade = 1;
    this.locked = false;
    this.pitch = 0;            // nose-up angle (rad)
    this.dive = 0;             // ground-relative pitch from the suspension (rad, - = nose down)
    this.brakeForce = 0;       // N of braking at the tyres this step (telemetry: lights, skids)
    this.absActive = false;
    // Tyre temperature per axle (°C) and the grip it gives (see TYRE_WINDOW)
    this.tyreTemp = [50, 50];
    this.tyreGrip = [tyreGripAt(spec.tyreType, 50), tyreGripAt(spec.tyreType, 50)];
    this.latAcc = 0;
    this._fwd = new CANNON.Vec3();
    this._right = new CANNON.Vec3();
    this._tmp = new CANNON.Vec3();
  }

  get rpm() { return this.drivetrain.rpm; }

  /** Called on contact with a barrier (impact speed m/s). */
  wallHit(v) {
    this.wallTimer = Math.max(this.wallTimer, 0.5 + Math.min(0.7, v * 0.05));
    this.drivetrain.antiStall = 3;
  }

  /** Place the car at a world position with a heading (rad about Y). */
  reset(x, y, z, heading) {
    const b = this.body;
    b.position.set(x, y + this.spec.cgHeight + 0.15, z);
    b.quaternion.setFromAxisAngle(new CANNON.Vec3(0, 1, 0), heading);
    b.velocity.setZero();
    b.angularVelocity.setZero();
    b.force.setZero();
    b.torque.setZero();
    this.drivetrain.wheelW = 0;
    this.steer = 0;
  }

  /**
   * @param input { throttle, brake, clutch, steer(-1..1, + = left) }
   */
  update(dt, input) {
    const s = this.spec, dtn = this.drivetrain, b = this.body, wi = this.vehicle.wheelInfos;

    b.quaternion.vmult(this._fwd.set(0, 0, -1), this._fwd);
    b.quaternion.vmult(this._right.set(1, 0, 0), this._right);
    const v = b.velocity.dot(this._fwd);
    const vLat = b.velocity.dot(this._right);
    this.speed = v;

    // --- Steering: speed-sensitive lock + rate limit, Ackermann geometry.
    // At speed, full lock is capped at ~3× the angle for limit cornering: enough to bite hard and
    // scrub speed into a hairpin, not enough to throw the car into a spin. While sliding, extra
    // lock is released for counter-steer.
    const vv = Math.max(Math.abs(v), 1);
    const gripLock = 3.0 * s.wheelbase * s.tyreMu * this.surfaceMu * 9.81 / (vv * vv);
    // Counter-steer = steering toward where the car is actually travelling (+ steer is left, + vLat is right)
    const counter = input.steer * vLat < 0 && Math.abs(v) > 4;
    const counterRoom = counter ? Math.min(0.3, Math.atan2(Math.abs(vLat), Math.abs(v))) : 0;
    const lock = Math.min(s.maxSteer / (1 + (v / s.steerSpeedFalloff) ** 2), Math.max(0.04, gripLock)) + counterRoom;
    const target = clamp(input.steer, -1, 1) * lock;
    const rate = 2.4 * dt;
    this.steer += clamp(target - this.steer, -rate, rate);
    const d = this.steer;
    if (Math.abs(d) > 1e-4) {
      const R = s.wheelbase / Math.tan(Math.abs(d));
      const inner = Math.atan(s.wheelbase / (R - s.trackFront / 2));
      const outer = Math.atan(s.wheelbase / (R + s.trackFront / 2));
      const sg = Math.sign(d);
      // + steer = left turn → left wheel (0) is the inner one
      this.vehicle.setSteeringValue(sg > 0 ? inner : -outer, 0);
      this.vehicle.setSteeringValue(sg > 0 ? outer : -inner, 1);
    } else {
      this.vehicle.setSteeringValue(0, 0);
      this.vehicle.setSteeringValue(0, 1);
    }

    // Turn-in assist: when the car is turning less than the front wheels ask for (understeer),
    // help the nose rotate toward that yaw rate. Capped at a 1.6 g-equivalent rate and never
    // pushes past the request, so it can't spin the car; it switches off while sliding.
    if (Math.abs(v) > 4 && Math.abs(d) > 0.01 && this.rearLoose < 0.15) {
      const want = v * Math.tan(d) / s.wheelbase;
      const cap = (s.turnInAssist || 1.6) * 9.81 / Math.abs(v);
      const target = clamp(want, -cap, cap);
      const yaw = b.angularVelocity.y;
      if (Math.sign(target) === Math.sign(want) && Math.abs(yaw) < Math.abs(target) && Math.sign(yaw || target) === Math.sign(target)) {
        b.angularVelocity.y += (target - yaw) * Math.min(1, dt * 3.5);
      }
    }

    // --- Drivetrain → driven tyres (rear, front or all four)
    const hbOn = !!input.handbrake;
    const rwd = this.drive === 'RWD';
    dtn.throttleInput = input.throttle;
    dtn.brakeInput = input.brake;
    this.brakeInput = input.brake;
    dtn.clutchPedal = input.clutch;
    // The hand brake always locks the rears. RWD: through the driven axle (clutch opens so it can't
    // stall). AWD: the clutch opens and the rears are braked separately. FWD: the rears just lock.
    dtn.handbrake = hbOn && this.drive !== 'FWD' ? 1 : 0;
    const drv = this.driven;
    const load = (i) => (wi[i].raycastResult.body ? Math.min(wi[i].suspensionForce, this.loadCap[i]) : 0);
    const gripAx = (i) => this.tyreGrip[i < 2 ? 0 : 1];
    const mu = s.tyreMu * this.surfaceMu;
    // Differential: an open diff sends equal torque to both wheels, so the lightly loaded inside
    // wheel limits the axle (it spins first in a corner); a limited-slip diff shares most of the
    // rest; a welded/locked axle uses both tyres fully (but scrubs and pushes in tight turns)
    const axleN = (a, b) => {
      const A = load(a), B = load(b), lo = Math.min(A, B), hi = Math.max(A, B);
      return this.diff === 'open' ? 2 * lo : this.diff === 'locked' ? A + B : lo + hi - 0.45 * (hi - lo);
    };
    // AWD with the hand brake pulled: the rears are locked, so only the fronts carry drive
    const hbAwd = hbOn && this.drive === 'AWD';
    let N;
    // Brakes work on every wheel on its own: no diff or centre split while braking
    const braking = input.brake > 0.05 && Math.abs(v) > 0.5;
    this._braking = braking;
    const Nf = (braking ? load(0) + load(1) : axleN(0, 1)) * gripAx(0), Nr = (braking ? load(2) + load(3) : axleN(2, 3)) * gripAx(2);
    if (this.drive === 'FWD') N = Nf;
    else if (this.drive === 'RWD') N = Nr;
    else if (hbAwd || braking) N = hbAwd ? Nf : Nf + Nr;
    else {
      // Centre split: the axle asked for more than its share of grip spins first
      const sf = this.awdSplit, strict = Math.min(Nf / sf, Nr / (1 - sf));
      N = Math.min(Nf + Nr, 0.6 * strict + 0.4 * (Nf + Nr));
    }
    // Drag slicks: far more straight-line bite (driveMuK) than their cornering grip suggests — but
    // only when driving: a braking drag slick grips like any other tyre
    const F = dtn.step(dt, v, N, mu * (s.driveMuK || 1), mu);
    const axleShare = (i) => {
      if (this.drive !== 'AWD') return 1;
      if (hbAwd) return i < 2 ? 1 : 0;
      if (braking) { const f = load(0) + load(1), r = load(2) + load(3); return (i < 2 ? f : r) / Math.max(1, f + r); }
      return i < 2 ? this.awdSplit : 1 - this.awdSplit;
    };
    for (let i = 0; i < 4; i++) {
      const isDriven = drv.includes(i) && !(hbAwd && i >= 2);
      const mate = i ^ 1, La = load(i), Lb = load(mate), ax = La + Lb;
      // within an axle: torque goes by load (LSD / locked); an open diff splits it 50/50
      const within = ax > 1 ? (this.diff === 'open' && !braking ? 0.5 : La / ax) : 0;
      this.vehicle.applyEngineForce(isDriven && La > 1 ? F * axleShare(i) * within : 0, i);
    }
    const Nd = N;

    // Wheelspin / lock-up eats lateral grip on the driven axle: power oversteer on the RWD car, power
    // understeer on the FWD one (both ends, a little, on AWD). The fall-off is progressive and never
    // below ~45 %, so a spinning rear steps out into a slide rather than snapping round.
    const sl = Math.abs(dtn.slip);
    const latFactor = Math.max(0.45, 1 / (1 + Math.pow(Math.max(0, sl - 0.08) * 2.0, 1.5)));
    // Hand brake: locked rears slide sideways easily → the tail swings out into a drift
    const hb = hbOn && Math.abs(v) > 3 ? 0.5 : 1;
    let rearLat = this.drive === 'FWD' ? 1 : latFactor;
    let frontLat = this.drive === 'RWD' ? 1 : latFactor;
    if (this.drive === 'AWD') {
      // A rear-biased split lets the tail go first under power (and a front-biased one pushes)
      const lost = 1 - latFactor;
      rearLat = clamp(1 - lost * clamp((1 - this.awdSplit) * 2, 0.4, 1.6), 0.4, 1);
      frontLat = clamp(1 - lost * clamp(this.awdSplit * 2, 0.4, 1.6), 0.4, 1);
    }
    // A welded axle spinning both tyres steps out harder than one with a diff
    if (this.diff === 'locked' && this.drive !== 'FWD' && latFactor < 0.97) rearLat = Math.max(0.4, rearLat - 0.08);
    wi[2].frictionSlip = wi[3].frictionSlip = s.frictionSlipRear * mu * gripAx(2) * rearLat * hb;
    this.rearLoose = 1 - rearLat * hb;
    this.frontLoose = 1 - frontLat;

    // Drift feel: extra yaw damping while the rear is loose makes the rotation build gradually
    // (holdable with throttle and counter-steer instead of an instant spin)
    if (this.rearLoose > 0.02) b.angularVelocity.y *= Math.max(0, 1 - this.rearLoose * (hb < 1 ? 1.8 : 3.2) * dt);

    // Wheelie: a launch-control or nitrous start puts so much torque through the rears that the
    // nose rears up and the front wheels leave the ground for a moment. Pitch-up torque scales
    // with drive force, fades with speed and is capped near 6° so the car always comes back down.
    const boost = s.wheelieTorque > 0 ? Math.max(dtn.launchTimer > 0 ? 1 : 0, dtn.nitrousAmt) : 0;
    let wl = boost * clamp((F - 7000) / 9000, 0, 1) * clamp(1 - Math.abs(v) / 17, 0, 1);
    b.quaternion.vmult(this._tmp.set(0, 0, -1), this._tmp);
    const pitch = Math.asin(clamp(this._tmp.y, -1, 1));
    this.pitch = pitch;
    wl *= clamp((0.1 - pitch) / 0.07, 0, 1);                 // soft cap: eases off from ~2° to ~6°
    this.wheelieAmt += (wl - this.wheelieAmt) * Math.min(1, dt * 6);   // ramp in/out, no jolts
    this.wheelie = this.wheelieAmt;
    // (damping keeps running ~1 s after the lift so the nose settles; not on hills, where pitch is just the grade)
    if (this.wheelieAmt > 0.01) this.wheelieHold = 1; else if (this.wheelieHold > 0) this.wheelieHold -= dt;
    if (rwd && (this.wheelieAmt > 0.01 || (this.wheelieHold > 0 && pitch > 0.02))) {
      // Pitch-rate damping while the nose is up, so it settles back down instead of slamming
      b.quaternion.vmult(this._right.set(1, 0, 0), this._right);
      const pitchRate = b.angularVelocity.dot(this._right);
      const T = s.wheelieTorque * this.wheelieAmt - 9000 * pitchRate * (pitch > 0.01 ? 1 : 0);
      b.quaternion.vmult(this._tmp.set(T, 0, 0), this._tmp);
      b.torque.vadd(this._tmp, b.torque);
    }

    // Wheelie bars: past ~6° nose-up the bar touches down behind the rear axle and pushes back,
    // so a 3 g launch can't rotate the car onto its tail (or over it)
    if (pitch > WHEELIE_BAR) {
      b.quaternion.vmult(this._right.set(1, 0, 0), this._right);
      const pitchRate = b.angularVelocity.dot(this._right);
      const T = -(pitch - WHEELIE_BAR) * 9 * s.inertia.pitch * 60 - Math.max(0, pitchRate) * s.inertia.pitch * 14;
      b.quaternion.vmult(this._tmp.set(T, 0, 0), this._tmp);
      b.torque.vadd(this._tmp, b.torque);
    }

    // With traction control on, trim the throttle once the slide angle gets excessive
    const slideAngle = Math.abs(v) > 4 ? Math.atan2(Math.abs(vLat), Math.abs(v)) * 57.3 : 0;
    this.slideAngle = slideAngle;
    const ang = TCS_LEVELS[dtn.tractionControl ? dtn.tcsLevel : 0].angle;
    dtn.stabilityCut = dtn.tractionControl ? clamp((slideAngle - ang) / 22, 0, dtn.tcsLevel >= 3 ? 1 : 0.75) : 0;
    wi[0].frictionSlip = wi[1].frictionSlip = s.frictionSlipFront * mu * gripAx(0) * frontLat;
    // cannon caps each wheel's combined (drive × 0.5, side) impulse at load × frictionSlip, so a
    // huge drive force would silently eat the tyre's cornering grip and spin a big-power car.
    // Grip lost to wheelspin is already modelled above (latFactor): give the drive force its own room.
    if (Nd > 1) for (const i of drv) {
      const Ni = load(i);
      if (Ni < 1) continue;
      const fx = 0.5 * Math.abs(wi[i].engineForce) / Ni;
      wi[i].frictionSlip = Math.hypot(wi[i].frictionSlip, fx);
    }

    // Service brakes on the undriven axle (cannon's brake is an impulse per step; the driven axle is
    // braked inside the drivetrain), plus the hand brake on the rears of the FWD and AWD cars
    // Disc temperature → fade (and cold race pads); the friction factor reaches the drivetrain too
    const bc = this.brakeCompound;
    const fade = brakeFade(bc, this.brakeTemp);
    this.brakeFade = dtn.brakeFade = fade;
    this.brakeTemp = brakeHeat(bc, this.brakeTemp, input.brake * s.maxBrakeForce * fade * Math.abs(v), v, dt);
    const bias = s.brakeBiasFront;
    // Each wheel's brake is capped at what its tyre can grip: with ABS it holds right at the peak,
    // without (the Charger) the wheel locks and slides at ~85 %
    // (the anti-dive torque below props the nose up, which hides that share of the load transfer from
    // the springs: add it back, since the tyres still carry it)
    const adN = ANTI_DIVE * this.brakeForce * s.cgHeight / (this.rearAxleZ - this.frontAxleZ) / 2;
    const brakeLoad = (i) => (wi[i].raycastResult.body ? Math.min(this.loadCap[i], load(i) + (i < 2 ? adN : -adN)) : 0);
    const capped = (i, demand) => {
      const cap = s.tyreMu * this.surfaceMu * gripAx(i) * Math.max(0, brakeLoad(i)) * dt;
      if (demand <= cap) return demand;
      this.locked = true;
      return cap * (s.abs ? 1 : 0.85);
    };
    this.locked = false;
    const fbD = this.drive === 'RWD' ? input.brake * s.maxBrakeForce * fade * bias * 0.5 * dt : 0;
    const rbD = this.drive === 'FWD' ? input.brake * s.maxBrakeForce * fade * (1 - bias) * 0.5 * dt : 0;
    let fb = capped(0, fbD), fb1 = capped(1, fbD);
    let rbService = Math.min(capped(2, rbD), capped(3, rbD));
    this.absActive = this.locked && !!s.abs;
    // Whole-car limit: tyres can't decelerate the car harder than grip (+ downforce) allows —
    // ~1.0-1.2 g on street tyres, ~1.6-1.9 g on slicks, never the 4-5 g a huge brake could ask for
    const vSq = v * v;
    const downforce = 0.5 * 1.225 * (s.downforce || 0) * vSq;
    const aMax = (Math.min(s.tyreMu * this.surfaceMu, 1.9) * Math.max(this.tyreGrip[0], this.tyreGrip[1]) + downforce / (s.mass * 9.81)) * 9.81;
    const fwdSign = v >= 0 ? 1 : -1;
    const dtBrake = Math.max(0, -F * fwdSign);                    // driven-axle brake / engine braking
    let svc = (fb + fb1 + 2 * rbService) / dt;
    const room = Math.max(0, s.mass * aMax - dtBrake);
    if (svc > room && svc > 1) {
      const k = room / svc;
      fb *= k; fb1 *= k; rbService *= k; svc = room;
    }
    const rbHand = hbOn && !rwd ? s.handbrakeTorque / s.wheelRadius * 0.5 * dt : 0;
    this.vehicle.setBrake(fb, 0);
    this.vehicle.setBrake(fb1, 1);
    this.vehicle.setBrake(rbService + rbHand, 2);
    this.vehicle.setBrake(rbService + rbHand, 3);
    const Fbrake = Math.abs(v) > 0.5 ? (input.brake > 0.02 ? svc + dtBrake : 0) : 0;
    this.brakeForce = Fbrake;

    // --- Pitch under braking. cannon applies each tyre's brake at the road, a full CoG height below
    // the centre of mass, so a big brake would slam the nose down, bottom the front springs and
    // trip over the front wheels. Real suspension reacts part of that moment through its
    // geometry (anti-dive) and the bump stops stop the rest at a few degrees.
    b.quaternion.vmult(this._right.set(1, 0, 0), this._right);
    const pitchRate = b.angularVelocity.dot(this._right);
    let lF = 0, lR = 0, nF = 0, nR = 0;
    for (let i = 0; i < 4; i++) {
      if (!wi[i].raycastResult.body) continue;
      if (i < 2) { lF += wi[i].suspensionLength; nF++; } else { lR += wi[i].suspensionLength; nR++; }
    }
    const dive = nF && nR ? Math.atan2(lF / nF - lR / nR, this.rearAxleZ - this.frontAxleZ) : 0;
    this.dive = dive;
    let Tp = 0;
    if (Fbrake > 0) Tp += ANTI_DIVE * Fbrake * s.cgHeight;
    if (nF && nR && dive < -MAX_DIVE * 0.6) {
      // progressive bump stop + damping of the nose-down rate (no rebound kick: it only ever resists)
      const ex = -dive - MAX_DIVE * 0.6;
      Tp += s.inertia.pitch * (260 * ex + 2600 * Math.max(0, ex - MAX_DIVE * 0.4) + 10 * Math.max(0, -pitchRate));
    }
    if (Tp > 0) {
      b.quaternion.vmult(this._tmp.set(Tp, 0, 0), this._tmp);
      b.torque.vadd(this._tmp, b.torque);
    }
    // Aero downforce (cars with wings / diffusers), straight down through the body
    if (downforce > 1) {
      b.quaternion.vmult(this._tmp.set(0, -downforce, 0), this._tmp);
      b.applyForce(this._tmp);
    }

    // --- Aero drag + rolling resistance
    const vel = b.velocity;
    const sp = vel.length();
    if (sp > 0.05) {
      const grounded = wi.some(w => w.raycastResult.body);
      const drag = 0.5 * 1.225 * s.dragCoefficient * s.frontalArea * sp * sp;
      const roll = grounded ? s.rollingResistance * this.surfaceDrag * s.mass * 9.81 * Math.min(1, sp / 0.5) : 0;
      const k = -(drag + roll) / sp;
      b.applyForce(this._tmp.set(vel.x * k, vel.y * k * 0.2, vel.z * k));
    }

    // Scraping a wall: damp the spin the impact induces so the car straightens up and slides along it
    if (this.wallTimer > 0) {
      this.wallTimer -= dt;
      const k = Math.max(0, 1 - 6 * dt);
      b.angularVelocity.y *= k;
      b.angularVelocity.x *= k; b.angularVelocity.z *= k;
    }

    // Welded / locked axle: both wheels must turn at the same speed, so at parking-lot to medium
    // speeds the inside tyre scrubs and the car resists turning (until the tyres are spinning)
    if (this.diff === 'locked' && this.drive !== 'FWD' && Math.abs(v) > 1 && Math.abs(v) < 30 && latFactor > 0.9) {
      b.angularVelocity.y *= Math.max(0, 1 - dt * 0.9 * (1 - Math.abs(v) / 30));
    }

    // --- Tyre temperatures (front / rear axle): heat from wheelspin, sliding, cornering load and
    // braking; cooled by the air (more at speed). Grip follows each tyre's working window.
    {
      const va = Math.abs(v), T = this.tyreTemp;
      const latA = Math.abs(b.angularVelocity.y * v);
      this.latAcc = latA;
      const corner = Math.min(2.2, latA / 9.81) * va * 0.11;
      const slideHeat = Math.abs(vLat) * s.mass * 9.81 * 0.5 * 9e-5;
      const spinHeat = Math.abs(dtn.wheelW * s.wheelRadius - v) * Math.abs(F) * 8.75e-5;
      const brk = this.brakeForce * va * 2.4e-6 * (this.locked && !s.abs ? 3 : 1);
      const fDriven = this.drive !== 'RWD', rDriven = this.drive !== 'FWD';
      const share = this.drive === 'AWD' ? [this.awdSplit, 1 - this.awdSplit] : [1, 1];
      const heat = [
        va * 0.015 + corner + slideHeat * 0.6 + brk * s.brakeBiasFront + (fDriven ? spinHeat * share[0] : 0),
        va * 0.015 + corner * 0.9 + slideHeat + brk * (1 - s.brakeBiasFront) + (rDriven ? spinHeat * share[1] : 0) + (hbOn && va > 2 ? va * 0.2 : 0),
      ];
      for (let a = 0; a < 2; a++) {
        T[a] += (Math.min(heat[a], 45) - (T[a] - AMBIENT_T) * (0.02 + 0.0016 * va)) * dt;
        T[a] = clamp(T[a], AMBIENT_T - 5, 190);
        this.tyreGrip[a] = tyreGripAt(s.tyreType, T[a]);
      }
    }

    // Telemetry for audio/effects
    this.lateralSlip = Math.abs(vLat);
    this.frontSlide = (wi[0].sliding || wi[1].sliding) ? 1 : 0;

    // Visual wheel spin rates
    const fw = v / s.wheelRadius;
    for (let i = 0; i < 4; i++) {
      const locked = (i >= 2 && hbOn) || (input.brake > 0.85 && Math.abs(v) < 0.3);
      const lockF = i < 2 && this.locked && !s.abs && input.brake > 0.3;
      this.wheelSpin[i] = drv.includes(i) && !(hbAwd && i >= 2) ? dtn.wheelW : locked || lockF ? 0 : fw;
    }
  }

  /** Grip loss metric 0..1 for tyre squeal & smoke. */
  tyreScrub() {
    const longi = Math.min(1, Math.max(0, Math.abs(this.drivetrain.slip) - 0.08) * 2.5);
    const lat = Math.min(1, Math.max(0, this.lateralSlip - 1.6) / 5);
    return Math.max(longi, lat * Math.min(1, Math.abs(this.speed) / 6));
  }

  isUpsideDown() {
    const up = this.body.quaternion.vmult(new CANNON.Vec3(0, 1, 0));
    return up.y < 0.3;
  }
}
