import * as THREE from 'three/webgpu';

/**
 * WebXR parabolic arc teleporter.
 *
 * Aim with a controller and press the trigger: a glowing ballistic arc
 * projects from the controller's tip, a landing ring snaps to the terrain
 * (aligned to its slope), and releasing the trigger teleports the player
 * capsule there with a short comfort fade and a landing ripple.
 *
 * Validity rules: inside the terrain region, above water, slope walkable,
 * within range, and not directly underfoot. Invalid targets glow red and
 * releasing the trigger does nothing.
 */

const UP = new THREE.Vector3(0, 1, 0);
const GRAVITY = 9.81;
const LAUNCH_SPEED = 15.5;
const MAX_ARC_TIME = 2.6;
const STEP = 0.045;
const MAX_POINTS = 72;
const SPARK_COUNT = 14;
const MAX_RANGE = 24;
const MIN_RANGE = 0.7;
const MIN_SLOPE_NORMAL_Y = 0.62;

const COLOR_VALID = new THREE.Color(0x74e8ff);
const COLOR_INVALID = new THREE.Color(0xff6a5a);
const COLOR_HOT = new THREE.Color(0xf4fdff);

// Bilinear terrain height lookup straight from the height map. Much cheaper
// than raycasting the collision mesh on every arc sample.
function sampleGround(terrain, x, z) {
  const map = terrain?.heightMap;
  const samples = terrain?.samples;
  const size = terrain?.regionSize;
  if (!map || !samples || !size) return null;
  const half = size / 2;
  if (x < -half || x > half || z < -half || z > half) return null;
  const gx = ((x + half) / size) * (samples - 1);
  const gz = ((z + half) / size) * (samples - 1);
  const x0 = Math.min(samples - 2, Math.max(0, Math.floor(gx)));
  const z0 = Math.min(samples - 2, Math.max(0, Math.floor(gz)));
  const x1 = x0 + 1;
  const z1 = z0 + 1;
  const fx = gx - x0;
  const fz = gz - z0;
  const i00 = z0 * samples + x0;
  const i10 = z0 * samples + x1;
  const i01 = z1 * samples + x0;
  const i11 = z1 * samples + x1;
  const a = map[i00] * (1 - fx) + map[i10] * fx;
  const b = map[i01] * (1 - fx) + map[i11] * fx;
  return a * (1 - fz) + b * fz;
}

function sampleNormal(terrain, x, z, target) {
  const e = Math.max(0.6, (terrain?.regionSize || 64) / Math.max(1, terrain?.samples || 129));
  const hl = sampleGround(terrain, x - e, z);
  const hr = sampleGround(terrain, x + e, z);
  const hd = sampleGround(terrain, x, z - e);
  const hu = sampleGround(terrain, x, z + e);
  if (hl == null || hr == null || hd == null || hu == null) return target.copy(UP);
  return target.set(hl - hr, 2 * e, hd - hu).normalize();
}

