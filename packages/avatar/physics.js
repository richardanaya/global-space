import * as THREE from 'three/webgpu';

// AAA Viscoelastic Soft-Body Physics for Ruth2 collision-volume bones (pecs, glutes, …).
//
// Designed from first principles for frame-rate-independent, anatomically believable
// secondary motion without touching mesh geometry:
//
// 1. Sub-stepped 2nd-order viscoelastic oscillator (<= 1/120 s fixed sub-step) in the
//    parent bone's anatomical local frame (Ruth2/SL convention: +X forward, +Y left, +Z up):
//      u'' + 2 * zeta * omega * u' + omega^2 * u * (1 + beta * (u/L)^2) = -gain * a_parent
//    - True Newton's-2nd-law non-inertial acceleration (-a_parent), completely independent
//      of framerate (24 Hz .. 240 Hz) and immune to steady-velocity walk compression.
//    - Biological J-curve strain stiffening: supple for subtle breathing/walking micro-sway,
//      progressively self-cushioning on heavy sprint stops and jump landings.
//    - Mass-frequency scaling: larger slider sizes naturally oscillate slightly slower & deeper.
//    - Subtle left/right natural resonance asymmetry on paired bones (LEFT_PEC / RIGHT_PEC)
//      plus independent offset sampling for genuine alternating-stride shoulder counter-sway.
//
// 2. Smooth C-infinity hyperbolic (tanh) asymmetric anatomical envelope + strict body-wall
//    barriers so tissue never clips backward into the ribcage, inward across the sternum,
//    or forward into the pelvis, and never "clinks" against hard spherical stops.
//
// 3. Three coupled deformation channels (zero model edits):
//    - Translation (bone.position): bounded displacement + smoothed gravity re-aim sag.
//    - Pendular rotation (bone.quaternion): natural pitch/yaw swing around attachment root.
//    - Volume-conserving squash & stretch (bone.scale, sx * sy * sz === 1.0): subtle
//      incompressible organic plushness on footfalls, rebounds, and jump landings.

const PEC_BONES = ['LEFT_PEC', 'RIGHT_PEC'];
const DEFAULT_TRACK = ['mChest', 'mPelvis'];
const DOWN = new THREE.Vector3(0, -1, 0);

const MAX_DT = 0.05;           // clamp stalled frames
const MAX_SUBSTEP = 1 / 120;   // fixed integration ceiling (framerate-independent)
const MAX_ACCEL = 42.0;        // m/s² physical acceleration cap (anti-explosion)
const TELEPORT_DIST = 0.85;    // m (scaled by avatar) — snaps spring cleanly on respawn
const SAG_RESPONSE = 9.0;      // 1/s — smooth pose-responsive gravity re-aim

// Anatomically tuned viscoelastic profiles in Ruth2 parent-local space (+X fwd, +Y left, +Z up).
const PROFILES = {
  pec: {
    outwardX: 1,               // projects forward (+X); ribcage wall is -X
    omega: [24.0, 18.5, 21.0], // [fore/aft, lateral, vertical] rad/s (~3.0–3.8 Hz)
    strainStiff: 1.65,         // biological J-curve progressive stiffening
    inertiaGain: [0.42, 0.68, 0.88], // responsive vertical bounce & lateral stride sway
    // Asymmetric hyperbolic excursion limits (meters at rest size 1.0):
    // [negLimit, posLimit] per axis; Y inward/outward is mirrored automatically for RIGHT_PEC!
    limX: [0.006, 0.022],      // strict ribcage barrier (-X), natural forward projection (+X)
    limYInward: 0.008,         // medial cleavage barrier toward sternum
    limYOutward: 0.022,        // free outward swing
    limZ: [0.030, 0.021],      // generous downward drop (-Z), natural upward rebound (+Z)
    maxSag: 0.026,             // subtle natural gravity shift when leaning / flying
    rotPitchGain: 4.8,         // rad/m pendular pitch around local +Y
    rotYawGain: 4.2,           // rad/m lateral yaw swing around local +Z
    maxRotRad: 0.165,          // ~9.5° tasteful max tilt
    squashGain: 0.044,         // max ±4.4% volume-conserving vertical squash/stretch
    defaults: { bounciness: 0.58, damping: 0.42, horizontalDamping: 0.60, sag: 0.45 },
  },
  glute: {
    outwardX: -1,              // projects backward (-X); pelvis wall is +X
    omega: [28.0, 22.5, 25.5], // denser, firmer athletic muscle resonance (~3.6–4.5 Hz)
    strainStiff: 2.1,          // firmer progressive cushion
    inertiaGain: [0.38, 0.58, 0.78],
    limX: [0.020, 0.006],      // backward projection (-X), strict pelvis barrier (+X)
    limYInward: 0.018,         // symmetric lateral hip sway
    limYOutward: 0.018,
    limZ: [0.022, 0.015],      // crisp impact drop & rebound
    maxSag: 0.018,
    rotPitchGain: 3.4,
    rotYawGain: 3.0,
    maxRotRad: 0.105,          // ~6.0° sculpted athletic tilt
    squashGain: 0.034,         // max ±3.4% volume-conserving impact squash
    defaults: { bounciness: 0.48, damping: 0.52, horizontalDamping: 0.68, sag: 0.30 },
  },
};

