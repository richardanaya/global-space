// atomicPlatform.js — Atomic-Age Beach City Science Platform / Coastal Observation Pavilion
//
// Loads models/atomic_science_platform.glb (mid-century Googie cantilevered terrazzo deck,
// sweeping seafoam-enamel piers, curved porthole science pod, flying-saucer roof canopy with
// golden soffit halo, science telemetry console, and levitating holographic atomic core),
// places it dynamically on a scenic dry coastal overlook near spawn facing the turquoise bay,
// registers static Rapier trimesh collision for seamless walking/running/crouching/jumping,
// and animates the holographic atomic core & spire beacon.

import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';

const DEFAULT_MODEL_URL = new URL('./models/atomic_science_platform.glb', import.meta.url).href;

// Local glTF (Y-up) reference points matching build_atomic_platform.py:
//   Blender (x, y, z) -> glTF (x, z, -y)
//   +Z local = ocean-facing panoramic bow; -Z local = landward entry ramp
const LOCAL_DECK_CENTER = new THREE.Vector3(0.4, 0.0, 0.8);     // open plaza in front of console
const LOCAL_RAMP_TOP = new THREE.Vector3(2.15, 0.0, -3.88);
const LOCAL_RAMP_MID = new THREE.Vector3(2.57, -1.25, -7.38);
const LOCAL_RAMP_CONTACT = new THREE.Vector3(2.71, -2.29, -10.18); // t = 0.90 smooth ground entry
const LOCAL_RAMP_TOE = new THREE.Vector3(2.75, -2.55, -10.88);     // t = 1.00 buried apron toe
const LOCAL_CANOPY_LIGHT = new THREE.Vector3(-0.35, 3.45, -0.15);

// Mesh name prefixes that become solid Rapier trimesh colliders.
// Visual-only & animated meshes (Platform_Holo*, Platform_Beacon, Decor_*) are excluded.
const COLLIDABLE_PREFIXES = [
  'Platform_Deck',
  'Platform_Ramp',
  'Platform_LabPod',
  'Platform_Console',
  'Platform_Railings',
  'Platform_Bench',
  'Platform_Struts',
  'Platform_Canopy',
  'Platform_Piers',
];

const _raycaster = new THREE.Raycaster(
  new THREE.Vector3(0, 1e5, 0),
  new THREE.Vector3(0, -1, 0),
);

function sampleTerrainHeight(terrain, x, z) {
  if (!terrain) return 0;
  if (typeof terrain.getHeightAt === 'function') {
    const h = terrain.getHeightAt(x, z);
    if (Number.isFinite(h)) return h;
  }
  if (terrain.heightMap && terrain.samples && terrain.regionSize) {
    const { regionSize, samples, heightMap } = terrain;
    const half = regionSize * 0.5;
    const maxIdx = samples - 1;
    const fx = THREE.MathUtils.clamp(((x + half) / regionSize) * maxIdx, 0, maxIdx);
    const fz = THREE.MathUtils.clamp(((z + half) / regionSize) * maxIdx, 0, maxIdx);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(maxIdx, x0 + 1);
    const z1 = Math.min(maxIdx, z0 + 1);
    const tx = fx - x0;
    const tz = fz - z0;
    const a = heightMap[z0 * samples + x0];
    const b = heightMap[z0 * samples + x1];
    const c = heightMap[z1 * samples + x0];
    const d = heightMap[z1 * samples + x1];
    return THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(a, b, tx),
      THREE.MathUtils.lerp(c, d, tx),
      tz,
    );
  }
  if (typeof terrain.raycast === 'function') {
    _raycaster.ray.origin.set(x, 1e5, z);
    const hit = terrain.raycast(_raycaster);
    if (hit) return hit.point.y;
  }
  return 0;
}

function localXZToWorld(cx, cz, yaw, lx, lz) {
  const s = Math.sin(yaw);
  const c = Math.cos(yaw);
  // Three.js rotation around +Y: x' = x*cos + z*sin, z' = -x*sin + z*cos
  return {
    x: cx + lx * c + lz * s,
    z: cz - lx * s + lz * c,
  };
}

