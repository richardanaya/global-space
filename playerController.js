// PlayerController — AAA physics-based third-person character controller that walks,
// jumps, and flies a global-space-avatar across a global-space-terrain heightfield.
//
// Keybindings (unchanged):
//   W A S D / arrows   move + turn        Shift    run / sprint / flight boost (hold)
//   E tap (or Space)   jump               E hold   take off (fly)
//   X / C              crouch (toggle)    F / Home toggle flight
//   drag               orbit the camera
//   E / C / PgUp/PgDn  fly up / down      2×Space  stop flying (double-tap)
//
// Built on Rapier's `KinematicCharacterController` driving a capsule collider against
// a static trimesh built from the terrain geometry, enhanced with AAA feel:
//   - Grounded inertia (snappy accel/decel), speed-matched animation cadence, and
//     3-tier Walk → Jog → Sprint progression with procedural lean & turn banking.
//   - Coyote time, jump input buffering, variable jump height (short hop vs full leap),
//     apex hang-time, weighty fall gravity, and 3-phase Jump_Start → Jump_Loop → Jump_Land.
//   - Fluid 3D flight with takeoff lift impulse, gentle hover bob, hover↔forward flight
//     blending (Swim_Idle_Loop ↔ Swim_Fwd_Loop), aerodynamic carving & turn banking,
//     climb/dive pitch, Shift turbo boost, and dynamic spring-damped camera/FOV feel.

import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { initGltfAnim, getGltfClip } from 'global-space-avatar';

const LOCO_GLB = new URL('./packages/avatar/anims/Scientist_Female.glb', import.meta.url).href;
const LOCO_ANIMS = {
  walk: 'Walk_Loop',
  run: 'Jog_Fwd_Loop',
  sprint: 'Sprint_Loop',
  stand: 'Idle_Loop',
  jump: 'Jump_Start',
  jumpLoop: 'Jump_Loop',
  jumpLand: 'Jump_Land',
  hover: 'Hover_Loop',
  crouchStart: 'Crouch_Start',
  crouchIdle: 'Crouch_Idle_Loop',
  crouchWalk: 'Crouch_Fwd_Loop',
  sitStart: 'Sit_Start',
  sitIdle: 'Sit_Loop',
};

// Tunables are in avatar-local meters, multiplied by the avatar's world scale so
// they stay meaningful however large the figure is rendered.
const WALK_SPEED = 1.65, RUN_SPEED = 4.2, SPRINT_SPEED = 5.8, CROUCH_SPEED = 1.15;
const BACK_FACTOR = 0.62;
const TURN_RATE = 2.85, TURN_RATE_SPRINT = 2.35, TURN_RATE_FLY = 2.45;
const TURN_ACCEL = 18.0, TURN_DECEL = 22.0;

// Grounded acceleration / traction (snappy start & crisp stop with subtle weight)
const GROUND_ACCEL = 15.0, GROUND_DECEL = 17.5;
const SPRINT_RAMP_UP = 2.8, SPRINT_RAMP_DOWN = 6.5;

// Jumping & air feel (full heroic jump height + coyote time, jump buffering, apex hang)
const JUMP_HEIGHT = 4.0;
const GRAVITY = -28;               // world units / s² (base upward gravity)
const FALL_GRAVITY_MULT = 1.06;    // preserves full original airtime with crisp landing
const APEX_GRAVITY_MULT = 0.84;    // subtle heroic hang-time near peak
const APEX_VEL_THRESH = 3.2;       // avatar-local m/s window around apex
const TERMINAL_FALL_SPEED = 44.0;  // avatar-local m/s
const COYOTE_TIME = 0.14;          // s — jump grace window after walking off a ledge
const JUMP_BUFFER_TIME = 0.14;     // s — pre-landing jump input buffer
const AIR_ACCEL = 5.8;             // responsive mid-air steering
const AIR_DRAG = 0.9;              // gentle air drag on ground-jump momentum
const RUN_JUMP_BOOST = 1.25;       // m/s extra forward punch at run/sprint jump takeoff
const RUN_JUMP_BOOST_DECAY = 9.0;  // 1/s
const JUMP_START_MIN_TIME = 0.38;  // s — lets Jump_Start finish its upward launch cleanly
const LAND_ANIM_TIME = 0.28;       // s brief cushioned landing absorb (cancelable by move/jump)
const LAND_MIN_IMPACT = 5.5;       // avatar-local m/s fall speed to trigger Jump_Land

// Flight feel (fluid pelagic-pivoted aerial hover & soaring glide)
const FLY_SPEED = 4.2;
const FLY_FWD_FACTOR = 2.8, FLY_FWD_RUN_FACTOR = 4.8;
const FLY_VERT_BOOST = 1.45;       // faster climb/dive while Shift-boosting
const FLY_ACCEL = 3.8, FLY_DECEL = 4.2, FLY_CARVE_RATE = 6.5;
const FLY_TAKEOFF_POP = 4.4;       // avatar-local m/s upward lift impulse on ground takeoff
const FLY_HOVER_BOB_AMP = 0.055;   // subtle weightless breathing bob while hovering
const FLY_HOVER_BOB_FREQ = 1.75;   // rad/s
const FLIGHT_EXIT_DRAG = 0.55;     // momentum bleed when cutting flight mid-air
const DOUBLE_TAP = 0.3;            // s — second Space within this window stops flight
const E_HOLD = 0.26;               // s — hold E longer than this (grounded) to take off into flight

// Animation crossfade timings (silky, zero-snap transitions)
const FADE_NORMAL = 0.26, FADE_FAST = 0.16, FADE_SNAP = 0.11;
const MAX_DT = 1 / 30;             // clamp so a stalled tab can't fling the capsule

// Procedural body attitude (pitch around local +Z, roll around local +X; pivoted around pelvis)
const ATTITUDE_RATE = 7.8;         // 1/s fluid spring smoothing for body lean & banking
const COM_HEIGHT = 0.98;           // avatar-local pelvis/center-of-mass pivot height (m)

// Dynamic third-person follow camera
const CAM_FOLLOW_WALK = 1.9, CAM_FOLLOW_RUN = 3.5, CAM_FOLLOW_FLY = 4.4;
const CAM_MANUAL_COOLDOWN = 0.5;   // s after manual camera input before auto-follow resumes
const CAM_DEFAULT_PHI = 1.27;      // resting vertical angle used by recenter (R3)
const CAM_DEFAULT_DIST = 4.18;     // resting chase distance (avatar-local); Escape zooms back to it
const CAM_FOCUS_RATE = 11;         // 1/s — alt-click orbit pivot ease-in
const CAM_FOV_RATE = 6.0;          // 1/s — dynamic speed FOV easing
const CAM_LAG_RATE = 18.0;         // 1/s — subtle smooth chase target follow

const MOVE_KEYS = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'KeyE', 'KeyC', 'PageUp', 'PageDown', 'ShiftLeft', 'ShiftRight',
];