export function createArcTeleporter({ scene, camera, terrain, player }) {
  const group = new THREE.Group();
  group.name = 'xr-teleport';
  group.visible = false;
  scene.add(group);

  // --- ballistic arc ------------------------------------------------------
  const arcPositions = new Float32Array(MAX_POINTS * 3);
  const arcColors = new Float32Array(MAX_POINTS * 3);
  const arcGeometry = new THREE.BufferGeometry();
  const arcPositionAttr = new THREE.BufferAttribute(arcPositions, 3);
  const arcColorAttr = new THREE.BufferAttribute(arcColors, 3);
  arcPositionAttr.setUsage(THREE.DynamicDrawUsage);
  arcColorAttr.setUsage(THREE.DynamicDrawUsage);
  arcGeometry.setAttribute('position', arcPositionAttr);
  arcGeometry.setAttribute('color', arcColorAttr);
  arcGeometry.setDrawRange(0, 0);

  const arcMaterial = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const arcLine = new THREE.Line(arcGeometry, arcMaterial);
  arcLine.frustumCulled = false;
  arcLine.renderOrder = 8;

  // A second, fainter arc gives the beam a hot inner core / soft halo feel.
  const haloMaterial = new THREE.LineBasicMaterial({
    color: 0x9fefff,
    transparent: true,
    opacity: 0.22,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const haloLine = new THREE.Line(arcGeometry, haloMaterial);
  haloLine.frustumCulled = false;
  haloLine.renderOrder = 7;
  group.add(arcLine, haloLine);

  // --- flowing energy sparks ---------------------------------------------
  const sparkPositions = new Float32Array(SPARK_COUNT * 3);
  const sparkGeometry = new THREE.BufferGeometry();
  const sparkAttr = new THREE.BufferAttribute(sparkPositions, 3);
  sparkAttr.setUsage(THREE.DynamicDrawUsage);
  sparkGeometry.setAttribute('position', sparkAttr);
  const sparkMaterial = new THREE.PointsMaterial({
    color: 0xe8fdff,
    size: 0.035,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.9,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const sparks = new THREE.Points(sparkGeometry, sparkMaterial);
  sparks.frustumCulled = false;
  sparks.renderOrder = 9;
  group.add(sparks);

  // --- landing marker -----------------------------------------------------
  const marker = new THREE.Group();
  marker.name = 'xr-teleport-marker';

  const ringMaterial = new THREE.MeshBasicMaterial({
    color: COLOR_VALID,
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.34, 0.42, 56), ringMaterial);
  ring.rotation.x = -Math.PI / 2;

  const discMaterial = new THREE.MeshBasicMaterial({
    color: COLOR_VALID,
    transparent: true,
    opacity: 0.12,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const disc = new THREE.Mesh(new THREE.CircleGeometry(0.33, 40), discMaterial);
  disc.rotation.x = -Math.PI / 2;

  const sweepMaterial = new THREE.MeshBasicMaterial({
    color: COLOR_VALID,
    transparent: true,
    opacity: 0.8,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const sweep = new THREE.Mesh(
    new THREE.RingGeometry(0.5, 0.545, 64, 1, 0, Math.PI * 1.45),
    sweepMaterial,
  );
  sweep.rotation.x = -Math.PI / 2;

  const beamMaterial = new THREE.MeshBasicMaterial({
    color: COLOR_VALID,
    transparent: true,
    opacity: 0.08,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.4, 0.05, 1.35, 24, 1, true),
    beamMaterial,
  );
  beam.position.y = 0.68;

  marker.add(disc, ring, sweep, beam);
  marker.visible = false;
  group.add(marker);

  // --- landing ripple + comfort fade -------------------------------------
  const rippleMaterial = new THREE.MeshBasicMaterial({
    color: COLOR_VALID,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const ripple = new THREE.Mesh(new THREE.RingGeometry(0.3, 0.38, 48), rippleMaterial);
  ripple.rotation.x = -Math.PI / 2;
  ripple.visible = false;
  ripple.renderOrder = 6;
  scene.add(ripple);

  const fadeMaterial = new THREE.MeshBasicMaterial({
    color: 0x000000,
    transparent: true,
    opacity: 0,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const fadeSphere = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), fadeMaterial);
  fadeSphere.renderOrder = 9999;
  fadeSphere.visible = false;
  camera.add(fadeSphere);

  // --- state --------------------------------------------------------------
  const state = {
    aiming: false,
    controller: null,
    valid: false,
    hasHit: false,
    hit: new THREE.Vector3(),
    hitNormal: new THREE.Vector3(0, 1, 0),
    fade: 0,
    rippleAge: -1,
  };

  const scratch = {
    origin: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    dir: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    normal: new THREE.Vector3(),
    color: new THREE.Color(),
  };

  const controllerPointerVisible = (controller, visible) => {
    for (const child of controller?.children || []) {
      if (child.name === 'xr-pointer' || child.name === 'xr-pointer-tip') child.visible = visible;
    }
  };

  function sampleArc(elapsed) {
    const controller = state.controller;
    if (!controller) return;
    controller.getWorldPosition(scratch.origin);
    controller.getWorldQuaternion(scratch.quaternion);
    scratch.dir.set(0, 0, -1).applyQuaternion(scratch.quaternion).normalize();
    scratch.origin.addScaledVector(scratch.dir, 0.09);
    scratch.velocity.copy(scratch.dir).multiplyScalar(LAUNCH_SPEED);

    let hitFound = false;
    let valid = false;
    let count = 0;
    const waterLevel = terrain?.waterEnabled ? terrain.waterLevel : -Infinity;

    const physics = typeof player.raycastSurface === 'function' && !!player.body;
    let prevX = scratch.origin.x;
    let prevY = scratch.origin.y;
    let prevZ = scratch.origin.z;

    for (let t = 0; t <= MAX_ARC_TIME + 1e-6; t += STEP) {
      const x = scratch.origin.x + scratch.velocity.x * t;
      const y = scratch.origin.y + scratch.velocity.y * t - 0.5 * GRAVITY * t * t;
      const z = scratch.origin.z + scratch.velocity.z * t;

      if (count < MAX_POINTS) {
        arcPositions[count * 3] = x;
        arcPositions[count * 3 + 1] = y;
        arcPositions[count * 3 + 2] = z;
        count += 1;
      }

      if (physics) {
        // Sweep the live Rapier world so decks, blocks, and cliffs are solid.
        const hit = player.raycastSurface(prevX, prevY, prevZ, x, y, z);
        if (hit) {
          let hx = hit.x;
          let hy = hit.y;
          let hz = hit.z;
          let nx = hit.nx;
          let ny = hit.ny;
          let nz = hit.nz;
          if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
          const nLen = Math.hypot(nx, ny, nz) || 1;
          nx /= nLen; ny /= nLen; nz /= nLen;

          if (terrain?.waterEnabled && hy < waterLevel - 0.02) {
            hy = terrain.getWaterSurfaceHeight?.(hx, hz) ?? waterLevel;
            nx = 0; ny = 1; nz = 0;
            valid = false;
          } else {
            valid = ny >= MIN_SLOPE_NORMAL_Y;
          }

          state.hit.set(hx, hy, hz);
          state.hitNormal.set(nx, ny, nz);
          // Snap the visible beam onto the impact point.
          if (count > 0) {
            arcPositions[(count - 1) * 3] = hx;
            arcPositions[(count - 1) * 3 + 1] = hy;
            arcPositions[(count - 1) * 3 + 2] = hz;
          }
          hitFound = true;
          break;
        }
      } else {
        const ground = sampleGround(terrain, x, z);
        if (ground == null) {
          // Left the terrain region: end the visible arc at the boundary.
          state.hit.set(x, y, z);
          state.hitNormal.copy(UP);
          hitFound = true;
          valid = false;
          break;
        }

        if (y <= ground + 0.04) {
          sampleNormal(terrain, x, z, scratch.normal);
          state.hit.set(x, ground, z);
          state.hitNormal.copy(scratch.normal);
          hitFound = true;
          valid = ground > waterLevel + 0.05 && scratch.normal.y >= MIN_SLOPE_NORMAL_Y;
          break;
        }

        if (terrain?.waterEnabled && y <= waterLevel) {
          const surface = terrain.getWaterSurfaceHeight?.(x, z) ?? waterLevel;
          state.hit.set(x, surface, z);
          state.hitNormal.copy(UP);
          hitFound = true;
          valid = false;
          break;
        }
      }

      prevX = x; prevY = y; prevZ = z;
    }

    if (hitFound) {
      const body = player.body?.translation();
      if (body) {
        const distance = Math.hypot(state.hit.x - body.x, state.hit.z - body.z);
        if (distance < MIN_RANGE || distance > MAX_RANGE) valid = false;
      }
    }

    state.valid = hitFound && valid;
    state.hasHit = hitFound;

    // Colour the arc after validity is known so the whole beam reads cyan/red.
    const base = state.valid ? COLOR_VALID : COLOR_INVALID;
    for (let i = 0; i < count; i += 1) {
      const tail = count > 1 ? i / (count - 1) : 0;
      scratch.color.copy(base).lerp(COLOR_HOT, tail * 0.78);
      arcColors[i * 3] = scratch.color.r;
      arcColors[i * 3 + 1] = scratch.color.g;
      arcColors[i * 3 + 2] = scratch.color.b;
    }

    arcGeometry.setDrawRange(0, count);
    arcPositionAttr.needsUpdate = true;
    arcColorAttr.needsUpdate = true;

    arcMaterial.opacity = 0.95;
    haloMaterial.color.copy(base);
    haloMaterial.opacity = state.valid ? 0.22 : 0.16;
    sparkMaterial.color.copy(base).lerp(COLOR_HOT, 0.6);
    ringMaterial.color.copy(base);
    discMaterial.color.copy(base);
    sweepMaterial.color.copy(base);
    beamMaterial.color.copy(base);

    // Flowing sparks ride the live arc.
    const span = Math.max(1, count - 1);
    for (let i = 0; i < SPARK_COUNT; i += 1) {
      const phase = (i / SPARK_COUNT + elapsed * 0.45) % 1;
      const index = Math.min(count - 1, Math.floor(phase * span));
      const wobble = Math.sin(elapsed * 7 + i * 1.7) * 0.012;
      sparkPositions[i * 3] = arcPositions[index * 3] + wobble;
      sparkPositions[i * 3 + 1] = arcPositions[index * 3 + 1] + wobble;
      sparkPositions[i * 3 + 2] = arcPositions[index * 3 + 2] + wobble;
    }
    sparkGeometry.setDrawRange(0, count > 1 ? SPARK_COUNT : 0);
    sparkAttr.needsUpdate = true;

    if (hitFound) {
      marker.visible = true;
      marker.position.copy(state.hit).addScaledVector(state.hitNormal, 0.035);
      marker.quaternion.setFromUnitVectors(UP, state.hitNormal);
      const pulse = 1 + Math.sin(elapsed * 6.2) * 0.045;
      marker.scale.setScalar(pulse);
      sweep.rotation.z = elapsed * 1.9;
      beamMaterial.opacity = 0.055 + (Math.sin(elapsed * 4.4) * 0.5 + 0.5) * 0.05;
      ringMaterial.opacity = 0.82 + (Math.sin(elapsed * 6.2) * 0.5 + 0.5) * 0.16;
    } else {
      marker.visible = false;
    }
  }

  return {
    get aiming() { return state.aiming; },
    get valid() { return state.valid; },

    begin(controller) {
      if (state.aiming && state.controller && state.controller !== controller) {
        controllerPointerVisible(state.controller, true);
      }
      state.aiming = true;
      state.controller = controller;
      state.valid = false;
      state.hasHit = false;
      group.visible = true;
      controllerPointerVisible(controller, false);
      sampleArc(performance.now() / 1000);
    },

    /** Commit the teleport if the current target is valid. Returns true on success. */
    end() {
      if (!state.aiming) return false;
      const didTeleport = state.valid && state.hasHit;
      if (didTeleport) {
        player.teleportTo(state.hit.x, state.hit.y, state.hit.z);
        state.fade = 1;
        fadeSphere.visible = true;
        state.rippleAge = 0;
        ripple.position.copy(state.hit).addScaledVector(state.hitNormal, 0.04);
        ripple.quaternion.setFromUnitVectors(UP, state.hitNormal);
        ripple.scale.setScalar(0.55);
        ripple.visible = true;
        rippleMaterial.opacity = 0.85;
      }
      controllerPointerVisible(state.controller, true);
      state.aiming = false;
      state.controller = null;
      state.hasHit = false;
      state.valid = false;
      marker.visible = false;
      group.visible = false;
      return didTeleport;
    },

    cancel() {
      if (state.controller) controllerPointerVisible(state.controller, true);
      state.aiming = false;
      state.controller = null;
      state.hasHit = false;
      state.valid = false;
      marker.visible = false;
      group.visible = false;
      ripple.visible = false;
      state.rippleAge = -1;
      state.fade = 0;
      fadeSphere.visible = false;
      fadeMaterial.opacity = 0;
    },

    update(dt, elapsed) {
      if (state.aiming) sampleArc(elapsed);

      if (state.fade > 0) {
        state.fade = Math.max(0, state.fade - dt * 4.5);
        fadeMaterial.opacity = state.fade * 0.92;
        fadeSphere.visible = state.fade > 0.004;
      }

      if (state.rippleAge >= 0) {
        state.rippleAge += dt;
        const t = state.rippleAge / 0.5;
        if (t >= 1) {
          state.rippleAge = -1;
          ripple.visible = false;
          rippleMaterial.opacity = 0;
        } else {
          ripple.scale.setScalar(0.55 + t * 2.4);
          rippleMaterial.opacity = 0.85 * (1 - t) * (1 - t);
        }
      }
    },
  };
}