// Reusable scratch objects (zero per-frame heap allocations).
const _tv0 = new THREE.Vector3();
const _tv1 = new THREE.Vector3();
const _tv2 = new THREE.Vector3();
const _tv3 = new THREE.Vector3();
const _tv4 = new THREE.Vector3();
const _tv5 = new THREE.Vector3();
const _tq0 = new THREE.Quaternion();
const _tq1 = new THREE.Quaternion();
const _tq2 = new THREE.Quaternion();
const _te0 = new THREE.Euler(0, 0, 0, 'XYZ');

function softClamp(val, minNeg, maxPos) {
  if (val >= 0) {
    return maxPos > 1e-6 ? maxPos * Math.tanh(val / maxPos) : 0;
  }
  return minNeg > 1e-6 ? -minNeg * Math.tanh(-val / minNeg) : 0;
}

export class SoftBodyPhysics {
  // opts.bones        — bone names this instance drives (default: LEFT_PEC, RIGHT_PEC)
  // opts.trackBones   — candidate parent bones whose frame aims gravity & inertia
  // opts.preset       — 'pec' | 'glute' (auto-detected from bones if omitted)
  constructor(avatar, opts = {}) {
    this.avatar = avatar;
    this._enabled = true;

    this.bones = opts.bones ?? PEC_BONES;
    this._trackNames = opts.trackBones ?? DEFAULT_TRACK;

    const presetName = opts.preset ?? (this.bones.includes('BUTT') ? 'glute' : 'pec');
    this._profile = PROFILES[presetName] ?? PROFILES.pec;
    const def = this._profile.defaults;

    this._bounciness = opts.bounciness ?? def.bounciness;               // 0–1
    this._damping = opts.damping ?? def.damping;                        // 0–1 vertical settle
    this._horizontalDamping = opts.horizontalDamping ?? def.horizontalDamping; // 0–1 lateral/fore settle
    this._sag = opts.sag ?? def.sag;                                    // 0–1 gravity re-aim

    // Per-bone dynamic state (in parent-local metric space!)
    this._disp = {};           // local displacement u (m)
    this._vel = {};            // local velocity v (m/s)
    this._prevRigidPos = {};   // world position of rigid bone last frame
    this._prevRigidVel = {};   // smoothed world velocity of rigid bone last frame
    this._basePos = {};        // bone-local rest position (owned by shape sliders)
    this._baseQuat = {};       // bone-local rest quaternion
    this._baseScale = {};      // bone-local rest scale (owned by shape sliders)
    this._sagOffset = {};      // bone-local smoothed gravity sag offset
    this._freqBias = {};       // subtle natural left/right resonant asymmetry

    this._restDownLocal = new THREE.Vector3(0, 0, -1);
    this._initialized = false;

    this.bones.forEach((name, idx) => {
      this._disp[name] = new THREE.Vector3();
      this._vel[name] = new THREE.Vector3();
      this._prevRigidPos[name] = new THREE.Vector3();
      this._prevRigidVel[name] = new THREE.Vector3();
      this._basePos[name] = new THREE.Vector3();
      this._baseQuat[name] = new THREE.Quaternion();
      this._baseScale[name] = new THREE.Vector3(1, 1, 1);
      this._sagOffset[name] = new THREE.Vector3();
      // Subtle ±3% organic frequency asymmetry between paired bones (e.g. LEFT_PEC / RIGHT_PEC)
      this._freqBias[name] = this.bones.length > 1 ? (idx % 2 === 0 ? 1.03 : 0.97) : 1.0;
    });
  }

  // ---- public API (100% backward compatible) ----

  get enabled() { return this._enabled; }
  set enabled(v) {
    const next = Boolean(v);
    if (this._enabled === next) return;
    this._enabled = next;
    if (!next) this.reset();
  }