/**
 * Find the local ocean-facing yaw at (cx, cz): points local +Z out over lower
 * ground / turquoise water while keeping local -Z (the entry ramp) on dry land.
 */
function findOceanYaw(terrain, cx, cz, waterY) {
  let bestYaw = 0;
  let bestScore = -Infinity;
  const dirs = 24;

  for (let i = 0; i < dirs; i += 1) {
    const yaw = (i / dirs) * Math.PI * 2;
    const dx = Math.sin(yaw);
    const dz = Math.cos(yaw);

    const hFwd6 = sampleTerrainHeight(terrain, cx + dx * 6, cz + dz * 6);
    const hFwd12 = sampleTerrainHeight(terrain, cx + dx * 12, cz + dz * 12);
    const hFwd20 = sampleTerrainHeight(terrain, cx + dx * 20, cz + dz * 20);
    const rampPt = localXZToWorld(cx, cz, yaw, LOCAL_RAMP_CONTACT.x, LOCAL_RAMP_CONTACT.z);
    const hRamp = sampleTerrainHeight(terrain, rampPt.x, rampPt.z);

    let score = 0;
    // Strongly favor open ocean bay directly in front of the cantilevered bow
    if (hFwd12 <= waterY) score += 18;
    if (hFwd20 <= waterY) score += 14;
    if (hFwd6 <= waterY + 0.8) score += 6;
    // Favor downhill view toward ocean and solid higher dry ground behind ramp
    score += (hRamp - hFwd12) * 1.8;
    score += (hRamp - hFwd20) * 0.8;
    // Penalize submerged ramp landing
    if (hRamp < waterY + 0.45) score -= 50;

    if (score > bestScore) {
      bestScore = score;
      bestYaw = yaw;
    }
  }
  return bestYaw;
}

/**
 * Automatically selects a dramatic, scenic dry coastal overlook near spawn where:
 *  - The cantilevered deck overlooks the turquoise bay cleanly (`+Z` local faces water).
 *  - The gently-sloped entry ramp touches dry coastal hillside seamlessly (`-Z` local).
 *  - Neither the deck nor ramp clips under the hillside, and the Googie piers anchor deeply.
 */