export class PlayerController {
  constructor({ avatar, terrain, camera, controls }) {
    this.avatar = avatar;
    this.terrain = terrain;
    this.camera = camera;
    this.controls = controls;

    this.scale = avatar.group.scale.x || 1;
    this.agentName = null;
    this.active = false;
    this.flying = false;
    this.yaw = avatar.group.rotation.y;
    this.grounded = true;
    this.crouching = false;
    this.sitting = false;
    this._prevCrouching = false;
    this._prevSitting = false;
    this._crouchEntryTimer = 0;
    this._sitEntryTimer = 0;

    // Velocity & momentum state (world units / s)
    this._velX = 0;          // smoothed grounded/air horizontal velocity
    this._velZ = 0;
    this._vy = 0;            // vertical velocity
    this._turnVel = 0;       // smoothed angular velocity (rad/s)
    this._sprintBlend = 0;   // 0..1 jog -> sprint momentum ramp
    this._airVelX = 0;       // horizontal velocity carried out of flight
    this._airVelZ = 0;
    this._flyVelX = 0;       // smoothed 3D flight velocity
    this._flyVelY = 0;
    this._flyVelZ = 0;

    // Jumping & landing feel timers
    this._coyoteTimer = 0;
    this._jumpBufferTimer = 0;
    this._spaceHeld = false;
    this._jumpCutApplied = false;
    this._airTime = 0;
    this._landTimer = 0;
    this._peakFallSpeed = 0;
    this._jumpForwardBoost = 0;

    // Procedural body attitude (radians) & flight hover bob
    this._pitch = 0;         // local Z rotation (- = lean forward/dive, + = lean back/climb)
    this._roll = 0;          // local X rotation (- = bank left, + = bank right)
    this._hoverPhase = 0;

    // Dynamic camera feel (FOV kick, landing cushion, smooth target tracking)
    this._baseFov = camera.fov || 50;
    this._fovOffset = 0;
    this._landDip = 0;
    this._landDipVel = 0;
    this._smoothTarget = new THREE.Vector3();
    this._smoothTargetReady = false;

    // Flight & E-hold key timing
    this._lastSpaceAt = null;
    this._ePressedAt = null;
    this._eConsumed = false;
    this._reframe = false;
    this.focusPoint = null;
    this._unfocusing = false;

    // Live-tunable world/character physics
    this._physicsDefaults = {
      gravity: GRAVITY, walkSpeed: WALK_SPEED, runSpeed: RUN_SPEED,
      jumpHeight: JUMP_HEIGHT, flySpeed: FLY_SPEED, runJumpBoost: RUN_JUMP_BOOST,
      maxClimbAngle: 55,
    };
    Object.assign(this, this._physicsDefaults);

    // Gamepad / mobile hold-to-fly bookkeeping
    this._padPrev = null;
    this._padAAt = null;
    this._padAConsumed = false;
    this._mobileInput = {
      active: false, forward: false, back: false, left: false, right: false,
      up: false, down: false, run: false, turn: 0, move: 1, orbitX: 0, orbitY: 0,
      aDown: false, toggleFly: false, toggleCrouch: false, recenter: false,
    };

    // Follow-camera state
    this._userOrbiting = false;
    this._camManualUntil = 0;
    this.controls.addEventListener('start', () => { this._userOrbiting = true; });
    this.controls.addEventListener('end', () => {
      this._userOrbiting = false;
      this._camManualUntil = performance.now() / 1000 + CAM_MANUAL_COOLDOWN;
    });

    this.keys = new Set();
    this.input = { forward: false, back: false, left: false, right: false, up: false, down: false, run: false };
    this.inputEnabled = true;

    // Immersive VR: the WebXR runtime owns the camera pose; this mode feeds
    // controller sticks into the same locomotion physics and suppresses the
    // third-person chase camera.
    this.xrActive = false;
    this._xrWasInputEnabled = true;
    this.xrInput = {
      move: 0, turn: 0, run: false, jump: false, crouch: false,
      toggleFly: false, up: false, down: false,
    };
    this._xrPadPrev = { toggleFly: false, crouch: false };
    this.posing = false;
    this._autopilot = null;

    this._clips = null;
    this._stateKey = null;
    this._animSpeed = 1;

    // Scratch objects reused each frame
    this._facing = new THREE.Vector3();
    this._target = new THREE.Vector3();
    this._prevTarget = new THREE.Vector3();
    this._camDelta = new THREE.Vector3();
    this._orbitOffset = new THREE.Vector3();
    this._spherical = new THREE.Spherical();
    this._comLocal = new THREE.Vector3();
    this._comRotated = new THREE.Vector3();
    this._attEuler = new THREE.Euler(0, 0, 0, 'YZX');
    this._sprintHoldTime = 0;

    this._onDown = (e) => this._key(e, true);
    this._onUp = (e) => this._key(e, false);
    this._onBlur = () => {
      this.keys.clear();
      this._spaceHeld = false;
      this._ePressedAt = null;
      this._eConsumed = false;
    };
  }