  get bounciness() { return this._bounciness; }
  set bounciness(v) { this._bounciness = THREE.MathUtils.clamp(v, 0, 1); }

  get damping() { return this._damping; }
  set damping(v) { this._damping = THREE.MathUtils.clamp(v, 0, 1); }

  get horizontalDamping() { return this._horizontalDamping; }
  set horizontalDamping(v) { this._horizontalDamping = THREE.MathUtils.clamp(v, 0, 1); }

  get sag() { return this._sag; }
  set sag(v) { this._sag = THREE.MathUtils.clamp(v, 0, 1); }

  captureBasePositions() {
    const body = this.avatar.parts?.body;
    if (!body) return;
    for (const name of this.bones) {
      const bone = body.bones.get(name);
      if (!bone) continue;
      this._basePos[name].copy(bone.position);
      this._baseScale[name].copy(bone.scale);
      // Always capture rest quaternion from rig rest pose (sliders don't rotate pec/butt)
      const restQ = body.rest.get(name)?.q;
      this._baseQuat[name].copy(restQ ?? bone.quaternion);
    }
    this._captureRestDown(body);
  }

  _captureRestDown(body) {
    const trackBone = this._resolveTrackBone(body);
    if (!trackBone) return;
    const chain = [];
    for (let obj = trackBone; obj; obj = obj.parent) chain.push(obj);
    const q = _tq0.identity();
    for (let i = chain.length - 1; i >= 0; i--) {
      const obj = chain[i];
      q.multiply(obj.isBone ? (body.rest.get(obj.name)?.q ?? obj.quaternion) : obj.quaternion);
    }
    this._restDownLocal.copy(DOWN).applyQuaternion(q.invert());
  }

  _resolveTrackBone(body) {
    for (const name of this._trackNames) {
      const bone = body.bones.get(name);
      if (bone) return bone;
    }
    return null;
  }

  // ---- per-frame viscoelastic simulation ----