function chooseCoastalOverlook(terrain, player) {
  const waterY = terrain?.waterEnabled ? (terrain.waterLevel ?? 28.0) : 28.0;
  const spawnX = player?.avatar?.group?.position?.x ?? -16.6;
  const spawnZ = player?.avatar?.group?.position?.z ?? 6.9;
  const spawnYaw = player?.yaw ?? 0;
  // PlayerController faces (+cos(yaw), 0, -sin(yaw))
  const spawnFwdX = Math.cos(spawnYaw);
  const spawnFwdZ = -Math.sin(spawnYaw);

  let best = null;

  for (let r = 11.5; r <= 24.5; r += 1.6) {
    const angleSteps = 28;
    for (let i = 0; i < angleSteps; i += 1) {
      const a = (i / angleSteps) * Math.PI * 2;
      const cx = spawnX + Math.cos(a) * r;
      const cz = spawnZ + Math.sin(a) * r;

      const hCenter = sampleTerrainHeight(terrain, cx, cz);
      // Ideal coastal bluff OR shallow turquoise bay cantilever (piers extend -8.5m deep!)
      if (hCenter < waterY - 2.8 || hCenter > waterY + 6.8) continue;

      const yaw = findOceanYaw(terrain, cx, cz, waterY);

      // Evaluate ramp contact, ramp midpoint, and deck perimeter clearances
      const pContact = localXZToWorld(cx, cz, yaw, LOCAL_RAMP_CONTACT.x, LOCAL_RAMP_CONTACT.z);
      const pToe = localXZToWorld(cx, cz, yaw, LOCAL_RAMP_TOE.x, LOCAL_RAMP_TOE.z);
      const pMid = localXZToWorld(cx, cz, yaw, LOCAL_RAMP_MID.x, LOCAL_RAMP_MID.z);
      const pTop = localXZToWorld(cx, cz, yaw, LOCAL_RAMP_TOP.x, LOCAL_RAMP_TOP.z);

      const hContact = sampleTerrainHeight(terrain, pContact.x, pContact.z);
      const hToe = sampleTerrainHeight(terrain, pToe.x, pToe.z);
      const hMid = sampleTerrainHeight(terrain, pMid.x, pMid.z);
      const hTop = sampleTerrainHeight(terrain, pTop.x, pTop.z);

      // Ramp entry MUST be on dry land!
      if (hContact < waterY + 0.55 || hToe < waterY + 0.45) continue;

      // Keep spawn comfortably outside the platform footprint
      const distToSpawn = Math.hypot(cx - spawnX, cz - spawnZ);
      const rampToSpawn = Math.hypot(pContact.x - spawnX, pContact.z - spawnZ);
      if (distToSpawn < 10.5 || rampToSpawn < 3.0) continue;

      // Sample deck footprint to ensure deck clears terrain everywhere
      let hDeckMax = hCenter;
      const deckOffsets = [
        [0, 0], [4.4, 0], [-4.4, 0], [0, 3.6], [0, -3.4],
        [3.4, 2.5], [-3.4, 2.5], [3.4, -2.5], [-3.4, -2.5],
      ];
      for (const [ox, oz] of deckOffsets) {
        const pt = localXZToWorld(cx, cz, yaw, ox, oz);
        const h = sampleTerrainHeight(terrain, pt.x, pt.z);
        if (h > hDeckMax) hDeckMax = h;
      }

      // Target deckY so ramp contact point (local Y = -2.29) sits flush on hContact!
      const idealDeckY = hContact - LOCAL_RAMP_CONTACT.y;
      const minDeckY = Math.max(hDeckMax + 0.55, waterY + 2.15, hMid + 1.32, hTop + 0.25);
      const deckY = Math.max(idealDeckY, minDeckY);

      // How close the ramp toe actually sits to the hillside (0 = perfectly flush!)
      const rampGap = (deckY + LOCAL_RAMP_CONTACT.y) - hContact;
      if (rampGap > 0.35 || rampGap < -0.25) continue;

      // Ensure ramp doesn't bury its bottom half under a cliff
      const toeEmbed = hToe - (deckY + LOCAL_RAMP_TOE.y);
      if (toeEmbed > 0.85 || toeEmbed < -0.18) continue;

      // Ensure deck sits majestically 1.2m..6.0m above center ground (piers go -8.5m deep!)
      const clearance = deckY - hCenter;
      if (clearance < 0.85 || clearance > 6.2) continue;

      // Verify a dry walking path from spawn to ramp start
      let pathDry = true;
      for (let s = 1; s <= 4; s += 1) {
        const t = s / 5;
        const px = THREE.MathUtils.lerp(spawnX, pContact.x, t);
        const pz = THREE.MathUtils.lerp(spawnZ, pContact.z, t);
        if (sampleTerrainHeight(terrain, px, pz) < waterY + 0.2) {
          pathDry = false;
          break;
        }
      }
      if (!pathDry) continue;

      // Ocean panorama check straight ahead of the cantilevered bow (+Z local)
      const fwdX = Math.sin(yaw);
      const fwdZ = Math.cos(yaw);
      const hOcean8 = sampleTerrainHeight(terrain, cx + fwdX * 8, cz + fwdZ * 8);
      const hOcean14 = sampleTerrainHeight(terrain, cx + fwdX * 14, cz + fwdZ * 14);
      const hOcean22 = sampleTerrainHeight(terrain, cx + fwdX * 22, cz + fwdZ * 22);

      let score = 0;
      // 1. Seamless flush ramp-to-terrain contact (top priority!)
      score += 36 - Math.abs(rampGap) * 80;
      // 2. Iconic cantilevered ocean view
      if (hOcean8 <= waterY + 0.3) score += 16;
      if (hOcean14 <= waterY) score += 22;
      if (hOcean22 <= waterY) score += 12;
      // 3. Ideal distance from spawn (~14–19m) & easy stroll to ramp entrance
      score += 18 - Math.abs(distToSpawn - 16.0) * 1.25;
      score += 12 - Math.abs(rampToSpawn - 10.5) * 0.7;
      // 4. Dramatic architectural cantilever height (~2.0m..4.4m above center slope/seabed)
      score += 14 - Math.abs(clearance - 3.2) * 2.2;
      // 5. Strongly prefer locations framed right in the player's opening ocean vista!
      const toPlatX = (cx - spawnX) / distToSpawn;
      const toPlatZ = (cz - spawnZ) / distToSpawn;
      const viewDot = toPlatX * spawnFwdX + toPlatZ * spawnFwdZ;
      score += viewDot * 28.0;

      if (!best || score > best.score) {
        best = { x: cx, y: deckY, z: cz, yaw, score, hCenter, hContact };
      }
    }
  }

  // Fallback if terrain is unusually flat/steep: place 15m ahead of spawn on dry land
  if (!best) {
    const cx = spawnX + spawnFwdX * 15.0;
    const cz = spawnZ + spawnFwdZ * 15.0;
    const yaw = findOceanYaw(terrain, cx, cz, waterY);
    const pContact = localXZToWorld(cx, cz, yaw, LOCAL_RAMP_CONTACT.x, LOCAL_RAMP_CONTACT.z);
    const hCenter = sampleTerrainHeight(terrain, cx, cz);
    const hContact = sampleTerrainHeight(terrain, pContact.x, pContact.z);
    const y = Math.max(hCenter + 1.8, hContact - LOCAL_RAMP_CONTACT.y, waterY + 2.2);
    best = { x: cx, y, z: cz, yaw, score: 0, hCenter, hContact };
  }

  return best;
}