  async start() {
    if (this.active) return;
    const S = this.scale;

    // ---- physics world + colliders -------------------------------------
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: GRAVITY, z: 0 });
    this.world.timestep = MAX_DT;

    this.groundBody = null;
    this.rebuildTerrainCollider();

    this.radius = 0.35 * S;
    this.halfHeight = 0.5 * S;
    this.feetOffset = this.halfHeight + this.radius;

    const spawn = this._spawnPoint();
    this.body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(spawn.x, spawn.y, spawn.z),
    );
    this.collider = this.world.createCollider(
      RAPIER.ColliderDesc.capsule(this.halfHeight, this.radius), this.body,
    );

    this.controller = this.world.createCharacterController(0.02 * S);
    this.controller.enableAutostep(0.45 * S, 0.2 * S, true);
    this.controller.enableSnapToGround(0.55 * S);
    this.controller.setMaxSlopeClimbAngle((this.maxClimbAngle * Math.PI) / 180);
    this.controller.setMinSlopeSlideAngle((45 * Math.PI) / 180);
    this.controller.setApplyImpulsesToDynamicBodies(true);

    // ---- animation clips (all bundled in UAL1_Standard.glb) ------------
    await initGltfAnim(LOCO_GLB, this.avatar);
    this._clips = {};
    for (const [key, name] of Object.entries(LOCO_ANIMS)) {
      const clip = getGltfClip(LOCO_GLB, name);
      if (clip) this._clips[key] = clip;
    }
    if (!this._clips.stand) throw new Error('locomotion clip not found: Idle_Loop');

    // YZX Euler order applies yaw around world +Y, then pitch (+Z), then roll (+X)
    // cleanly along the avatar's facing (+X) without gimbal cross-coupling.
    this.avatar.group.rotation.order = 'YZX';

    this.active = true;
    this._stateKey = null;
    this._setState('stand');
    this._syncAvatar();

    // Third-person chase camera: keep OrbitControls live but lock panning.
    this.controls.enablePan = false;
    const STATE_ROTATE = 0;
    const origMouseDown = this.controls._onMouseDown;
    this.controls._onMouseDown = function (event) {
      if (event.button === 0 && event.shiftKey && !event.ctrlKey && !event.metaKey) {
        if (!this.enableRotate) return;
        this._handleMouseDownRotate(event);
        this.state = STATE_ROTATE;
        if (this.state !== -1) this.dispatchEvent({ type: 'start' });
        return;
      }
      origMouseDown.call(this, event);
    };
    this._placeCamera(true);

    window.addEventListener('keydown', this._onDown);
    window.addEventListener('keyup', this._onUp);
    window.addEventListener('blur', this._onBlur);
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    window.removeEventListener('keydown', this._onDown);
    window.removeEventListener('keyup', this._onUp);
    window.removeEventListener('blur', this._onBlur);
    this.avatar.stop();
  }

  rebuildTerrainCollider() {
    if (this.groundBody) this.world.removeRigidBody(this.groundBody);
    const geom = this.terrain.terrainMesh.geometry;
    const verts = geom.attributes.position.array;
    const indices = new Uint32Array(geom.index.array);
    this.groundBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    this.world.createCollider(RAPIER.ColliderDesc.trimesh(verts, indices), this.groundBody);
  }

  _spawnPoint() {
    const ray = new THREE.Raycaster(
      new THREE.Vector3(0, 1e5, 0), new THREE.Vector3(0, -1, 0),
    );
    const waterY = this.terrain.waterEnabled ? (this.terrain.waterLevel ?? -1e6) : -1e6;
    const minDryY = waterY + 0.85 * this.scale;
    const probe = (x, z) => {
      ray.ray.origin.set(x, 1e5, z);
      const hit = this.terrain.raycast(ray);
      return hit ? hit.point.y : null;
    };
    const centerY = probe(0, 0);
    if (centerY != null && centerY >= minDryY) {
      return { x: 0, y: centerY + this.feetOffset + 0.05 * this.scale, z: 0 };
    }
    // If origin is underwater, spiral outward to the nearest scenic dry shoreline/meadow
    for (let r = 6; r <= 96; r += 6) {
      for (let i = 0; i < 16; i += 1) {
        const a = (i / 16) * Math.PI * 2;
        const x = Math.cos(a) * r;
        const z = Math.sin(a) * r;
        const y = probe(x, z);
        if (y != null && y >= minDryY && y <= waterY + 12 * this.scale) {
          // Face back toward the coastal water for a scenic opening vista
          this.yaw = Math.atan2(z, -x);
          return { x, y: y + this.feetOffset + 0.05 * this.scale, z };
        }
      }
    }
    const groundY = centerY ?? 0;
    return { x: 0, y: groundY + this.feetOffset + 0.05 * this.scale, z: 0 };
  }

  setMaxClimbAngle(deg) {
    this.maxClimbAngle = deg;
    this.controller?.setMaxSlopeClimbAngle((deg * Math.PI) / 180);
  }

  resetPhysics() {
    const d = this._physicsDefaults;
    this.gravity = d.gravity;
    this.walkSpeed = d.walkSpeed;
    this.runSpeed = d.runSpeed;
    this.jumpHeight = d.jumpHeight;
    this.flySpeed = d.flySpeed;
    this.runJumpBoost = d.runJumpBoost;
    this.setMaxClimbAngle(d.maxClimbAngle);
  }

  setInputEnabled(on) {
    this.inputEnabled = on;
    if (!on) {
      this.keys.clear();
      this._spaceHeld = false;
    }
  }

  setXRActive(on) {
    on = Boolean(on);
    if (this.xrActive === on) return;
    this.xrActive = on;
    this.keys.clear();
    this._turnVel = 0;
    this._spaceHeld = false;
    this._ePressedAt = null;
    this._eConsumed = false;
    this._padPrev = null;
    this._xrPadPrev.toggleFly = false;
    this._xrPadPrev.crouch = false;
    if (on) {
      this._xrWasInputEnabled = this.inputEnabled;
      this.setInputEnabled(false);
      this.controls.enabled = false;
      this._smoothTargetReady = false;
    } else {
      this.setInputEnabled(this._xrWasInputEnabled !== false);
      this.controls.enabled = true;
      this._camManualUntil = 0;
      this._reframe = true;
    }
  }

  // Called by the WebXR layer once per frame with normalized controller input.
  setXRInput(patch = {}) {
    Object.assign(this.xrInput, patch);
  }

  stopNavigation() {
    this._autopilot = null;
  }

  getNavigationState() {
    if (!this._autopilot) return { active: false };
    const ap = this._autopilot;
    const pos = this.avatar?.group?.position;
    const dist = (ap.target && pos) ? Number(pos.distanceTo(ap.target).toFixed(2)) : 0;
    return {
      active: true,
      mode: ap.target ? ap.speed : 'turn',
      target: ap.target ? ap.target.toArray().map((n) => Number(n.toFixed(2))) : null,
      distanceRemaining: dist,
    };
  }

  navigateTo({ target = null, speed = 'walk', stopRadius = 1.25, faceYaw = null, timeout = 25 } = {}) {
    if (this.posing) this.exitPose();
    const tgt = Array.isArray(target) && target.length === 3
      ? new THREE.Vector3(target[0], target[1], target[2])
      : (target?.isVector3 ? target.clone() : null);
    const curY = this.avatar?.group?.position?.y ?? 0;
    if (speed === 'fly' || (tgt && tgt.y - curY > 3.5)) {
      if (!this.flying) this._enterFlight({ takeoffPop: true });
    } else if (this.flying && speed !== 'fly') {
      // Allow descending out of flight only if explicitly requested via non-fly near ground
      if (tgt && curY < 110 && Math.abs(tgt.y - curY) < 4) this._exitFlight();
    }
    this.crouching = false;
    this.sitting = false;
    this._crouchEntryTimer = 0;
    this._sitEntryTimer = 0;
    this._autopilot = {
      target: tgt,
      speed,
      stopRadius: Math.max(0.4, stopRadius),
      faceYaw: typeof faceYaw === 'number' ? faceYaw : null,
      timeoutAt: performance.now() / 1000 + Math.max(1, timeout),
    };
    return this.getNavigationState();
  }

  faceToward(worldPos, { instant = false } = {}) {
    const p = this.avatar?.group?.position;
    if (!p || !Array.isArray(worldPos) || worldPos.length !== 3) return this.yaw;
    const dx = worldPos[0] - p.x;
    const dz = worldPos[2] - p.z;
    if (Math.hypot(dx, dz) < 1e-4) return this.yaw;
    const desiredYaw = Math.atan2(-dz, dx);
    if (instant) {
      this._autopilot = null;
      this.yaw = desiredYaw;
      this._syncAvatar();
    } else {
      this.navigateTo({ target: null, faceYaw: desiredYaw, timeout: 4 });
    }
    return desiredYaw;
  }

  triggerJump() {
    if (this.posing) this.exitPose();
    this.crouching = false;
    this.sitting = false;
    if (this.flying) this._exitFlight();
    this._jumpBufferTimer = JUMP_BUFFER_TIME;
  }

  // ---- avatar edit "pose" mode ----------------------------------------
  enterPose() {
    if (this.posing) return;
    this.posing = true;
    this.keys.clear();
    this._spaceHeld = false;
    this._pitch = 0;
    this._roll = 0;
    this.avatar.group.rotation.set(0, this.yaw, 0, 'YZX');
    this.avatar.stop();
    this.avatar.setBlinking(false);
    this._faceCamera();
  }

  exitPose() {
    if (!this.posing) return;
    this.posing = false;
    this.avatar.setBlinking(true);
    this._stateKey = null;
    const g = this.avatar.group, s = this.scale;
    this._prevTarget.set(g.position.x, g.position.y + 1.5 * s, g.position.z);
    this._smoothTarget.copy(this._prevTarget);
    this._smoothTargetReady = true;
  }

  _faceCamera() {
    this.focusPoint = null; this._unfocusing = false;
    const g = this.avatar.group, s = this.scale;
    const target = this._target.set(g.position.x, g.position.y + 1.5 * s, g.position.z);
    const facing = this._facing.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    this.camera.position.copy(target).addScaledVector(facing, 4.0 * s);
    this.camera.position.y += 0.2 * s;
    this.controls.target.copy(target);
    this._prevTarget.copy(target);
    this.controls.update();
  }

  _updatePosing(dt) {
    this._updateDynamicFov(0, dt);
    const gp = this._readGamepad();
    if (gp.orbitX || gp.orbitY) {
      this._orbitCamera(gp.orbitX, gp.orbitY, dt);
      this._camManualUntil = performance.now() / 1000 + CAM_MANUAL_COOLDOWN;
    }
    if (gp.recenter) this._recenterCamera();
    this._placeCamera(false, dt);
  }

  _emptyInput() {
    return {
      active: false, forward: false, back: false, left: false, right: false,
      up: false, down: false, run: false, turn: 0, move: 1, orbitX: 0, orbitY: 0,
      aDown: false, toggleFly: false, toggleCrouch: false, recenter: false,
    };
  }

  setMobileMove(x = 0, y = 0) {
    const clamp = (v) => Math.max(-1, Math.min(1, Number.isFinite(v) ? v : 0));
    x = clamp(x); y = clamp(y);
    const active = Math.hypot(x, y) > 0.08;
    Object.assign(this._mobileInput, {
      active, forward: y < -0.18, back: y > 0.18,
      left: false, right: false, turn: active ? -x : 0,
      move: active ? Math.min(1, Math.max(Math.abs(y), Math.abs(x) * 0.35)) : 1,
    });
  }

  setMobileButton(name, down) {
    if (name === 'jump') this._mobileInput.aDown = !!down;
    else if (name === 'run') this._mobileInput.run = !!down;
    else if (name === 'up') this._mobileInput.up = !!down;
    else if (name === 'down') this._mobileInput.down = !!down;
  }

  tapMobileAction(name) {
    if (name === 'fly') this._mobileInput.toggleFly = true;
    else if (name === 'crouch') this._mobileInput.toggleCrouch = true;
    else if (name === 'recenter') this._mobileInput.recenter = true;
  }

  _readMobile() {
    const out = { ...this._mobileInput };
    if (!this.inputEnabled || this.posing) return this._emptyInput();
    this._mobileInput.toggleFly = false;
    this._mobileInput.toggleCrouch = false;
    this._mobileInput.recenter = false;
    return out;
  }

  _readGamepad() {
    const out = this._emptyInput();
    if (!this.inputEnabled || !navigator.getGamepads) { this._padPrev = null; return out; }

    let gp = null;
    for (const p of navigator.getGamepads()) { if (p && p.connected) { gp = p; break; } }
    if (!gp) { this._padPrev = null; return out; }

    const DZ = 0.22;
    const dz = (v) => (Math.abs(v) < DZ ? 0 : ((Math.abs(v) - DZ) / (1 - DZ)) * Math.sign(v));
    const ax = gp.axes, btn = (i) => !!gp.buttons[i]?.pressed;
    const lx = dz(ax[0] ?? 0), ly = dz(ax[1] ?? 0);
    const rx = dz(ax[2] ?? 0), ry = dz(ax[3] ?? 0);
    const dUp = btn(12), dDown = btn(13), dLeft = btn(14), dRight = btn(15);

    out.active = true;
    out.forward = ly < 0 || dUp;
    out.back = ly > 0 || dDown;
    out.left = dLeft;
    out.right = dRight;
    out.turn = -lx;
    out.move = (dUp || dDown) ? 1 : Math.min(1, Math.abs(ly));
    out.run = Math.abs(ly) > 0.9 || btn(5);
    out.orbitX = rx;
    out.orbitY = ry;
    out.up = btn(0);
    out.down = btn(1);
    out.aDown = btn(0);

    const prev = this._padPrev || {};
    out.toggleFly = btn(3) && !prev.y;
    out.toggleCrouch = btn(1) && !prev.b;
    out.recenter = btn(11) && !prev.r3;
    this._padPrev = { b: btn(1), y: btn(3), r3: btn(11) };
    return out;
  }

  // ---- Flight entry / exit helpers (preserving momentum seamlessly) ----
  _enterFlight({ takeoffPop = true } = {}) {
    const wasGrounded = this.grounded;
    this.flying = true;
    this.crouching = false;
    this.sitting = false;
    this._crouchEntryTimer = 0;
    this._sitEntryTimer = 0;
    this._jumpForwardBoost = 0;
    this._jumpBufferTimer = 0;
    this._landTimer = 0;
    this._lastSpaceAt = null;
    // Carry existing ground/air velocity smoothly into flight instead of zeroing!
    this._flyVelX = this._velX + this._airVelX;
    this._flyVelZ = this._velZ + this._airVelZ;
    this._flyVelY = takeoffPop && wasGrounded
      ? FLY_TAKEOFF_POP * this.scale
      : Math.max(-6 * this.scale, Math.min(8 * this.scale, this._vy * 0.45));
    this._vy = 0;
    this._airVelX = 0;
    this._airVelZ = 0;
  }

  _exitFlight() {
    this.flying = false;
    // Carry current 3D flight velocity into an exhilarating parabolic arc!
    this._airVelX = this._flyVelX;
    this._airVelZ = this._flyVelZ;
    this._velX = 0;
    this._velZ = 0;
    this._vy = Math.max(-14 * this.scale, Math.min(10 * this.scale, this._flyVelY * 0.75));
    this._flyVelX = 0;
    this._flyVelY = 0;
    this._flyVelZ = 0;
    this._airTime = JUMP_START_MIN_TIME; // transition directly into airborne Jump_Loop
    this._jumpCutApplied = true;
    this._lastSpaceAt = null;
  }

  _behindTheta() {
    return Math.atan2(-Math.cos(this.yaw), Math.sin(this.yaw));
  }

  _lerpAngle(a, b, t) {
    let d = (b - a) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return a + d * t;
  }

  _recenterCamera() {
    if (this.xrActive || this.focusPoint || this._unfocusing) return;
    const offset = this._orbitOffset.copy(this.camera.position).sub(this.controls.target);
    const s = this._spherical.setFromVector3(offset);
    s.theta = this._behindTheta();
    s.phi = CAM_DEFAULT_PHI;
    offset.setFromSpherical(s);
    this.camera.position.copy(this.controls.target).add(offset);
    this._camManualUntil = 0;
  }

  _orbitCamera(dx, dy, dt) {
    if (!dx && !dy) return;
    const RATE = 2.4;
    const offset = this._orbitOffset.copy(this.camera.position).sub(this.controls.target);
    const s = this._spherical.setFromVector3(offset);
    s.theta -= dx * RATE * dt;
    s.phi += dy * RATE * dt;
    const EPS = 0.0001;
    s.phi = Math.max(EPS, Math.min(Math.PI - EPS, s.phi));
    offset.setFromSpherical(s);
    this.camera.position.copy(this.controls.target).add(offset);
  }

  _key(e, down) {
    const tag = e.target?.tagName || '';
    const activeTag = document.activeElement?.tagName || '';
    const typing = /INPUT|SELECT|TEXTAREA/.test(tag)
      || /INPUT|SELECT|TEXTAREA/.test(activeTag)
      || Boolean(e.target?.isContentEditable || document.activeElement?.isContentEditable);
    if (!this.active || !this.inputEnabled || this.posing || typing) {
      if (typing && !down) this.keys.delete(e.code);
      return;
    }
    const c = e.code;
    if (down) {
      if (c === 'KeyF' || c === 'Home') {
        e.preventDefault();
        if (this.flying) this._exitFlight(); else this._enterFlight({ takeoffPop: true });
        return;
      }
      // X always toggles crouch. C toggles too (grounded), but also falls through
      // to the movement-key set so it still descends while flying.
      if (c === 'KeyX') {
        e.preventDefault();
        if (!this.flying && this.grounded) {
          this.crouching = !this.crouching;
          if (this.crouching) this.sitting = false;
        }
        return;
      }
      if (c === 'KeyC' && !e.repeat && !this.flying && this.grounded) {
        this.crouching = !this.crouching;
        if (this.crouching) this.sitting = false;
      }
      // Z toggles sitting on the ground (grounded only).
      if (c === 'KeyZ' && !e.repeat) {
        e.preventDefault();
        if (!this.flying && this.grounded) {
          this.sitting = !this.sitting;
          if (this.sitting) this.crouching = false;
        }
        return;
      }
      // PgUp/PgDn fly up/down; pressing either while grounded takes off into flight.
      if ((c === 'PageUp' || c === 'PageDown') && !this.flying) {
        this._enterFlight({ takeoffPop: c === 'PageUp' });
      }
      if (c === 'Space') {
        e.preventDefault();
        this._spaceHeld = true;
        if (!e.repeat) {
          const t = performance.now() / 1000;
          if (this.flying) {
            if (this._lastSpaceAt != null && t - this._lastSpaceAt < DOUBLE_TAP) {
              this._exitFlight();
            } else {
              this._lastSpaceAt = t;
            }
          } else {
            this._lastSpaceAt = t;
            if (!this.crouching) this._jumpBufferTimer = JUMP_BUFFER_TIME;
          }
        }
        return;
      }
      // E (grounded): tap = jump, hold = take off. While flying, E = ascend.
      if (c === 'KeyE' && !this.flying && (this.grounded || this._coyoteTimer > 0) && this._ePressedAt == null) {
        this._ePressedAt = performance.now() / 1000;
        this._eConsumed = false;
      }
    } else {
      if (c === 'Space') {
        this._spaceHeld = false;
      } else if (c === 'KeyE') {
        if (!this.flying && !this._eConsumed && this._ePressedAt != null && !this.crouching) {
          this._jumpBufferTimer = JUMP_BUFFER_TIME;
        }
        this._ePressedAt = null;
        this._eConsumed = false;
      }
    }
    if (MOVE_KEYS.includes(c)) {
      e.preventDefault();
      if (down) this.keys.add(c); else this.keys.delete(c);
    }
  }

  _has(...codes) { return codes.some((c) => this.keys.has(c)); }

  _locomotionKey() {
    const S = this.scale;
    const movingInput = this.input.forward || this.input.back;
    const backOnly = this.input.back && !this.input.forward;
    const turningInPlace = !movingInput && (this.input.left || this.input.right) && Math.abs(this._turnVel) > 0.35;

    if (this.flying) {
      return 'hover';
    }

    if (!this.grounded) {
      // Transition naturally from upward Jump_Start launch into suspended Jump_Loop at apex/descent
      if ((this._airTime >= JUMP_START_MIN_TIME || this._vy < 1.5 * S) && this._clips?.jumpLoop) {
        return 'jumpLoop';
      }
      return 'jump';
    }

    // Brief cushioned landing absorption (instantly yields to active movement)
    if (this._landTimer > 0 && !movingInput && this._clips?.jumpLand) {
      return 'jumpLand';
    }

    if (this.crouching) {
      if (movingInput || turningInPlace) return 'crouchWalk';
      if (this._crouchEntryTimer > 0 && this._clips?.crouchStart) return 'crouchStart';
      return 'crouchIdle';
    }

    if (this.sitting) {
      if (this._sitEntryTimer > 0 && this._clips?.sitStart) return 'sitStart';
      return this._clips?.sitIdle ? 'sitIdle' : 'crouchIdle';
    }

    // Input-driven state transitions prevent braking from stepping sprint -> run -> walk -> stand
    // (which resets leg phase mid-stride on every crossfade!).
    if (!movingInput) {
      if (turningInPlace) return 'walk';
      return 'stand';
    }
    if (backOnly) return 'walk';
    if (this.input.run) {
      if (this._sprintHoldTime >= 0.45 && this._clips?.sprint) return 'sprint';
      return 'run';
    }
    return 'walk';
  }

  _setState(key) {
    if (this._stateKey === key) return;
    const prev = this._stateKey;
    this._stateKey = key;
    const clip = this._clips[key] ?? this._clips.stand;
    const oneShot = key === 'jump' || key === 'jumpLand' || key === 'crouchStart' || key === 'sitStart';
    let fade = FADE_NORMAL;
    if (!prev) fade = 0;
    else if (key === 'jump') fade = FADE_SNAP;
    else if (key === 'jumpLand') fade = 0.12;
    else if (prev === 'jump' && key === 'jumpLoop') fade = 0.24;
    else if (prev === 'jumpLoop' || prev === 'jumpLand') fade = FADE_FAST;
    else if (prev === 'hover' || key === 'hover') fade = 0.30;
    else if ((prev === 'crouchStart' && key === 'crouchIdle') || (prev === 'sitStart' && key === 'sitIdle')) fade = 0.18;
    else if ((prev === 'run' && key === 'sprint') || (prev === 'sprint' && key === 'run')) fade = 0.28;
    this.avatar.crossFadeTo(clip, fade, !oneShot);
    if (!fade) this.avatar.update(0);
  }

  // Place the avatar mesh on the capsule with pelvis-centered procedural pitch/roll
  // (so leaning forward or banking pivots smoothly around center of mass, not the ankles!)
  // plus subtle dual-harmonic hover float when suspended in flight.
  _syncAvatar() {
    const t = this.body.translation();
    const S = this.scale;
    let bobY = 0;
    if (this.flying) {
      const flySpd = Math.hypot(this._flyVelX, this._flyVelY, this._flyVelZ) / S;
      const hoverWeight = Math.max(0, 1 - flySpd / (this.flySpeed * 1.1));
      const wave = Math.sin(this._hoverPhase) * 0.72 + Math.sin(this._hoverPhase * 0.48 + 1.1) * 0.28;
      bobY = wave * FLY_HOVER_BOB_AMP * S * hoverWeight;
    }

    // Pivot pitch & roll around center-of-mass (pelvis at COM_HEIGHT * S above feet)
    // so head & chest stay centered while legs trail gracefully behind during soaring flight!
    const comY = COM_HEIGHT * S;
    this._attEuler.set(this._roll, this.yaw, this._pitch, 'YZX');
    this._comLocal.set(0, comY, 0);
    this._comRotated.copy(this._comLocal).applyEuler(this._attEuler);
    const ox = this._comLocal.x - this._comRotated.x;
    const oy = this._comLocal.y - this._comRotated.y;
    const oz = this._comLocal.z - this._comRotated.z;

    this.avatar.group.position.set(t.x + ox, t.y - this.feetOffset + bobY + oy, t.z + oz);
    this.avatar.group.rotation.set(this._roll, this.yaw, this._pitch, 'YZX');
  }

  setFocusPoint(point) {
    this._unfocusing = false;
    (this.focusPoint ??= new THREE.Vector3()).copy(point);
  }

  clearFocus() {
    if (!this.focusPoint && !this._unfocusing) return false;
    this.focusPoint = null;
    this._unfocusing = true;
    return true;
  }

  recenterBehind() {
    if (this.xrActive || this.focusPoint || this._unfocusing) return;
    const offset = this._orbitOffset.copy(this.camera.position).sub(this.controls.target);
    const s = this._spherical.setFromVector3(offset);
    s.theta = this._behindTheta();
    s.phi = CAM_DEFAULT_PHI;
    s.radius = CAM_DEFAULT_DIST * this.scale;
    offset.setFromSpherical(s);
    this.camera.position.copy(this.controls.target).add(offset);
    this._camManualUntil = 0;
    this.controls.update();
  }

  _updateDynamicFov(targetOffset, dt) {
    if (!dt || !this.camera) return;
    // Detect external FOV edits (camera slider or WebMCP camera_look_at)
    const expectedFov = this._baseFov + this._fovOffset;
    if (Math.abs(this.camera.fov - expectedFov) > 0.05) {
      this._baseFov = this.camera.fov - this._fovOffset;
    }
    const desired = (this.focusPoint || this.posing) ? 0 : targetOffset;
    const k = 1 - Math.exp(-CAM_FOV_RATE * dt);
    this._fovOffset += (desired - this._fovOffset) * k;
    if (Math.abs(this._fovOffset) < 0.01 && desired === 0) this._fovOffset = 0;
    const nextFov = THREE.MathUtils.clamp(this._baseFov + this._fovOffset, 25, 95);
    if (Math.abs(nextFov - this.camera.fov) > 0.01) {
      this.camera.fov = nextFov;
      this.camera.updateProjectionMatrix();
    }
  }

  _easeOrbitPivot(goal, dt) {
    const prev = this._prevTarget.copy(this.controls.target);
    const k = dt ? 1 - Math.exp(-CAM_FOCUS_RATE * dt) : 1;
    this.controls.target.lerp(goal, k);
    if (this.controls.target.distanceToSquared(goal) < 1e-4) {
      this.controls.target.copy(goal);
    }
    this.camera.position.add(this._camDelta.subVectors(this.controls.target, prev));
    this.controls.update();
    return this.controls.target.distanceToSquared(goal) < 1e-4;
  }

  _placeCamera(initial, dt = 0) {
    if (this.focusPoint) {
      this._easeOrbitPivot(this.focusPoint, dt);
      return;
    }

    if (this._unfocusing) {
      const g = this.avatar.group;
      const s = this.scale;
      const goal = this._target.set(g.position.x, g.position.y + 1.5 * s, g.position.z);
      if (this._easeOrbitPivot(goal, dt)) {
        this._unfocusing = false;
        this._prevTarget.copy(goal);
        this._smoothTarget.copy(goal);
        this._smoothTargetReady = true;
      }
      return;
    }

    const g = this.avatar.group;
    const s = this.scale;
    const rawTarget = this._target.set(
      g.position.x,
      g.position.y + 1.5 * s + this._landDip,
      g.position.z,
    );

    if (initial || !this._smoothTargetReady) {
      this._smoothTarget.copy(rawTarget);
      this._smoothTargetReady = true;
      const facing = this._facing.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
      this.camera.position.copy(rawTarget).addScaledVector(facing, -4.0 * s);
      this.camera.position.y += 1.2 * s;
      this.controls.target.copy(rawTarget);
      this._prevTarget.copy(rawTarget);
    } else {
      // Spring-smooth target tracking eliminates micro-jitter on terrain steps & flight gusts
      const lagK = dt ? 1 - Math.exp(-CAM_LAG_RATE * dt) : 1;
      this._smoothTarget.lerp(rawTarget, lagK);

      const delta = this._camDelta.subVectors(this._smoothTarget, this._prevTarget);
      this.camera.position.add(delta);

      // Dark-Souls / action-RPG follow camera: eases behind when moving forward or flying
      const manual = this._userOrbiting || performance.now() / 1000 < this._camManualUntil;
      const isCruising = this.input.forward || (this.flying && Math.hypot(this._flyVelX, this._flyVelZ) > this.flySpeed * 0.6 * s);
      if (dt && isCruising && !manual) {
        const offset = this._orbitOffset.copy(this.camera.position).sub(this._smoothTarget);
        const sph = this._spherical.setFromVector3(offset);
        const rate = this.flying
          ? CAM_FOLLOW_FLY
          : this.input.run ? CAM_FOLLOW_RUN : CAM_FOLLOW_WALK;
        sph.theta = this._lerpAngle(sph.theta, this._behindTheta(), 1 - Math.exp(-rate * dt));
        offset.setFromSpherical(sph);
        this.camera.position.copy(this._smoothTarget).add(offset);
      }

      this.controls.target.copy(this._smoothTarget);
      this._prevTarget.copy(this._smoothTarget);
    }
    this.controls.update();
  }

  update(dt) {
    if (!this.active) return;
    dt = Math.min(dt, MAX_DT);
    if (this.posing) { this._updatePosing(dt); return; }
    const S = this.scale;

    // ---- kill plane: fell off the terrain into the void -> respawn at center ----
    if (this.body.translation().y < this.terrain.minHeight - 20 * S) this._respawn();

    const now = performance.now() / 1000;
    const gp = this._readGamepad();
    const mob = this._readMobile();
    const pad = {
      active: gp.active || mob.active,
      forward: gp.forward || mob.forward,
      back: gp.back || mob.back,
      left: gp.left || mob.left,
      right: gp.right || mob.right,
      up: gp.up || mob.up,
      down: gp.down || mob.down,
      run: gp.run || mob.run,
      turn: Math.max(-1, Math.min(1, gp.turn + mob.turn)),
      move: mob.active ? mob.move : gp.move,
      orbitX: gp.orbitX || mob.orbitX,
      orbitY: gp.orbitY || mob.orbitY,
      aDown: gp.aDown || mob.aDown,
      toggleFly: gp.toggleFly || mob.toggleFly,
      toggleCrouch: gp.toggleCrouch || mob.toggleCrouch,
      recenter: gp.recenter || mob.recenter,
    };
    if (this.xrActive) {
      const xr = this.xrInput;
      const prev = this._xrPadPrev;
      pad.active = true;
      pad.forward = xr.move > 0.18;
      pad.back = xr.move < -0.18;
      pad.left = false;
      pad.right = false;
      pad.turn = 0;                 // view turning is handled by the XR rig
      pad.move = Math.min(1, Math.abs(xr.move || 0));
      pad.run = Boolean(xr.run);
      pad.up = Boolean(xr.up);
      pad.down = Boolean(xr.down);
      pad.orbitX = 0;
      pad.orbitY = 0;
      pad.aDown = Boolean(xr.jump);
      pad.toggleFly = Boolean(xr.toggleFly) && !prev.toggleFly;
      pad.toggleCrouch = Boolean(xr.crouch) && !prev.crouch;
      pad.recenter = false;
      prev.toggleFly = Boolean(xr.toggleFly);
      prev.crouch = Boolean(xr.crouch);
    }
    const manualMove = this._has('KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyE', 'KeyC', 'PageUp', 'PageDown') || pad.active;
    if (manualMove && this._autopilot) {
      this._autopilot = null;
    }

    this.input.forward = this._has('KeyW', 'ArrowUp') || pad.forward;
    this.input.back = this._has('KeyS', 'ArrowDown') || pad.back;
    this.input.left = this._has('KeyA', 'ArrowLeft') || pad.left;
    this.input.right = this._has('KeyD', 'ArrowRight') || pad.right;
    this.input.up = this._has('KeyE', 'PageUp') || (this.flying && pad.up);
    this.input.down = this._has('KeyC', 'PageDown') || (this.flying && pad.down);
    this.input.run = this._has('ShiftLeft', 'ShiftRight') || pad.run;
    const inp = this.input;

    // ---- WebMCP autonomous navigation / smooth turning autopilot ----
    let autoTurn = 0;
    if (this._autopilot) {
      const ap = this._autopilot;
      if (now >= ap.timeoutAt) {
        this._autopilot = null;
      } else {
        const cur = this.avatar.group.position;
        if (ap.target) {
          const dx = ap.target.x - cur.x;
          const dz = ap.target.z - cur.z;
          const dy = ap.target.y - cur.y;
          const horizDist = Math.hypot(dx, dz);
          const vertDone = !this.flying || Math.abs(dy) <= Math.max(0.75, ap.stopRadius * 0.65);
          if (horizDist <= ap.stopRadius && vertDone) {
            ap.target = null; // transition to optional final facing or complete
          } else {
            if (horizDist > Math.max(0.35, ap.stopRadius * 0.5)) {
              const desiredYaw = Math.atan2(-dz, dx);
              let diff = (desiredYaw - this.yaw) % (Math.PI * 2);
              if (diff > Math.PI) diff -= Math.PI * 2;
              if (diff < -Math.PI) diff += Math.PI * 2;
              autoTurn = Math.max(-1, Math.min(1, diff * 2.4));
              if (Math.abs(diff) < 1.15) {
                inp.forward = true;
                if (ap.speed === 'run' || ap.speed === 'sprint' || (this.flying && horizDist > 12)) {
                  inp.run = true;
                  if (ap.speed === 'sprint' && this._sprintHoldTime < 0.6) this._sprintHoldTime = 0.6;
                }
              }
            }
            if (this.flying) {
              if (dy > 0.6) inp.up = true;
              else if (dy < -0.6) inp.down = true;
            }
          }
        }
        if (!ap.target) {
          if (typeof ap.faceYaw === 'number') {
            let diff = (ap.faceYaw - this.yaw) % (Math.PI * 2);
            if (diff > Math.PI) diff -= Math.PI * 2;
            if (diff < -Math.PI) diff += Math.PI * 2;
            if (Math.abs(diff) < 0.045) {
              this.yaw = ap.faceYaw;
              this._autopilot = null;
            } else {
              autoTurn = Math.max(-1, Math.min(1, diff * 2.6));
            }
          } else {
            this._autopilot = null;
          }
        }
      }
    }

    // ---- gamepad / mobile: toggle flight, crouch ----
    if (pad.toggleFly) {
      if (this.flying) this._exitFlight(); else this._enterFlight({ takeoffPop: true });
    }
    if (pad.toggleCrouch && !this.flying && this.grounded) {
      this.crouching = !this.crouching;
      if (this.crouching) this.sitting = false;
    }

    // Auto-stand from ground sit if player starts moving or jumps
    if (this.sitting && (inp.forward || inp.back || inp.left || inp.right || this._jumpBufferTimer > 0)) {
      this.sitting = false;
    }

    // Detect crouch/sit entry transitions so non-looping entry plays once before looping end hold
    if (this.crouching && !this._prevCrouching) {
      this.sitting = false;
      this._crouchEntryTimer = Math.max(0, (this._clips?.crouchStart?.duration ?? 0) - 0.14);
    } else if (!this.crouching) {
      this._crouchEntryTimer = 0;
    }
    this._prevCrouching = this.crouching;

    if (this.sitting && !this._prevSitting) {
      this.crouching = false;
      this._sitEntryTimer = Math.max(0, (this._clips?.sitStart?.duration ?? 0) - 0.14);
    } else if (!this.sitting) {
      this._sitEntryTimer = 0;
    }
    this._prevSitting = this.sitting;

    // ---- gamepad A / mobile jump: tap = jump, hold = take off into flight ----
    if (pad.aDown && !this.flying && (this.grounded || this._coyoteTimer > 0) && this._padAAt == null) {
      this._padAAt = now; this._padAConsumed = false;
    }
    if (this._padAAt != null && !this.flying && !this._padAConsumed && now - this._padAAt > E_HOLD) {
      this._enterFlight({ takeoffPop: true });
      this._padAConsumed = true;
    }
    if (!pad.aDown && this._padAAt != null) {
      if (!this.flying && !this._padAConsumed && !this.crouching) {
        this._jumpBufferTimer = JUMP_BUFFER_TIME;
      }
      this._padAAt = null; this._padAConsumed = false;
    }

    // ---- gamepad right stick: orbit camera ----
    if (pad.orbitX || pad.orbitY) {
      this._orbitCamera(pad.orbitX, pad.orbitY, dt);
      this._camManualUntil = now + CAM_MANUAL_COOLDOWN;
    }
    if (pad.recenter) this._recenterCamera();

    // ---- E held past threshold -> take off into flight ----
    if (this._ePressedAt != null && !this.flying && !this._eConsumed && now - this._ePressedAt > E_HOLD) {
      this._enterFlight({ takeoffPop: true });
      this._eConsumed = true;
    }

    // ---- smooth angular turning (speed-adaptive & weighty) ----
    let rawTurn = (inp.left ? 1 : 0) - (inp.right ? 1 : 0) + pad.turn + autoTurn;
    rawTurn = Math.max(-1, Math.min(1, rawTurn));
    const maxTurnRate = this.flying
      ? TURN_RATE_FLY
      : (inp.run && inp.forward ? TURN_RATE_SPRINT : TURN_RATE);
    const targetTurnVel = rawTurn * maxTurnRate;
    const turnK = 1 - Math.exp(-(Math.abs(rawTurn) > 0.01 ? TURN_ACCEL : TURN_DECEL) * dt);
    this._turnVel += (targetTurnVel - this._turnVel) * turnK;
    this.yaw += this._turnVel * dt;

    const moveMag = pad.active && !this._has('KeyW', 'KeyS', 'ArrowUp', 'ArrowDown') ? pad.move : 1;
    const facing = this._facing.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));

    // ---- sprint momentum ramp (Walk -> Jog -> full Sprint after sustained Shift+W) ----
    const wantingSprint = !this.flying && !this.crouching && inp.run && inp.forward && !inp.back;
    if (wantingSprint) {
      this._sprintHoldTime = Math.min(2.0, this._sprintHoldTime + dt);
    } else {
      this._sprintHoldTime = Math.max(0, this._sprintHoldTime - dt * 3.5);
    }
    const sprintRate = wantingSprint ? SPRINT_RAMP_UP : SPRINT_RAMP_DOWN;
    this._sprintBlend += ((wantingSprint ? 1 : 0) - this._sprintBlend) * (1 - Math.exp(-sprintRate * dt));

    // ---- timers ----
    if (this._jumpBufferTimer > 0) this._jumpBufferTimer = Math.max(0, this._jumpBufferTimer - dt);
    if (this._landTimer > 0) this._landTimer = Math.max(0, this._landTimer - dt);
    if (this._crouchEntryTimer > 0) this._crouchEntryTimer = Math.max(0, this._crouchEntryTimer - dt);
    if (this._sitEntryTimer > 0) this._sitEntryTimer = Math.max(0, this._sitEntryTimer - dt);

    // ---- horizontal + vertical locomotion ----
    let dx = 0, dy = 0, dz = 0;

    if (this.flying) {
      this._hoverPhase += FLY_HOVER_BOB_FREQ * dt;
      this._coyoteTimer = 0;
      this._airTime = 0;
      this._vy = 0;

      const flyHorizSpeed = this.flySpeed * (inp.run ? FLY_FWD_RUN_FACTOR : FLY_FWD_FACTOR) * S;
      let desiredX = 0, desiredZ = 0;
      if (inp.forward) { desiredX += facing.x * flyHorizSpeed * moveMag; desiredZ += facing.z * flyHorizSpeed * moveMag; }
      if (inp.back) { desiredX -= facing.x * flyHorizSpeed * BACK_FACTOR * moveMag; desiredZ -= facing.z * flyHorizSpeed * BACK_FACTOR * moveMag; }

      const hasFlightHoriz = inp.forward || inp.back;
      // Aerodynamic carving: while cruising forward and turning, curve existing speed
      // toward the new facing direction so banked turns carve sweeping arcs!
      if (inp.forward && !inp.back && Math.abs(this._turnVel) > 0.05) {
        const curSpd = Math.hypot(this._flyVelX, this._flyVelZ);
        const carveK = 1 - Math.exp(-FLY_CARVE_RATE * dt);
        this._flyVelX += (facing.x * curSpd - this._flyVelX) * carveK;
        this._flyVelZ += (facing.z * curSpd - this._flyVelZ) * carveK;
      }
      const flyK = 1 - Math.exp(-(hasFlightHoriz ? FLY_ACCEL : FLY_DECEL) * dt);
      this._flyVelX += (desiredX - this._flyVelX) * flyK;
      this._flyVelZ += (desiredZ - this._flyVelZ) * flyK;

      // Smooth high-altitude stratosphere boost: nimble near the island & orbital station,
      // exhilarating ~2.8x ascent/descent across the cloud-to-space transition (100m..265m)!
      const curY = this.body?.translation?.().y ?? 0;
      const stratUp = THREE.MathUtils.smoothstep(curY, 95, 165);
      const orbitEase = 1.0 - THREE.MathUtils.smoothstep(curY, 255, 310);
      const altClimbBoost = 1.0 + stratUp * (0.4 + 1.45 * orbitEase);
      const vertMult = (inp.run ? FLY_VERT_BOOST : 1.0) * altClimbBoost;
      const desiredY = ((inp.up ? 1 : 0) - (inp.down ? 1 : 0)) * this.flySpeed * vertMult * S;
      const flyYK = 1 - Math.exp(-((inp.up || inp.down) ? FLY_ACCEL : FLY_DECEL) * dt);
      this._flyVelY += (desiredY - this._flyVelY) * flyYK;

      dx = this._flyVelX * dt;
      dy = this._flyVelY * dt;
      dz = this._flyVelZ * dt;
      this._velX = 0;
      this._velZ = 0;
      this._airVelX = this._flyVelX;
      this._airVelZ = this._flyVelZ;
    } else {
      // Grounded or airborne (walking / running / sprinting / jumping / falling)
      this._flyVelX = 0; this._flyVelY = 0; this._flyVelZ = 0;

      const sprintTop = Math.max(this.runSpeed, SPRINT_SPEED * (this.runSpeed / RUN_SPEED));
      const runTargetSpeed = this.runSpeed + (sprintTop - this.runSpeed) * this._sprintBlend;
      const targetGroundSpeed = (this.crouching
        ? CROUCH_SPEED
        : inp.run ? runTargetSpeed : this.walkSpeed) * S;

      let desiredX = 0, desiredZ = 0;
      if (inp.forward) { desiredX += facing.x * targetGroundSpeed * moveMag; desiredZ += facing.z * targetGroundSpeed * moveMag; }
      if (inp.back) { desiredX -= facing.x * this.walkSpeed * S * BACK_FACTOR * moveMag; desiredZ -= facing.z * this.walkSpeed * S * BACK_FACTOR * moveMag; }
      const hasMoveInput = inp.forward || inp.back;

      if (this.grounded) {
        this._coyoteTimer = COYOTE_TIME;
        this._airVelX = 0;
        this._airVelZ = 0;
        const accel = hasMoveInput ? GROUND_ACCEL : GROUND_DECEL;
        const k = 1 - Math.exp(-accel * dt);
        this._velX += (desiredX - this._velX) * k;
        this._velZ += (desiredZ - this._velZ) * k;
        // Snap tiny residual velocity to exact zero so the capsule doesn't creep
        // microscopically down hillsides while standing still (prevents sub-pixel shimmer).
        if (!hasMoveInput && Math.hypot(this._velX, this._velZ) < 0.01 * S) {
          this._velX = 0;
          this._velZ = 0;
        }
      } else {
        this._coyoteTimer = Math.max(0, this._coyoteTimer - dt);
        if (hasMoveInput) {
          const airK = 1 - Math.exp(-AIR_ACCEL * dt);
          this._velX += (desiredX - this._velX) * airK;
          this._velZ += (desiredZ - this._velZ) * airK;
        } else {
          const drag = Math.exp(-AIR_DRAG * dt);
          this._velX *= drag;
          this._velZ *= drag;
        }
      }

      dx = this._velX * dt;
      dz = this._velZ * dt;

      // Momentum carried out of flight while falling
      if (!this.grounded && (Math.abs(this._airVelX) > 1e-3 || Math.abs(this._airVelZ) > 1e-3)) {
        dx += this._airVelX * dt;
        dz += this._airVelZ * dt;
        const drag = Math.exp(-FLIGHT_EXIT_DRAG * dt);
        this._airVelX *= drag;
        this._airVelZ *= drag;
      }

      // Forward punch on run/sprint jump takeoff
      if (this._jumpForwardBoost > 0) {
        dx += facing.x * this._jumpForwardBoost * dt;
        dz += facing.z * this._jumpForwardBoost * dt;
      }

      // ---- Jump execution (with Coyote Time + Jump Buffering!) ----
      if (this._jumpBufferTimer > 0 && (this.grounded || this._coyoteTimer > 0) && !this.crouching) {
        this._vy = Math.sqrt(2 * -this.gravity * this.jumpHeight * S);
        this._jumpBufferTimer = 0;
        this._coyoteTimer = 0;
        this._airTime = 0;
        this._landTimer = 0;
        this._jumpCutApplied = false;
        if (inp.run && inp.forward) {
          this._jumpForwardBoost = this.runJumpBoost * (1 + 0.35 * this._sprintBlend) * S;
        }
      }

      // Full heroic jump height on tap or hold (no early velocity chop!)
      // Apex hang-time + crisp fall gravity
      let gravMult = 1.0;
      if (!this.grounded) {
        if (Math.abs(this._vy) < APEX_VEL_THRESH * S) gravMult = APEX_GRAVITY_MULT;
        else if (this._vy < 0) gravMult = FALL_GRAVITY_MULT;
      }
      this._vy = Math.max(-TERMINAL_FALL_SPEED * S, this._vy + this.gravity * gravMult * dt);
      dy = this._vy * dt;
    }

    // ---- resolve movement against terrain collider ----
    const wasGrounded = this.grounded;
    const prevVy = this._vy;
    this.controller.computeColliderMovement(this.collider, { x: dx, y: dy, z: dz });
    const mv = this.controller.computedMovement();
    this.grounded = this.controller.computedGrounded();

    if (this.flying) {
      // Smoothly clamp vertical velocity if skimming terrain while flying
      if (this.grounded && this._flyVelY < 0) this._flyVelY = 0;
    } else {
      if (this.grounded) {
        if (!wasGrounded) {
          // Just touched down! Trigger cushioned landing animation & camera dip on impact
          const impact = Math.max(-prevVy, this._peakFallSpeed) / S;
          if (impact > LAND_MIN_IMPACT) {
            this._landTimer = LAND_ANIM_TIME;
            this._landDipVel = -Math.min(0.45, (impact - LAND_MIN_IMPACT) * 0.025) * S * 10;
          }
          this._peakFallSpeed = 0;
          this._airTime = 0;
          this._jumpCutApplied = false;
        }
        if (this._vy < 0) this._vy = 0;
        this._jumpForwardBoost = 0;
      } else {
        this._airTime += dt;
        if (-this._vy > this._peakFallSpeed) this._peakFallSpeed = -this._vy;
        this._jumpForwardBoost *= Math.exp(-RUN_JUMP_BOOST_DECAY * dt);
      }
    }

    // Spring-damped landing camera cushion
    const dipSpring = -85 * this._landDip - 15 * this._landDipVel;
    this._landDipVel += dipSpring * dt;
    this._landDip += this._landDipVel * dt;
    if (Math.abs(this._landDip) < 1e-4 && Math.abs(this._landDipVel) < 1e-4) {
      this._landDip = 0; this._landDipVel = 0;
    }

    const t = this.body.translation();
    // Prevent Rapier slope micro-creep while standing completely still on a hillside
    const isStationaryGrounded = !this.flying && wasGrounded && this.grounded
      && dx === 0 && dz === 0 && prevVy <= 0 && Math.abs(mv.y) < 0.005 * S;
    const stepX = isStationaryGrounded ? 0 : mv.x;
    const stepY = isStationaryGrounded ? 0 : mv.y;
    const stepZ = isStationaryGrounded ? 0 : mv.z;
    this.body.setNextKinematicTranslation({ x: t.x + stepX, y: t.y + stepY, z: t.z + stepZ });
    this.world.step();

    // ---- procedural AAA body attitude (banking into turns + pitch lean/dive) ----
    const turnNorm = this._turnVel / Math.max(0.01, TURN_RATE);
    let targetRoll = 0;
    let targetPitch = 0;
    let targetFovOffset = 0;

    if (this.flying) {
      const flyHoriz = Math.hypot(this._flyVelX, this._flyVelZ) / S;
      const flyMax = this.flySpeed * FLY_FWD_RUN_FACTOR;
      const spdFrac = Math.min(1, flyHoriz / Math.max(0.1, flyMax));
      const forwardSign = (this._flyVelX * facing.x + this._flyVelZ * facing.z) >= -0.2 ? 1 : -1;
      const hoverBreathRoll = Math.sin(this._hoverPhase * 0.65) * 0.025 * (1 - spdFrac);

      // Sweeping aerodynamic banking when carving turns in flight (up to ~32° around pelvis)
      targetRoll = -turnNorm * (0.14 + 0.42 * spdFrac) * forwardSign + hoverBreathRoll;
      // Sleek forward soaring lean around pelvis (cruise ~-28°, Shift boost ~-48°!)
      // blended smoothly with climb/dive pitch when ascending (E/PgUp) or diving (C/PgDn).
      const vertFrac = THREE.MathUtils.clamp(this._flyVelY / (this.flySpeed * 1.4 * S), -1, 1);
      const cruiseLean = (inp.run ? 0.82 : 0.50) * Math.pow(spdFrac, 0.72) * forwardSign;
      targetPitch = -cruiseLean + vertFrac * 0.30;
      targetFovOffset = spdFrac * (inp.run ? 8.5 : 4.0);
    } else if (this.grounded) {
      const horiz = Math.hypot(this._velX, this._velZ) / S;
      const spdFrac = Math.min(1, horiz / Math.max(0.1, SPRINT_SPEED));
      const forwardSign = (this._velX * facing.x + this._velZ * facing.z) >= -0.1 ? 1 : -1;
      // Subtle athletic lean into turns & forward sprint lean
      targetRoll = -turnNorm * 0.14 * spdFrac * forwardSign;
      targetPitch = (inp.forward && !inp.back)
        ? -(0.03 + 0.08 * this._sprintBlend) * spdFrac
        : (inp.back && !inp.forward) ? 0.05 * spdFrac : 0;
      targetFovOffset = this._sprintBlend * 3.5 * spdFrac;
    } else {
      // Airborne: subtle pitch based on vertical arc + light turn bank
      targetRoll = -turnNorm * 0.12;
      targetPitch = THREE.MathUtils.clamp(this._vy / (24 * S), -0.16, 0.14);
      targetFovOffset = this._sprintBlend * 2.5;
    }

    const attK = 1 - Math.exp(-ATTITUDE_RATE * dt);
    this._roll += (targetRoll - this._roll) * attK;
    this._pitch += (targetPitch - this._pitch) * attK;

    this._syncAvatar();

    // ---- animation state + fluid velocity-matched playback speed ----
    const key = this._locomotionKey();
    this._setState(key);

    let animSpeed = 1.0;
    if (key === 'walk') {
      const hSpd = Math.hypot(this._velX, this._velZ) / S;
      if (!inp.forward && !inp.back) {
        // Gentle foot-pivot cadence when turning in place
        animSpeed = 0.78;
      } else {
        animSpeed = THREE.MathUtils.clamp(hSpd / Math.max(0.4, this.walkSpeed), 0.72, 1.25);
      }
    } else if (key === 'run') {
      const hSpd = Math.hypot(this._velX, this._velZ) / S;
      animSpeed = THREE.MathUtils.clamp(hSpd / Math.max(1.0, this.runSpeed), 0.85, 1.22);
    } else if (key === 'sprint') {
      const hSpd = Math.hypot(this._velX, this._velZ) / S;
      animSpeed = THREE.MathUtils.clamp(hSpd / Math.max(1.0, SPRINT_SPEED), 0.92, 1.18);
    } else if (key === 'crouchWalk') {
      const hSpd = Math.hypot(this._velX, this._velZ) / S;
      animSpeed = THREE.MathUtils.clamp(hSpd / Math.max(0.4, CROUCH_SPEED), 0.72, 1.18);
    } else if (key === 'hover') {
      // Serene weightless hover cadence; slows to a poised aerodynamic glide at cruise/boost speed
      const flySpd = Math.hypot(this._flyVelX, this._flyVelZ) / S;
      const flyNorm = Math.min(1, flySpd / Math.max(0.1, this.flySpeed * 2.5));
      animSpeed = THREE.MathUtils.lerp(0.46, 0.26, flyNorm);
    } else if (key === 'jump') {
      animSpeed = 1.25;
    } else if (key === 'jumpLoop') {
      animSpeed = 0.65;
    } else if (key === 'jumpLand') {
      animSpeed = 1.35;
    }
    this._animSpeed = animSpeed;
    this.avatar.setSpeed(animSpeed);

    if (!this.xrActive) {
      this._updateDynamicFov(targetFovOffset, dt);
      this._placeCamera(this._reframe, dt);
      this._reframe = false;
    }
  }

  getNetworkState() {
    const t = this.body.translation();
    return {
      x: t.x,
      y: t.y - this.feetOffset,
      z: t.z,
      yaw: this.yaw,
      anim: this._locomotionKey(),
      speed: this._animSpeed,
      flying: this.flying,
      crouching: this.crouching,
    };
  }

  // Raycast against the live Rapier world (terrain, platform decks, blocks).
  // Returns the exact hit point + surface normal, excluding the player capsule.
  raycastSurface(ox, oy, oz, ex, ey, ez) {
    if (!this.world || !this.collider) return null;
    const dx = ex - ox;
    const dy = ey - oy;
    const dz = ez - oz;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return null;
    this._surfaceRay ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    const ray = this._surfaceRay;
    ray.origin.x = ox; ray.origin.y = oy; ray.origin.z = oz;
    ray.dir.x = dx / len; ray.dir.y = dy / len; ray.dir.z = dz / len;
    const hit = this.world.castRayAndGetNormal(
      ray, len, true, undefined, undefined, this.collider, this.body,
    );
    if (!hit) return null;
    const t = hit.timeOfImpact;
    return {
      x: ox + ray.dir.x * t,
      y: oy + ray.dir.y * t,
      z: oz + ray.dir.z * t,
      nx: hit.normal.x,
      ny: hit.normal.y,
      nz: hit.normal.z,
    };
  }

  // Instant relocation used by VR arc teleport. `groundY` is the surface the
  // player should stand on; the capsule is lifted by its feet offset.
  teleportTo(x, groundY, z) {
    if (!this.body) return false;
    const target = { x, y: groundY + this.feetOffset + 0.02, z };
    this.body.setTranslation(target, true);
    this.body.setNextKinematicTranslation(target);
    this._velX = 0; this._velZ = 0; this._vy = 0;
    this._turnVel = 0; this._sprintBlend = 0;
    this._flyVelX = 0; this._flyVelY = 0; this._flyVelZ = 0;
    this._airVelX = 0; this._airVelZ = 0;
    this._coyoteTimer = 0; this._jumpBufferTimer = 0; this._landTimer = 0;
    this._airTime = 0;
    this._pitch = 0; this._roll = 0;
    this.flying = false;
    this.crouching = false;
    this.grounded = true;
    this._jumpForwardBoost = 0;
    this._smoothTargetReady = false;
    this._reframe = true;
    this._syncAvatar();
    return true;
  }

  _respawn() {
    const spawn = this._spawnPoint();
    this.body.setTranslation(spawn, true);
    this.body.setNextKinematicTranslation(spawn);
    this._velX = 0; this._velZ = 0; this._vy = 0;
    this._turnVel = 0; this._sprintBlend = 0;
    this._flyVelX = 0; this._flyVelY = 0; this._flyVelZ = 0;
    this._airVelX = 0; this._airVelZ = 0;
    this._pitch = 0; this._roll = 0;
    this._coyoteTimer = 0; this._jumpBufferTimer = 0; this._landTimer = 0;
    this.flying = false;
    this.crouching = false;
    this._jumpForwardBoost = 0;
    this._smoothTargetReady = false;
    this._reframe = true;
  }
}