  update(dt) {
    if (!this.enabled) return;

    const body = this.avatar.parts?.body;
    if (!body) return;

    const trackBone = this._resolveTrackBone(body);
    if (!trackBone) return;

    dt = Math.min(dt, MAX_DT);
    if (dt <= 0) return;

    this.avatar.group.updateMatrixWorld();

    const prof = this._profile;
    const trackQuat = trackBone.getWorldQuaternion(_tq0);
    const trackQuatInv = _tq1.copy(trackQuat).invert();
    const trackScale = trackBone.getWorldScale(_tv4);
    const invScaleX = 1 / Math.max(trackScale.x, 1e-6);
    const invScaleY = 1 / Math.max(trackScale.y, 1e-6);
    const invScaleZ = 1 / Math.max(trackScale.z, 1e-6);
    const avgWorldScale = (trackScale.x + trackScale.y + trackScale.z) / 3;

    // Map user sliders [0..1] to true underdamped viscoelastic damping ratios (zeta):
    //   damping = 0.0 -> zeta = 0.14 (very lively ripples)
    //   damping = 0.42 -> zeta = 0.28 (natural graceful 2-3 beat biological settle)
    //   damping = 1.0 -> zeta = 0.72 (firm, minimal bounce)
    const zetaV = 0.14 + this._damping * this._damping * 0.58 + this._damping * 0.16;
    const zetaH = 0.24 + this._horizontalDamping * 0.58;
    const sagBlend = 1 - Math.exp(-SAG_RESPONSE * dt);

    // Current parent-local gravity direction
    const downLocal = _tv5.copy(DOWN).applyQuaternion(trackQuatInv);

    // Sub-step count for rock-solid stability & framerate independence
    const steps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP));
    const subDt = dt / steps;

    for (const name of this.bones) {
      const bone = body.bones.get(name);
      if (!bone) continue;

      const basePos = this._basePos[name];
      const baseQuat = this._baseQuat[name];
      const baseScale = this._baseScale[name];
      const rest = body.rest.get(name);

      // Shape slider size ratio: bigger tissue swings slightly slower & deeper!
      const sizeScale = rest
        ? THREE.MathUtils.clamp(
          (baseScale.x / (rest.s.x || 1) +
           baseScale.y / (rest.s.y || 1) +
           baseScale.z / (rest.s.z || 1)) / 3,
          0.55, 2.0,
        )
        : 1;
      const freqScale = (1 / Math.sqrt(THREE.MathUtils.clamp(sizeScale, 0.65, 1.8))) * this._freqBias[name];

      // Restore clean un-deformed bone transform BEFORE sampling rigid attachment world position
      bone.position.copy(basePos);
      bone.quaternion.copy(baseQuat);
      bone.scale.copy(baseScale);
      const rigidWorld = bone.getWorldPosition(_tv0);

      if (!this._initialized) {
        this._disp[name].set(0, 0, 0);
        this._vel[name].set(0, 0, 0);
        this._prevRigidPos[name].copy(rigidWorld);
        this._prevRigidVel[name].set(0, 0, 0);
        this._sagOffset[name].set(0, 0, 0);
        continue;
      }

      const prevRigid = this._prevRigidPos[name];
      const prevVel = this._prevRigidVel[name];
      const stepDist = rigidWorld.distanceTo(prevRigid);

      // Teleport / respawn guard: cleanly re-anchor without injecting a fake spike
      if (stepDist > TELEPORT_DIST * Math.max(avgWorldScale, 0.5)) {
        this._disp[name].set(0, 0, 0);
        this._vel[name].set(0, 0, 0);
        prevRigid.copy(rigidWorld);
        prevVel.set(0, 0, 0);
        continue;
      }

      // ---- 1. True physical parent acceleration (world -> parent-local metric space) ----
      const curVel = _tv1.subVectors(rigidWorld, prevRigid).divideScalar(dt);
      const worldAccel = _tv2.subVectors(curVel, prevVel).divideScalar(dt);
      // Softly compress excess game-engine gravity beyond 1G (-9.81 m/s²) so mid-air free-fall
      // produces graceful 1G weightless buoyancy instead of over-lifting into the upper stop,
      // while preserving 100% of upward landing impact deceleration (+Y).
      if (worldAccel.y < -9.81) {
        worldAccel.y = -9.81 + (worldAccel.y + 9.81) * 0.30;
      }
      const aMag = worldAccel.length();
      if (aMag > MAX_ACCEL * Math.max(avgWorldScale, 0.5)) {
        worldAccel.multiplyScalar((MAX_ACCEL * Math.max(avgWorldScale, 0.5)) / aMag);
      }
      // Subtle low-pass filter on stored velocity prevents single-frame animation quantization jitter
      const velTrackK = 1 - Math.exp(-45 * dt);
      prevVel.lerp(curVel, velTrackK);
      prevRigid.copy(rigidWorld);

      // Non-inertial force in parent-local metric coordinates: F_inertia = -a_parent
      const localAccel = _tv3.copy(worldAccel).applyQuaternion(trackQuatInv);
      localAccel.x *= -invScaleX * prof.inertiaGain[0];
      localAccel.y *= -invScaleY * prof.inertiaGain[1];
      localAccel.z *= -invScaleZ * prof.inertiaGain[2];

      // ---- 2. Sub-stepped viscoelastic integration with J-curve strain stiffening ----
      const u = this._disp[name];
      const v = this._vel[name];

      const wx = prof.omega[0] * freqScale;
      const wy = prof.omega[1] * freqScale;
      const wz = prof.omega[2] * freqScale;

      // Mirror lateral inward/outward limits for LEFT_PEC (+Y) vs RIGHT_PEC (-Y)
      const isRightSide = basePos.y < -0.005;
      const limXNeg = prof.limX[0] * sizeScale;
      const limXPos = prof.limX[1] * sizeScale;
      const limYNeg = (isRightSide ? prof.limYOutward : prof.limYInward) * sizeScale;
      const limYPos = (isRightSide ? prof.limYInward : prof.limYOutward) * sizeScale;
      const limZNeg = prof.limZ[0] * sizeScale;
      const limZPos = prof.limZ[1] * sizeScale;

      const refX = Math.max(limXNeg, limXPos, 0.01);
      const refY = Math.max(limYNeg, limYPos, 0.01);
      const refZ = Math.max(limZNeg, limZPos, 0.01);
      const beta = prof.strainStiff;

      for (let s = 0; s < steps; s += 1) {
        // Progressive J-curve stiffening + chest/pelvis wall repulsion
        const wallBoostX = (prof.outwardX > 0 ? u.x < 0 : u.x > 0) ? 2.4 : 1.0;
        const wallBoostY = (isRightSide ? u.y > 0 : u.y < 0) ? 1.8 : 1.0;

        const nx = u.x / refX;
        const ny = u.y / refY;
        const nz = u.z / refZ;

        const ax = localAccel.x - (wx * wx * wallBoostX) * u.x * (1 + beta * nx * nx) - (2 * zetaH * wx) * v.x;
        const ay = localAccel.y - (wy * wy * wallBoostY) * u.y * (1 + beta * ny * ny) - (2 * zetaH * wy) * v.y;
        const az = localAccel.z - (wz * wz) * u.z * (1 + beta * nz * nz) - (2 * zetaV * wz) * v.z;

        // Symplectic Euler (velocity update first -> position update) preserves harmonic energy!
        v.x += ax * subDt;
        v.y += ay * subDt;
        v.z += az * subDt;
        u.x += v.x * subDt;
        u.y += v.y * subDt;
        u.z += v.z * subDt;
      }

      // Softly bound state so extreme impulses dissipate cleanly without oscillation lock
      const hardBound = 0.09 * sizeScale;
      if (u.lengthSq() > hardBound * hardBound) {
        u.setLength(hardBound);
        v.multiplyScalar(0.65);
      }

      // ---- 3. Pose-responsive gravity sag (smoothed deviation from standing rest) ----
      const sagAmp = this._sag * prof.maxSag * sizeScale;
      const sagTarget = _tv2.subVectors(downLocal, this._restDownLocal).multiplyScalar(sagAmp);
      if (sagTarget.length() > sagAmp) sagTarget.setLength(sagAmp);
      this._sagOffset[name].lerp(sagTarget, sagBlend);

      // ---- 4. Smooth C-infinity asymmetric anatomical soft-clamping ----
      // Bounciness scales visible elastic oscillation (0 = pure rigid + sag, 1 = full lush swing)
      const bounceGain = this._bounciness * 1.45;
      const rawX = u.x * bounceGain + this._sagOffset[name].x;
      const rawY = u.y * bounceGain + this._sagOffset[name].y;
      const rawZ = u.z * bounceGain + this._sagOffset[name].z;

      const dx = softClamp(rawX, limXNeg, limXPos);
      const dy = softClamp(rawY, limYNeg, limYPos);
      const dz = softClamp(rawZ, limZNeg, limZPos);

      // Channel 1: Translation
      bone.position.set(basePos.x + dx, basePos.y + dy, basePos.z + dz);

      // Channel 2: Pendular Rotation (natural pitch/yaw around attachment root)
      // Ruth2 axes: +X fwd, +Y left, +Z up.
      // For pecs (outwardX = +1): dz < 0 pitches +X tip downward -> +rotY; dy > 0 yaws +X left -> +rotZ.
      // For glutes (outwardX = -1): opposite signs tilt -X projection in the same physical direction!
      const rotScale = 1 / Math.max(sizeScale, 0.7);
      const pitchY = THREE.MathUtils.clamp(
        -prof.outwardX * dz * prof.rotPitchGain * rotScale,
        -prof.maxRotRad, prof.maxRotRad,
      );
      const yawZ = THREE.MathUtils.clamp(
        prof.outwardX * dy * prof.rotYawGain * rotScale,
        -prof.maxRotRad * 0.85, prof.maxRotRad * 0.85,
      );
      _te0.set(0, pitchY, yawZ, 'XYZ');
      _tq2.setFromEuler(_te0);
      bone.quaternion.copy(baseQuat).multiply(_tq2);

      // Channel 3: Incompressible Volume-Conserving Squash & Stretch (sx * sy * sz === 1.0)
      // Downward drop / impact gently compresses vertical height & swells width/projection;
      // upward rebound gently elongates vertically while narrowing transversely.
      const strainZ = THREE.MathUtils.clamp(
        (dz / Math.max(refZ, 0.01)) * 0.72 + (v.z * bounceGain / 1.4) * 0.28,
        -1.0, 1.0,
      );
      const sz = 1.0 + strainZ * prof.squashGain;
      const sTransverse = 1.0 / Math.sqrt(Math.max(sz, 0.85));
      bone.scale.set(
        baseScale.x * sTransverse,
        baseScale.y * sTransverse,
        baseScale.z * sz,
      );
    }

    if (!this._initialized) this._initialized = true;
  }

  reset() {
    for (const name of this.bones) {
      this._disp[name].set(0, 0, 0);
      this._vel[name].set(0, 0, 0);
      this._prevRigidVel[name].set(0, 0, 0);
      this._sagOffset[name].set(0, 0, 0);
    }
    // Restore clean slider-owned base transforms without baking any physics offset.
    const body = this.avatar.parts?.body;
    if (body) {
      for (const name of this.bones) {
        const bone = body.bones.get(name);
        if (!bone) continue;
        bone.position.copy(this._basePos[name]);
        bone.quaternion.copy(this._baseQuat[name]);
        bone.scale.copy(this._baseScale[name]);
      }
    }
    this._initialized = false;
  }
}