function isCollidableMesh(mesh) {
  let node = mesh;
  while (node) {
    const name = node.name || '';
    if (name.startsWith('Decor_') || name.startsWith('Platform_Holo') || name.startsWith('Platform_Beacon')) {
      return false;
    }
    for (const prefix of COLLIDABLE_PREFIXES) {
      if (name === prefix || name.startsWith(`${prefix}_`) || name.startsWith(`${prefix}.`)) {
        return true;
      }
    }
    node = node.parent;
  }
  return false;
}

/**
 * Builds a single static Rapier trimesh collider in world space covering all
 * walkable & architectural structural meshes of the platform.
 */
function buildRapierTrimeshCollider(root, world) {
  if (!world) return { body: null, collider: null, triangleCount: 0 };

  root.updateMatrixWorld(true);
  const vertChunks = [];
  const indexChunks = [];
  let vertexOffset = 0;

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || !isCollidableMesh(obj)) return;
    const pos = obj.geometry.attributes?.position;
    if (!pos || pos.count < 3) return;

    const worldMat = obj.matrixWorld;
    const verts = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i += 1) {
      vA.fromBufferAttribute(pos, i).applyMatrix4(worldMat);
      verts[i * 3] = vA.x;
      verts[i * 3 + 1] = vA.y;
      verts[i * 3 + 2] = vA.z;
    }

    const srcIdx = obj.geometry.index;
    const rawTriCount = srcIdx ? Math.floor(srcIdx.count / 3) : Math.floor(pos.count / 3);
    const validIndices = [];

    for (let t = 0; t < rawTriCount; t += 1) {
      const i0 = srcIdx ? srcIdx.getX(t * 3) : t * 3;
      const i1 = srcIdx ? srcIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = srcIdx ? srcIdx.getX(t * 3 + 2) : t * 3 + 2;

      vA.set(verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]);
      vB.set(verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]);
      vC.set(verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]);

      ab.subVectors(vB, vA);
      ac.subVectors(vC, vA);
      cross.crossVectors(ab, ac);
      // Skip degenerate zero-area slivers so Rapier BVH stays rock-solid
      if (cross.lengthSq() < 1e-10) continue;

      validIndices.push(vertexOffset + i0, vertexOffset + i1, vertexOffset + i2);
    }

    if (validIndices.length > 0) {
      vertChunks.push(verts);
      indexChunks.push(new Uint32Array(validIndices));
      vertexOffset += pos.count;
    }
  });

  if (vertexOffset === 0 || indexChunks.length === 0) {
    return { body: null, collider: null, triangleCount: 0 };
  }

  const totalVerts = new Float32Array(vertexOffset * 3);
  let vCursor = 0;
  for (const chunk of vertChunks) {
    totalVerts.set(chunk, vCursor);
    vCursor += chunk.length;
  }

  const totalIdxLen = indexChunks.reduce((sum, c) => sum + c.length, 0);
  const totalIndices = new Uint32Array(totalIdxLen);
  let iCursor = 0;
  for (const chunk of indexChunks) {
    totalIndices.set(chunk, iCursor);
    iCursor += chunk.length;
  }

  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const collider = world.createCollider(
    RAPIER.ColliderDesc.trimesh(totalVerts, totalIndices),
    body,
  );
  return { body, collider, triangleCount: totalIndices.length / 3 };
}

