// BeachPalms — instanced coastal beach palm groves reusing 2 sculpted GLB assets
// (models/palm_tall.glb & models/palm_leaning.glb) in just 4 InstancedMesh draw calls.

import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const PALM_ASSETS = [
  new URL('./models/palm_tall.glb', import.meta.url).href,
  new URL('./models/palm_leaning.glb', import.meta.url).href,
];

const PALM_REL_URLS = [
  './models/palm_tall.glb',
  './models/palm_leaning.glb',
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleTerrainHeight(terrain, x, z) {
  const half = terrain.regionSize / 2;
  const maxIdx = terrain.samples - 1;
  const fx = THREE.MathUtils.clamp(((x + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const fz = THREE.MathUtils.clamp(((z + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const x0 = Math.floor(fx), z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1), z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0, tz = fz - z0;
  const hm = terrain.heightMap, s = terrain.samples;
  const a = hm[z0 * s + x0], b = hm[z0 * s + x1];
  const c = hm[z1 * s + x0], d = hm[z1 * s + x1];
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), tz);
}

function sampleTerrainNormalY(terrain, x, z) {
  const step = terrain.regionSize / (terrain.samples - 1);
  const dx = (sampleTerrainHeight(terrain, x + step, z) - sampleTerrainHeight(terrain, x - step, z)) / (step * 2);
  const dz = (sampleTerrainHeight(terrain, x, z + step) - sampleTerrainHeight(terrain, x, z - step)) / (step * 2);
  return 1 / Math.hypot(dx, 1, dz);
}

// Compute downhill/seaward direction in XZ so leaning coastal palms sweep naturally toward the turquoise water!
function seawardAngle(terrain, x, z) {
  const r = 3.5;
  const hxp = sampleTerrainHeight(terrain, x + r, z);
  const hxm = sampleTerrainHeight(terrain, x - r, z);
  const hzp = sampleTerrainHeight(terrain, x, z + r);
  const hzm = sampleTerrainHeight(terrain, x, z - r);
  const gx = hxm - hxp; // downhill +X
  const gz = hzm - hzp; // downhill +Z
  if (Math.hypot(gx, gz) < 0.05) return 0;
  // Palm leans along local +X in GLB -> rotate Y by atan2(-gz, gx)
  return Math.atan2(-gz, gx);
}

/**
 * Pure placement generator returning standard WorldModels specs for default starter
 * beach palm trees (no hardcoded scene group — each palm is a normal deletable/movable
 * GLB world object in WorldModels).
 */
export function computeDefaultBeachPalmSpecs({
  terrain,
  seed = 707,
  targetCount = 44,
  excludeCircles = [],
} = {}) {
  const rng = mulberry32(seed);
  const half = terrain.regionSize * 0.47;
  const waterY = terrain.waterLevel ?? 28;
  const sandMin = waterY + 0.30;
  const sandMax = (terrain.textureHeights?.sandMax ?? waterY + 1.4) + 2.3;
  const minDist = 4.6;

  const placed = [];
  const specs = [];
  for (let attempt = 0; attempt < 2600 && placed.length < targetCount; attempt += 1) {
    const x = (rng() * 2 - 1) * half;
    const z = (rng() * 2 - 1) * half;
    const y = sampleTerrainHeight(terrain, x, z);
    if (y < sandMin || y > sandMax) continue;
    if (sampleTerrainNormalY(terrain, x, z) < 0.76) continue;

    let blocked = false;
    for (const ex of excludeCircles) {
      if (Math.hypot(x - ex.x, z - ex.z) < (ex.radius ?? 8)) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    let tooClose = false;
    for (const p of placed) {
      if (Math.hypot(x - p.x, z - p.z) < minDist) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    const isCloseToWater = (y - waterY) < 1.35;
    const vIdx = isCloseToWater ? (rng() < 0.62 ? 1 : 0) : (rng() < 0.45 ? 1 : 0);
    const seaYaw = seawardAngle(terrain, x, z);
    const yaw = vIdx === 1
      ? seaYaw + (rng() - 0.5) * 1.15
      : rng() * Math.PI * 2;
    const scale = (vIdx === 0 ? 0.84 : 0.80) + rng() * 0.40;
    const tiltX = (rng() - 0.5) * 0.08;
    const tiltZ = (rng() - 0.5) * 0.08;
    // Consume one extra rng step to preserve exact deterministic sequence with createBeachPalms
    rng();

    placed.push({ x, z });
    specs.push({
      url: PALM_REL_URLS[vIdx],
      name: vIdx === 1 ? `Beach Palm Leaning ${specs.length + 1}` : `Beach Palm Tall ${specs.length + 1}`,
      position: [Number(x.toFixed(4)), Number(y.toFixed(4)), Number(z.toFixed(4))],
      rotation: [Number(tiltX.toFixed(4)), Number(yaw.toFixed(4)), Number(tiltZ.toFixed(4))],
      scale: [Number(scale.toFixed(4)), Number(scale.toFixed(4)), Number(scale.toFixed(4))],
      collidable: false,
    });
  }
  return specs;
}

/**
 * Load the 2 reusable coastal palm GLB assets and scatter natural beach groves
 * across sandy shorelines & cove rims using GPU-instanced meshes.
 */
export async function createBeachPalms({
  scene,
  terrain,
  seed = 707,
  targetCount = 42,
  excludeCircles = [], // [{ x, z, radius }] e.g. keep clear of Atomic-Age platform deck
  onMesh = null,
} = {}) {
  const loader = new GLTFLoader();
  const gltfs = await Promise.all(PALM_ASSETS.map((url) => loader.loadAsync(url)));

  // Extract the mesh parts (trunk + canopy) from each of the 2 reusable assets
  const variants = gltfs.map((gltf) => {
    const parts = [];
    gltf.scene.updateMatrixWorld(true);
    gltf.scene.traverse((obj) => {
      if (obj.isMesh && obj.geometry) {
        const geom = obj.geometry.clone();
        geom.applyMatrix4(obj.matrixWorld);
        const mat = Array.isArray(obj.material) ? obj.material[0].clone() : obj.material.clone();
        mat.side = THREE.DoubleSide;
        mat.envMapIntensity = 0.72;
        if (mat.roughness < 0.62) mat.roughness = 0.66;
        parts.push({ geometry: geom, material: mat });
      }
    });
    return parts;
  });

  const group = new THREE.Group();
  group.name = 'BeachPalmGroves';
  scene.add(group);

  let instancedMeshes = [];
  let placements = [];

  function rebuild(t = terrain, exclusions = excludeCircles) {
    for (const im of instancedMeshes) {
      group.remove(im);
      im.dispose();
    }
    instancedMeshes = [];
    placements = [];

    const rng = mulberry32(seed);
    const half = t.regionSize * 0.47;
    const waterY = t.waterLevel ?? 28;
    const sandMin = waterY + 0.30;
    const sandMax = (t.textureHeights?.sandMax ?? waterY + 1.4) + 2.3;
    const minDist = 4.6;

    const bucket = [[], []]; // variant 0 (tall), variant 1 (leaning)

    // Sample coastal beach candidates with natural cove clustering + Poisson spacing
    for (let attempt = 0; attempt < 2600 && placements.length < targetCount; attempt += 1) {
      const x = (rng() * 2 - 1) * half;
      const z = (rng() * 2 - 1) * half;
      const y = sampleTerrainHeight(t, x, z);
      if (y < sandMin || y > sandMax) continue;
      if (sampleTerrainNormalY(t, x, z) < 0.76) continue;

      // Stay clear of any architectural platform footprint
      let blocked = false;
      for (const ex of exclusions) {
        if (Math.hypot(x - ex.x, z - ex.z) < (ex.radius ?? 8)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      // Enforce natural trunk spacing (allow occasional cozy twin-palm clusters!)
      let tooClose = false;
      for (const p of placements) {
        const d = Math.hypot(x - p.x, z - p.z);
        if (d < minDist) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;

      // Pick variant 0 (tall graceful) or 1 (sweeping leaning beach palm)
      const isCloseToWater = (y - waterY) < 1.35;
      const vIdx = isCloseToWater ? (rng() < 0.62 ? 1 : 0) : (rng() < 0.45 ? 1 : 0);
      const seaYaw = seawardAngle(t, x, z);
      // Leaning palms naturally curve mostly toward the ocean breeze; tall palms vary freely
      const yaw = vIdx === 1
        ? seaYaw + (rng() - 0.5) * 1.15
        : rng() * Math.PI * 2;
      const scale = (vIdx === 0 ? 0.84 : 0.80) + rng() * 0.40;
      const tiltX = (rng() - 0.5) * 0.08;
      const tiltZ = (rng() - 0.5) * 0.08;

      const rec = { x, y, z, yaw, scale, tiltX, tiltZ, vIdx, phase: rng() * Math.PI * 2 };
      placements.push(rec);
      bucket[vIdx].push(rec);
    }

    const dummy = new THREE.Object3D();
    for (let vIdx = 0; vIdx < variants.length; vIdx += 1) {
      const list = bucket[vIdx];
      if (!list.length) continue;
      for (const part of variants[vIdx]) {
        const im = new THREE.InstancedMesh(part.geometry, part.material, list.length);
        im.castShadow = true;
        im.receiveShadow = true;
        im.frustumCulled = false;
        list.forEach((p, idx) => {
          dummy.position.set(p.x, p.y, p.z);
          dummy.rotation.set(p.tiltX, p.yaw, p.tiltZ);
          dummy.scale.setScalar(p.scale);
          dummy.updateMatrix();
          im.setMatrixAt(idx, dummy.matrix);
        });
        im.instanceMatrix.needsUpdate = true;
        if (onMesh) onMesh(im);
        group.add(im);
        instancedMeshes.push(im);
      }
    }
  }

  rebuild(terrain, excludeCircles);

  return {
    group,
    get count() { return placements.length; },
    rebuild,
    dispose() {
      for (const im of instancedMeshes) {
        group.remove(im);
        im.dispose();
      }
      for (const parts of variants) {
        for (const p of parts) {
          p.geometry.dispose();
          p.material.dispose();
        }
      }
      scene.remove(group);
    },
  };
}