function tuneLoadedMaterials(root, scene) {
  const envMap = scene?.environment ?? null;
  const envIntensity = scene?.environmentIntensity ?? 1.0;

  root.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.castShadow = false;
    obj.receiveShadow = false;

    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      if (envMap && mat.isMeshStandardMaterial) {
        mat.envMap = envMap;
        mat.envMapIntensity = envIntensity;
      }
      if (mat.name === 'Mat_CoastalGlass') {
        mat.transparent = true;
        mat.opacity = 0.30;
        mat.depthWrite = false;
        mat.side = THREE.DoubleSide;
      }
      mat.needsUpdate = true;
    }
  });
}

/**
 * Loads and places the Atomic-Age Beach City Science Platform in the scene,
 * builds static Rapier collision on all walkable & architectural surfaces,
 * and returns a live controller handle.
 *
 * @param {object} params
 * @param {THREE.Scene} params.scene
 * @param {object} params.terrain
 * @param {object} params.player
 * @param {{x:number, y?:number, z:number}|THREE.Vector3} [params.position]
 * @param {number} [params.yaw]
 * @param {string} [params.url]
 * @returns {Promise<{
 *   group: THREE.Group,
 *   update: (dt: number) => void,
 *   deckPos: THREE.Vector3,
 *   rampStartPos: THREE.Vector3,
 *   dispose: () => void,
 * }>}
 */
export async function createAtomicPlatform({
  scene,
  terrain,
  player,
  position = null,
  yaw = null,
  url = DEFAULT_MODEL_URL,
} = {}) {
  if (!scene) throw new Error('createAtomicPlatform: `scene` is required');

  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(url);
  const model = gltf.scene;
  model.name = 'AtomicSciencePlatformModel';

  const group = new THREE.Group();
  group.name = 'AtomicSciencePlatform';
  group.add(model);

  // Determine optimal scenic coastal overlook placement (or honor caller override)
  const waterY = terrain?.waterEnabled ? (terrain.waterLevel ?? 28.0) : 28.0;
  let placement;
  if (position && Number.isFinite(position.x) && Number.isFinite(position.z)) {
    const resolvedYaw = Number.isFinite(yaw)
      ? yaw
      : findOceanYaw(terrain, position.x, position.z, waterY);
    const pContact = localXZToWorld(
      position.x,
      position.z,
      resolvedYaw,
      LOCAL_RAMP_CONTACT.x,
      LOCAL_RAMP_CONTACT.z,
    );
    const hCenter = sampleTerrainHeight(terrain, position.x, position.z);
    const hContact = sampleTerrainHeight(terrain, pContact.x, pContact.z);
    const resolvedY = Number.isFinite(position.y)
      ? position.y
      : Math.max(hCenter + 1.8, hContact - LOCAL_RAMP_CONTACT.y);
    placement = { x: position.x, y: resolvedY, z: position.z, yaw: resolvedYaw };
  } else {
    placement = chooseCoastalOverlook(terrain, player);
    if (Number.isFinite(yaw)) placement.yaw = yaw;
  }

  group.position.set(placement.x, placement.y, placement.z);
  group.rotation.y = placement.yaw;

  tuneLoadedMaterials(model, scene);

  // Subtle warm architectural point light nestled beneath the Googie saucer canopy soffit
  const canopyLight = new THREE.PointLight(0xffb85c, 5.5, 18.0, 1.55);
  canopyLight.name = 'AtomicPlatformCanopyLight';
  canopyLight.position.copy(LOCAL_CANOPY_LIGHT);
  group.add(canopyLight);

  scene.add(group);
  group.updateMatrixWorld(true);

  // Register walkable deck, ramp, lab pod, railings, console, bench, struts, piers, canopy in Rapier
  const physics = buildRapierTrimeshCollider(model, player?.world ?? null);

  // Locate animated retro-futuristic centerpiece nodes
  const holoAtom = model.getObjectByName('Platform_HoloAtom') ?? null;
  const holoCore = model.getObjectByName('Platform_HoloCore') ?? null;
  const holoRings = [
    model.getObjectByName('Platform_HoloRing1'),
    model.getObjectByName('Platform_HoloRing2'),
    model.getObjectByName('Platform_HoloRing3'),
  ].filter(Boolean);
  const beacon = model.getObjectByName('Platform_Beacon') ?? null;
  const holoBaseY = holoAtom ? holoAtom.position.y : 1.78;

  // Compute convenient world-space waypoints for navigation, camera focus, or testing
  const deckPos = LOCAL_DECK_CENTER.clone().applyMatrix4(group.matrixWorld);
  const rampContactWorld = LOCAL_RAMP_CONTACT.clone().applyMatrix4(group.matrixWorld);
  const rampGroundY = sampleTerrainHeight(terrain, rampContactWorld.x, rampContactWorld.z);
  const rampStartPos = new THREE.Vector3(
    rampContactWorld.x,
    Math.max(rampGroundY, rampContactWorld.y),
    rampContactWorld.z,
  );

  let elapsed = 0;
  const baseLightIntensity = canopyLight.intensity;
  const ringSpeeds = [1.15, -1.42, 1.68];

  function update(dt = 0) {
    const safeDt = Math.min(Math.max(dt, 0), 0.1);
    elapsed += safeDt;

    if (holoAtom) {
      holoAtom.position.y = holoBaseY + Math.sin(elapsed * 1.9) * 0.055;
      holoAtom.rotation.y += safeDt * 0.36;
    }
    if (holoCore) {
      holoCore.rotation.y -= safeDt * 0.85;
      holoCore.rotation.x = Math.sin(elapsed * 1.1) * 0.25;
    }
    for (let i = 0; i < holoRings.length; i += 1) {
      // Each ring lies in its local XZ plane (glTF Y-up), so rotateY orbits electrons cleanly on track!
      holoRings[i].rotateY(safeDt * ringSpeeds[i % ringSpeeds.length]);
    }
    if (beacon) {
      beacon.rotation.y += safeDt * 0.9;
    }
    // Gentle warm retro-architectural breath on the canopy soffit glow
    canopyLight.intensity = baseLightIntensity * (0.94 + 0.06 * Math.sin(elapsed * 1.6));
  }

  function dispose() {
    if (physics.body && player?.world) {
      try {
        player.world.removeRigidBody(physics.body);
      } catch {
        // Ignore if physics world was already torn down
      }
      physics.body = null;
      physics.collider = null;
    }
    scene.remove(group);
    model.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.geometry?.dispose?.();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!m) continue;
        for (const val of Object.values(m)) {
          if (val?.isTexture) val.dispose();
        }
        m.dispose?.();
      }
    });
  }

  return {
    group,
    update,
    deckPos,
    rampStartPos,
    dispose,
  };
}
