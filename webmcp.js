/**
 * webmcp.js — W3C WebMCP (document.modelContext / navigator.modelContext)
 * entity-driven tool interface for global-space.
 *
 * Designed as a zero-UX foundation where world entities (terrain, ocean, sky,
 * camera, and future blocks/avatars/props) register their capabilities as
 * structured JSON-Schema WebMCP tools. Also exposes a deterministic in-page
 * mirror on `window.globalSpaceMCP` so agents work identically in browsers with
 * or without Chrome's experimental WebMCP flag enabled.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';
import {
  SLIDERS,
  SEX_PRESETS,
  ATTACHMENT_POINTS,
  BUILTIN_PRESETS,
  parseBVH,
  loadBVH,
  retargetToRuth,
  getCanonicalBone,
  listBones,
  syncBoneToAllParts,
} from 'global-space-avatar';
import { PRIMITIVE_SHAPES, createFloatingLabelSprite } from './primitives.js';

const WINDLIGHT_PRESETS = {
  tropical_noon: {
    elevation: 58, azimuth: 42, turbidity: 6.5, rayleigh: 0.48, mieCoefficient: 0.004, mieDirectionalG: 0.78,
    exposure: 0.74, cloudsEnabled: true, cloudCoverage: 0.52, cloudDarkness: 0.12, cloudAutoTint: true,
    windSpeed: 0.07, precipitation: 'none', auroraIntensity: 0,
  },
  golden_hour: {
    elevation: 9.5, azimuth: -112, turbidity: 9.2, rayleigh: 1.45, mieCoefficient: 0.011, mieDirectionalG: 0.86,
    exposure: 0.82, cloudsEnabled: true, cloudCoverage: 0.56, cloudDarkness: 0.18, cloudAutoTint: true,
    windSpeed: 0.06, precipitation: 'none', auroraIntensity: 0,
  },
  sunset_blush: {
    elevation: 2.2, azimuth: -124, turbidity: 11.5, rayleigh: 2.15, mieCoefficient: 0.016, mieDirectionalG: 0.89,
    exposure: 0.88, cloudsEnabled: true, cloudCoverage: 0.62, cloudDarkness: 0.24, cloudAutoTint: true,
    windSpeed: 0.05, precipitation: 'none', auroraIntensity: 0,
  },
  twilight_violet: {
    elevation: -4.8, azimuth: -132, turbidity: 8.0, rayleigh: 1.85, mieCoefficient: 0.012, mieDirectionalG: 0.82,
    exposure: 0.92, cloudsEnabled: true, cloudCoverage: 0.45, cloudDarkness: 0.32, cloudAutoTint: true,
    windSpeed: 0.05, precipitation: 'none', auroraIntensity: 0.25,
  },
  midnight_aurora: {
    elevation: -16, azimuth: -150, turbidity: 4.5, rayleigh: 0.85, mieCoefficient: 0.005, mieDirectionalG: 0.76,
    exposure: 0.96, cloudsEnabled: true, cloudCoverage: 0.26, cloudDarkness: 0.28, cloudAutoTint: true,
    windSpeed: 0.04, precipitation: 'none', auroraIntensity: 1.35, milkyWayIntensity: 1.45, meteorsEnabled: true,
  },
  stormy_rain: {
    elevation: 18, azimuth: -80, turbidity: 14.0, rayleigh: 0.65, mieCoefficient: 0.022, mieDirectionalG: 0.72,
    exposure: 0.68, cloudsEnabled: true, cloudCoverage: 0.96, cloudDarkness: 0.68, cloudAutoTint: true,
    windSpeed: 0.18, precipitation: 'rain', precipitationIntensity: 1.8, auroraIntensity: 0,
  },
  snowy_alpine: {
    elevation: 24, azimuth: 68, turbidity: 9.0, rayleigh: 0.55, mieCoefficient: 0.014, mieDirectionalG: 0.75,
    exposure: 0.78, cloudsEnabled: true, cloudCoverage: 0.82, cloudDarkness: 0.34, cloudAutoTint: true,
    windSpeed: 0.10, precipitation: 'snow', precipitationIntensity: 1.4, auroraIntensity: 0,
  },
  deep_space: {
    elevation: 24, azimuth: 52, exposure: 0.84, cloudsEnabled: false, precipitation: 'none',
    milkyWayIntensity: 1.55, starOpacity: 1.3, planetsVisible: true, meteorsEnabled: true, auroraIntensity: 0,
  },
};

const EMOTE_NAMES = ['wave', 'cheer', 'bow', 'shrug', 'think', 'sit', 'meditate', 'stargaze', 'reset'];

// Ruth2 local skeleton poses (bind pose: +X fwd, +Y left, +Z up; arms along +-Y).
const EMOTE_POSES = {
  wave: {
    mTorso: [0, -0.04, 0.05],
    mChest: [0, -0.04, 0.06],
    mHead: [0.05, -0.06, -0.06],
    mShoulderLeft: [-1.18, 0.08, 0.05],
    mElbowLeft: [0, 0, -0.22],
    mCollarRight: [0.18, 0, 0.08],
    mShoulderRight: [-0.72, 0.16, 0.24],
    mElbowRight: [-1.42, 0.08, 0.16],
    mWristRight: [-0.15, 0.12, 0],
  },
  cheer: {
    mTorso: [0, -0.08, 0],
    mChest: [0, -0.10, 0],
    mHead: [0, -0.22, 0],
    mCollarLeft: [-0.22, 0, -0.08],
    mCollarRight: [0.22, 0, 0.08],
    mShoulderLeft: [0.82, -0.18, -0.12],
    mShoulderRight: [-0.82, 0.18, 0.12],
    mElbowLeft: [0.35, 0, -0.18],
    mElbowRight: [-0.35, 0, 0.18],
  },
  bow: {
    mTorso: [0, 0.28, 0],
    mChest: [0, 0.34, 0],
    mNeck: [0, 0.16, 0],
    mHead: [0, 0.18, 0],
    mShoulderLeft: [-1.15, 0.22, 0.18],
    mShoulderRight: [1.15, 0.22, -0.18],
    mElbowLeft: [0, 0, -0.35],
    mElbowRight: [0, 0, 0.35],
  },
  shrug: {
    mHead: [0.18, -0.05, 0.08],
    mCollarLeft: [-0.28, 0, 0],
    mCollarRight: [0.28, 0, 0],
    mShoulderLeft: [-0.72, 0.24, 0.18],
    mShoulderRight: [0.72, 0.24, -0.18],
    mElbowLeft: [0, 0, -1.25],
    mElbowRight: [0, 0, 1.25],
    mWristLeft: [0.35, -0.25, 0],
    mWristRight: [-0.35, -0.25, 0],
  },
  think: {
    mHead: [0.12, 0.12, -0.12],
    mShoulderLeft: [-1.12, 0.24, 0.35],
    mElbowLeft: [0, 0, -1.35],
    mShoulderRight: [0.95, 0.42, -0.45],
    mElbowRight: [0, 0, 1.85],
    mWristRight: [0.2, 0.25, 0.1],
  },
  sit: {
    mTorso: [0, -0.05, 0],
    mChest: [0, 0.04, 0],
    mHipLeft: [0, -1.38, -0.08],
    mHipRight: [0, -1.38, 0.08],
    mKneeLeft: [0, 1.42, 0],
    mKneeRight: [0, 1.42, 0],
    mShoulderLeft: [-1.14, 0.18, 0.15],
    mShoulderRight: [1.14, 0.18, -0.15],
    mElbowLeft: [0, 0, -0.68],
    mElbowRight: [0, 0, 0.68],
  },
  meditate: {
    mTorso: [0, -0.04, 0],
    mChest: [0, -0.04, 0],
    mHead: [0, 0.08, 0],
    mHipLeft: [-0.55, -1.28, -0.48],
    mHipRight: [0.55, -1.28, 0.48],
    mKneeLeft: [0, 1.95, 0],
    mKneeRight: [0, 1.95, 0],
    mShoulderLeft: [-1.05, 0.14, 0.18],
    mShoulderRight: [1.05, 0.14, -0.18],
    mElbowLeft: [0, 0, -0.82],
    mElbowRight: [0, 0, 0.82],
  },
  stargaze: {
    mTorso: [0, -0.08, 0],
    mChest: [0, -0.14, 0],
    mNeck: [0, -0.22, 0],
    mHead: [0.06, -0.34, 0],
    mShoulderLeft: [-1.20, 0.06, 0.06],
    mShoulderRight: [1.20, 0.06, -0.06],
    mElbowLeft: [0, 0, -0.24],
    mElbowRight: [0, 0, 0.24],
  },
};

function compassBearing(dx, dz) {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return { degrees: Math.round(deg), cardinal: dirs[Math.round(deg / 45) % 8] };
}

const _gltfLoader = new GLTFLoader();

function loadImageFromUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

function buildStaticTrimesh(root, world) {
  if (!world) return { body: null, collider: null };
  root.updateWorldMatrix(true, true);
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
    if (!obj.isMesh || !obj.geometry) return;
    const pos = obj.geometry.attributes?.position;
    if (!pos || pos.count < 3) return;
    const mat = obj.matrixWorld;
    const verts = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i += 1) {
      vA.fromBufferAttribute(pos, i).applyMatrix4(mat);
      verts[i * 3] = vA.x;
      verts[i * 3 + 1] = vA.y;
      verts[i * 3 + 2] = vA.z;
    }
    const idxAttr = obj.geometry.index;
    const triIndices = [];
    const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(pos.count / 3);
    for (let t = 0; t < triCount; t += 1) {
      const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
      const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
      vA.set(verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]);
      vB.set(verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]);
      vC.set(verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]);
      ab.subVectors(vB, vA);
      ac.subVectors(vC, vA);
      cross.crossVectors(ab, ac);
      if (cross.lengthSq() > 1e-10) {
        triIndices.push(i0 + vertexOffset, i1 + vertexOffset, i2 + vertexOffset);
      }
    }
    if (triIndices.length) {
      vertChunks.push(verts);
      indexChunks.push(new Uint32Array(triIndices));
      vertexOffset += pos.count;
    }
  });

  if (!indexChunks.length) return { body: null, collider: null };
  const totalVerts = vertChunks.reduce((s, a) => s + a.length, 0);
  const totalIdx = indexChunks.reduce((s, a) => s + a.length, 0);
  const allVerts = new Float32Array(totalVerts);
  const allIdx = new Uint32Array(totalIdx);
  let vo = 0, io = 0;
  for (const a of vertChunks) { allVerts.set(a, vo); vo += a.length; }
  for (const a of indexChunks) { allIdx.set(a, io); io += a.length; }
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const collider = world.createCollider(RAPIER.ColliderDesc.trimesh(allVerts, allIdx), body);
  return { body, collider };
}

function getBrowserModelContext() {
  if (typeof document !== 'undefined' && document.modelContext && typeof document.modelContext.registerTool === 'function') {
    return { api: document.modelContext, source: 'document.modelContext' };
  }
  if (typeof navigator !== 'undefined' && navigator.modelContext && typeof navigator.modelContext.registerTool === 'function') {
    return { api: navigator.modelContext, source: 'navigator.modelContext' };
  }
  return { api: null, source: 'in-page-only' };
}

function mcpResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function sampleTerrainHeightAt(terrain, x, z) {
  const half = terrain.regionSize / 2;
  const maxIdx = terrain.samples - 1;
  const fx = THREE.MathUtils.clamp(((x + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const fz = THREE.MathUtils.clamp(((z + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1);
  const z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;
  const hm = terrain.heightMap;
  const s = terrain.samples;
  const a = hm[z0 * s + x0];
  const b = hm[z0 * s + x1];
  const c = hm[z1 * s + x0];
  const d = hm[z1 * s + x1];
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), tz);
}

export class GlobalSpaceWebMCP {
  constructor() {
    this.entities = new Map();
    this.tools = new Map();
    this.entityControllers = new Map();
    const { api, source } = getBrowserModelContext();
    this.browserModelContext = api;
    this.backendSource = source;
  }

  getBackend() {
    return this.backendSource;
  }

  async registerEntity(id, { type, description = '', getState = null, tools = [] }) {
    if (this.entities.has(id)) {
      this.unregisterEntity(id);
    }

    const controller = new AbortController();
    this.entityControllers.set(id, controller);
    this.entities.set(id, {
      id,
      type,
      description,
      getState,
      toolNames: tools.map((t) => t.name),
    });

    const registrations = [];
    for (const def of tools) {
      const toolRecord = {
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema ?? { type: 'object', properties: {} },
        execute: def.execute,
        entityId: id,
      };
      this.tools.set(def.name, toolRecord);

      if (this.browserModelContext) {
        registrations.push(
          Promise.resolve(
            this.browserModelContext.registerTool(
              {
                name: toolRecord.name,
                description: toolRecord.description,
                inputSchema: toolRecord.inputSchema,
                execute: toolRecord.execute,
              },
              { signal: controller.signal },
            ),
          ).catch((err) => {
            console.warn(`[WebMCP] Failed to register browser tool "${toolRecord.name}":`, err);
          }),
        );
      }
    }
    if (registrations.length) {
      await Promise.all(registrations);
    }

    return id;
  }

  unregisterEntity(id) {
    const controller = this.entityControllers.get(id);
    if (controller) {
      controller.abort();
      this.entityControllers.delete(id);
    }
    const entity = this.entities.get(id);
    if (entity) {
      for (const name of entity.toolNames) {
        this.tools.delete(name);
      }
      this.entities.delete(id);
    }
  }

  listEntities() {
    const out = [];
    for (const entity of this.entities.values()) {
      out.push({
        id: entity.id,
        type: entity.type,
        description: entity.description,
        tools: entity.toolNames,
        state: typeof entity.getState === 'function' ? entity.getState() : null,
      });
    }
    return out;
  }

  listTools() {
    return Array.from(this.tools.values()).map(({ name, description, inputSchema, entityId }) => ({
      name,
      description,
      inputSchema,
      entityId,
    }));
  }

  async callTool(name, args = {}) {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`WebMCP tool not found: ${name}`);
    }
    return await tool.execute(args ?? {});
  }

  dispose() {
    for (const id of Array.from(this.entities.keys())) {
      this.unregisterEntity(id);
    }
  }
}

export async function installGlobalSpaceWebMCP({
  scene,
  terrain,
  vegetation,
  rebuildVegetation,
  player,
  avatar,
  avatarState,
  blocks,
  primitives,
  multiplayer,
  bindPBREnvironment,
  camera,
  controls,
  skyState,
  skyEditor,
  celestialBodies,
  clouds,
  precipitation,
  renderer,
  dofPass,
  setDofEnabled,
  cameraState,
  worldIO,
  syncWorldWind,
  worldWind,
  atomicPlatform,
  beachPalms,
  getSpaceFactor,
}) {
  const skyCtrl = skyState ?? skyEditor ?? null;
  const mcp = new GlobalSpaceWebMCP();
  if (typeof window !== 'undefined') {
    window.globalSpaceMCP = mcp;
  }

  const getTerrainState = () => ({
    regionSize: terrain.regionSize,
    samples: terrain.samples,
    seed: terrain.seed,
    heightStats: terrain.getHeightmapStats(),
    waterLevel: terrain.waterLevel,
    textureHeights: { ...terrain.textureHeights },
    textureBlendWidth: terrain.textureBlendWidth,
    textureDensity: terrain.textureDensity,
    wetSandEnabled: terrain.wetSandEnabled,
    wetSandHeight: terrain.wetSandHeight,
    normalStrength: terrain.normalStrength,
    terrainAOIntensity: terrain.terrainAOIntensity,
    terrainMetalIntensity: terrain.terrainMetalIntensity,
    terrainRoughnessIntensity: terrain.terrainRoughnessIntensity,
  });

  const getOceanState = () => ({
    enabled: terrain.waterEnabled,
    waterLevel: terrain.waterLevel,
    waterDarkness: terrain.waterDarkness,
    waterIOR: terrain.waterMesh?.material?.uniforms?.uWaterIOR?.value ?? 1.333,
    refractionEnabled: terrain.refractionEnabled,
    pbrEnabled: (terrain.waterMesh?.material?.uniforms?.uPBREnabled?.value ?? 1) > 0.5,
    windSpeed: terrain.windSpeed,
    windDirection: [...terrain.windDirection],
    hasOceanSkirt: Boolean(terrain.oceanSkirtMesh),
  });

  const getSkyState = () => ({
    elevation: skyCtrl?.elevation ?? null,
    azimuth: skyCtrl?.azimuth ?? null,
    turbidity: skyCtrl?.u?.turbidity?.value ?? null,
    rayleigh: skyCtrl?.u?.rayleigh?.value ?? null,
    mieCoefficient: skyCtrl?.u?.mieCoefficient?.value ?? null,
    mieDirectionalG: skyCtrl?.u?.mieDirectionalG?.value ?? null,
    envIntensityMin: skyCtrl?.envIntensityMin ?? null,
    envIntensityMax: skyCtrl?.envIntensityMax ?? null,
    exposure: renderer?.toneMappingExposure ?? null,
    wind: worldWind ? { directionDeg: worldWind.directionDeg, speed: worldWind.speed } : null,
    clouds: clouds ? clouds.getAtmosphereSettings() : null,
    precipitation: precipitation ? { ...precipitation.params } : null,
  });

  const getCameraState = () => (cameraState?.getState ? cameraState.getState() : {
    position: camera.position.toArray(),
    target: controls.target.toArray(),
    fov: camera.fov,
    dofEnabled: Boolean(dofPass?.enabled),
  });

  // ---- Shared Second Life runtime helpers (Landmarks, Radar, Social Chat, Emotes) ----
  const importedModels = []; // { id, name, url, object, body, collider }
  const customLandmarks = new Map(); // slug -> { name, description, position, yaw, flying }
  const chatHistory = []; // last 80 local + P2P chat messages
  const speechBubbles = new Map(); // key ('local' | playerId) -> { sprite, anchor, expiresAt, duration }
  let activeEmote = null; // { name, startedAt, expiresAt }
  let speakUntil = 0;

  const findHighestSummit = () => {
    const hm = terrain?.heightMap;
    const s = terrain?.samples ?? 0;
    const size = terrain?.regionSize ?? 256;
    if (!hm || !s) return [0, 42, 0];
    let bestH = -Infinity, bx = 0, bz = 0;
    const half = size * 0.5;
    for (let z = 0; z < s; z += 2) {
      for (let x = 0; x < s; x += 2) {
        const h = hm[z * s + x];
        if (h > bestH) {
          bestH = h;
          bx = (x / (s - 1)) * size - half;
          bz = (z / (s - 1)) * size - half;
        }
      }
    }
    return [Number(bx.toFixed(2)), Number((bestH + 0.15).toFixed(2)), Number(bz.toFixed(2))];
  };

  const getBuiltinLandmarks = () => {
    const out = [];
    if (atomicPlatform?.deckPos) {
      const p = atomicPlatform.deckPos;
      out.push({
        name: 'science_platform',
        builtin: true,
        description: 'Atomic-Age Googie coastal observation pavilion deck overlooking the turquoise bay.',
        position: [Number(p.x.toFixed(2)), Number((p.y + 0.15).toFixed(2)), Number(p.z.toFixed(2))],
        yaw: atomicPlatform.oceanYaw ?? 0,
        flying: false,
      });
    }
    const beachX = -16.6, beachZ = 6.9;
    const beachY = terrain ? sampleTerrainHeightAt(terrain, beachX, beachZ) : 31;
    out.push({
      name: 'island_beach',
      builtin: true,
      description: 'Sunlit coastal meadow & beach overlook near spawn.',
      position: [beachX, Number((beachY + 0.1).toFixed(2)), beachZ],
      yaw: 0.39,
      flying: false,
    });
    out.push({
      name: 'mountain_summit',
      builtin: true,
      description: 'Highest alpine peak on the island with 360-degree panoramic views.',
      position: findHighestSummit(),
      yaw: 0,
      flying: false,
    });
    out.push({
      name: 'sky_clouds',
      builtin: true,
      description: 'Mid-altitude volumetric cloud deck (96m) for aerial gliding.',
      position: [0, 96, 0],
      yaw: 0,
      flying: true,
    });
    out.push({
      name: 'outer_space_orbit',
      builtin: true,
      description: 'Pure 360-degree outer space (285m) surrounded by stars, Milky Way, Moon, and ringed Saturn — ideal for building orbital stations.',
      position: [0, 285, 0],
      yaw: 0,
      flying: true,
    });
    return out;
  };

  const listAllLandmarks = () => [
    ...getBuiltinLandmarks(),
    ...[...customLandmarks.values()].map((lm) => ({ ...lm, builtin: false })),
  ];

  const findLandmark = (name) => {
    if (!name) return null;
    const key = String(name).trim().toLowerCase();
    return listAllLandmarks().find((l) => l.name.toLowerCase() === key) ?? null;
  };

  const classifyBiome = (x, y, z) => {
    const sf = typeof getSpaceFactor === 'function' ? getSpaceFactor() : 0;
    if (sf >= 0.95 || y >= 254) return 'orbital_space';
    if (y >= 130) return 'stratosphere';
    if (y >= 72) return 'cloud_deck';
    if (!terrain) return 'land';
    const groundY = sampleTerrainHeightAt(terrain, x, z);
    if (y < terrain.waterLevel - 0.15) return 'underwater';
    if (groundY <= terrain.waterLevel + 0.25) return 'ocean';
    const th = terrain.textureHeights ?? {};
    if (groundY <= (th.sandMax ?? 29.4)) return 'beach';
    if (groundY <= (th.grassEnd ?? 35.5)) return 'meadow';
    if (groundY <= (th.snowStart ?? 38.5)) return 'cliff_rock';
    return 'alpine_snow';
  };

  const teleportPlayerTo = ({ position, yaw, flying, snapToGround = false }) => {
    if (!player) return;
    player.stopNavigation?.();
    if (activeEmote) {
      activeEmote = null;
      player.exitPose?.();
      avatar?.setPaused?.(false);
    }
    let [x, y, z] = position;
    if (snapToGround && terrain && (y === undefined || y === null || !flying)) {
      y = sampleTerrainHeightAt(terrain, x, z) + 0.12;
    }
    if (typeof flying === 'boolean') {
      player.flying = flying;
      if (flying) { player.crouching = false; player._vy = 0; }
    } else if (y > 90) {
      player.flying = true;
    }
    if (typeof yaw === 'number') player.yaw = yaw;
    const cy = y + (player.feetOffset ?? 0.85);
    if (player.body) player.body.setTranslation({ x, y: cy, z }, true);
    player._velX = 0; player._velZ = 0; player._vy = 0;
    player._flyVelX = 0; player._flyVelY = 0; player._flyVelZ = 0;
    player._syncAvatar?.();
    player._placeCamera?.(true);
  };

  const resolveTargetPositionAndRadius = (targetId) => {
    if (!targetId) return null;
    const lm = findLandmark(targetId);
    if (lm) return { center: lm.position, radius: 4.5, label: lm.name, kind: 'landmark' };
    if (primitives && (targetId.startsWith('prim-') || targetId.startsWith('group-'))) {
      const b = primitives.getWorldBounds?.(targetId);
      if (b) return { center: b.center, radius: b.radius, label: targetId, kind: targetId.startsWith('group-') ? 'group' : 'primitive' };
    }
    const blk = blocks?.blocks?.find((b) => b.mesh?.userData?.mcpId === targetId);
    if (blk) {
      const wp = new THREE.Vector3();
      blk.mesh.updateWorldMatrix(true, false);
      blk.mesh.getWorldPosition(wp);
      const r = Math.max(blk.mesh.scale.x, blk.mesh.scale.y, blk.mesh.scale.z) * 0.65;
      return { center: wp.toArray(), radius: Math.max(0.8, r), label: targetId, kind: 'block' };
    }
    const glb = importedModels.find((m) => m.id === targetId || m.name === targetId);
    if (glb) {
      const box = new THREE.Box3().setFromObject(glb.object);
      const center = new THREE.Vector3();
      const sphere = new THREE.Sphere();
      box.getCenter(center);
      box.getBoundingSphere(sphere);
      return { center: center.toArray(), radius: Math.max(1.0, sphere.radius), label: glb.name, kind: 'glb' };
    }
    if (multiplayer?.remotes) {
      for (const [pid, remote] of multiplayer.remotes) {
        if (pid === targetId || remote.name?.toLowerCase() === String(targetId).toLowerCase()) {
          return { center: remote.pos.toArray(), radius: 1.2, label: remote.name, kind: 'avatar' };
        }
      }
    }
    return null;
  };

  const showSpeechBubble = (key, anchorGroup, { sender, text, channel = 'say', duration = 6.5 } = {}) => {
    const existing = speechBubbles.get(key);
    if (existing) {
      existing.sprite.removeFromParent();
      existing.sprite.userData.disposeLabel?.();
      speechBubbles.delete(key);
    }
    if (!anchorGroup || !text) return;
    const isEmote = channel === 'emote';
    const isShout = channel === 'shout';
    const isWhisper = channel === 'whisper';
    const displayText = isEmote ? `* ${sender} ${text} *` : text;
    const sprite = createFloatingLabelSprite(displayText, {
      subtitle: isEmote ? null : (isWhisper ? `${sender} (whisper)` : (isShout ? `${sender} (shout)` : sender)),
      color: isEmote ? '#ffe7b3' : (isShout ? '#ffffff' : (isWhisper ? '#c6d8ec' : '#f4f9ff')),
      bg: isShout ? 'rgba(22, 34, 54, 0.84)' : 'rgba(8, 14, 24, 0.74)',
      border: isEmote ? 'rgba(255, 224, 160, 0.38)' : 'rgba(210, 232, 255, 0.32)',
      worldHeight: isShout ? 0.25 : (isWhisper ? 0.18 : 0.21),
      maxWorldWidth: isShout ? 1.45 : 1.18,
    });
    if (!sprite) return;
    sprite.position.set(0, 2.02 * (player?.scale ?? 1), 0);
    anchorGroup.add(sprite);
    const now = performance.now() / 1000;
    const dur = THREE.MathUtils.clamp(duration, 1.5, 30);
    speechBubbles.set(key, { sprite, anchor: anchorGroup, expiresAt: now + dur, duration: dur });
  };

  const recordChat = (entry) => {
    chatHistory.push(entry);
    if (chatHistory.length > 80) chatHistory.shift();
  };

  if (multiplayer) {
    const prevOnChat = multiplayer.onChat;
    multiplayer.onChat = (entry) => {
      prevOnChat?.(entry);
      recordChat(entry);
      const remote = multiplayer.remotes?.get(entry.senderId);
      if (remote?.avatar?.group) {
        showSpeechBubble(entry.senderId, remote.avatar.group, {
          sender: entry.sender, text: entry.text, channel: entry.channel,
        });
      }
    };
  }

  const applyEmotePose = (emoteName, duration = null) => {
    if (!avatar) return null;
    if (emoteName === 'reset') {
      activeEmote = null;
      player?.exitPose?.();
      avatar.setPaused(false);
      if (player) player.active = true;
      return { emote: 'reset', active: false };
    }
    const pose = EMOTE_POSES[emoteName];
    if (!pose) throw new Error(`Unknown emote: ${emoteName}`);
    player?.stopNavigation?.();
    player?.enterPose?.();
    const standClip = player?._clips?.stand;
    if (standClip) {
      avatar.crossFadeTo(standClip, 0, true);
      avatar.update(0);
    }
    avatar.setPaused(true);
    const euler = new THREE.Euler();
    const q = new THREE.Quaternion();
    for (const [boneName, rot] of Object.entries(pose)) {
      const bone = getCanonicalBone(avatar, boneName);
      if (!bone) continue;
      euler.set(rot[0], rot[1], rot[2], 'XYZ');
      q.setFromEuler(euler);
      bone.quaternion.copy(q);
      syncBoneToAllParts(avatar, boneName);
    }
    const now = performance.now() / 1000;
    activeEmote = {
      name: emoteName,
      startedAt: now,
      expiresAt: typeof duration === 'number' && duration > 0 ? now + duration : null,
    };
    return { emote: emoteName, active: true, duration: duration ?? null };
  };

  const _tmpBonePos = new THREE.Vector3();
  const _tmpBox = new THREE.Box3();
  const _tmpMeshBox = new THREE.Box3();
  const _tmpSize = new THREE.Vector3();
  const _round3 = (arr) => arr.map((n) => Number((n ?? 0).toFixed(3)));

  const getBoneWorldPos = (boneName) => {
    if (!avatar) return null;
    const bone = getCanonicalBone(avatar, boneName);
    if (!bone) return null;
    bone.updateWorldMatrix(true, false);
    bone.getWorldPosition(_tmpBonePos);
    return _round3(_tmpBonePos.toArray());
  };

  const getAvatarMetrics = (relativeOffset = null) => {
    const pos = avatar?.group?.position ?? new THREE.Vector3();
    const px = pos.x, py = pos.y, pz = pos.z;
    const s = player?.scale ?? 1.0;
    const yaw = player?.yaw ?? 0;
    const forward = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const right = [Math.sin(yaw), 0, Math.cos(yaw)];
    const compass = compassBearing(forward[0], forward[2]);

    // Compute real world-space bounding box of avatar meshes (excluding floating speech sprites)
    _tmpBox.makeEmpty();
    if (avatar?.group) {
      avatar.group.updateWorldMatrix(true, true);
      avatar.group.traverse((obj) => {
        if (!obj.isMesh || obj.isSprite || !obj.visible || !obj.geometry) return;
        if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
        if (!obj.geometry.boundingBox) return;
        _tmpMeshBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
        _tmpBox.union(_tmpMeshBox);
      });
    }

    const headPos = getBoneWorldPos('mHead');
    const chestPos = getBoneWorldPos('mChest');
    const pelvisPos = getBoneWorldPos('mPelvis');
    const leftHandPos = getBoneWorldPos('mWristLeft');
    const rightHandPos = getBoneWorldPos('mWristRight');

    const eyePos = headPos
      ? _round3([headPos[0] + forward[0] * 0.08 * s, headPos[1] + 0.065 * s, headPos[2] + forward[2] * 0.08 * s])
      : _round3([px, py + 1.60 * s, pz]);

    // Real posed/shaped height: bone crown (reflects crouch & height slider) or mesh box fallback
    const boneCrownY = headPos ? headPos[1] + 0.145 * s : null;
    const meshHeight = !_tmpBox.isEmpty() ? (_tmpBox.max.y - _tmpBox.min.y) : (1.74 * s);
    const liveHeight = boneCrownY != null ? Math.max(0.5, boneCrownY - py) : meshHeight;
    const eyeHeight = Math.max(0.3, eyePos[1] - py);

    const bbox = !_tmpBox.isEmpty()
      ? {
          min: _round3(_tmpBox.min.toArray()),
          max: _round3([_tmpBox.max.x, boneCrownY != null ? Math.max(_tmpBox.min.y + liveHeight, py + liveHeight) : _tmpBox.max.y, _tmpBox.max.z]),
          size: _round3([
            _tmpBox.getSize(_tmpSize).x,
            liveHeight,
            _tmpBox.getSize(_tmpSize).z,
          ]),
        }
      : {
          min: _round3([px - 0.35 * s, py, pz - 0.25 * s]),
          max: _round3([px + 0.35 * s, py + liveHeight, pz + 0.25 * s]),
          size: _round3([0.7 * s, liveHeight, 0.5 * s]),
        };

    const groundY = terrain ? sampleTerrainHeightAt(terrain, px, pz) : 0;
    const vx = player?.flying ? (player._flyVelX ?? 0) : ((player?._velX ?? 0) + (player?._airVelX ?? 0));
    const vy = player?.flying ? (player._flyVelY ?? 0) : (player?._vy ?? 0);
    const vz = player?.flying ? (player._flyVelZ ?? 0) : ((player?._velZ ?? 0) + (player?._airVelZ ?? 0));
    const speed = Math.hypot(vx, vy, vz);

    const metrics = {
      height: Number(liveHeight.toFixed(3)),
      standingHeight: Number(meshHeight.toFixed(3)),
      eyeHeight: Number(eyeHeight.toFixed(3)),
      width: bbox.size[0],
      depth: bbox.size[2],
      scale: Number(s.toFixed(3)),
      position: _round3([px, py, pz]),
      altitude: Number(py.toFixed(3)),
      groundHeight: Number(groundY.toFixed(3)),
      heightAboveGround: Number((py - groundY).toFixed(3)),
      biome: classifyBiome(px, py, pz),
      facing: {
        forward: _round3(forward),
        right: _round3(right),
        up: [0, 1, 0],
        yaw: Number(yaw.toFixed(4)),
        yawDeg: Number((THREE.MathUtils.radToDeg(yaw)).toFixed(2)),
        compass,
      },
      velocity: _round3([vx, vy, vz]),
      speed: Number(speed.toFixed(3)),
      landmarks: {
        feet: _round3([px, py, pz]),
        pelvis: pelvisPos,
        chest: chestPos,
        head: headPos,
        eyes: eyePos,
        leftHand: leftHandPos,
        rightHand: rightHandPos,
      },
      boundingBox: bbox,
    };

    if (Array.isArray(relativeOffset) && relativeOffset.length === 3) {
      const [fwdOff, upOff, rightOff] = relativeOffset;
      const rx = px + forward[0] * fwdOff + right[0] * rightOff;
      const ry = py + upOff;
      const rz = pz + forward[2] * fwdOff + right[2] * rightOff;
      metrics.relativeWorldPoint = _round3([rx, ry, rz]);
      if (terrain) {
        metrics.relativeGroundY = Number(sampleTerrainHeightAt(terrain, rx, rz).toFixed(3));
      }
    }
    return metrics;
  };

  const getPlayerStateSnapshot = (relativeOffset = null) => {
    const m = getAvatarMetrics(relativeOffset);
    return {
      agentName: player?.agentName ?? null,
      position: m.position,
      altitude: m.altitude,
      groundHeight: m.groundHeight,
      heightAboveGround: m.heightAboveGround,
      biome: m.biome,
      yaw: m.facing.yaw,
      yawDeg: m.facing.yawDeg,
      facing: m.facing,
      avatarHeight: m.height,
      eyeHeight: m.eyeHeight,
      eyePosition: m.landmarks.eyes,
      scale: m.scale,
      velocity: m.velocity,
      speed: m.speed,
      grounded: Boolean(player?.grounded),
      flying: Boolean(player?.flying),
      crouching: Boolean(player?.crouching),
      active: Boolean(player?.active),
      navigation: player?.getNavigationState?.() ?? { active: false },
      animationState: player?._stateKey ?? null,
      availableStates: Object.keys(player?._clips ?? {}),
      spaceFactor: typeof getSpaceFactor === 'function' ? Number(getSpaceFactor().toFixed(3)) : 0,
      inOuterSpace: typeof getSpaceFactor === 'function' ? getSpaceFactor() >= 0.99 : false,
      ...(m.relativeWorldPoint ? { relativeWorldPoint: m.relativeWorldPoint, relativeGroundY: m.relativeGroundY } : {}),
    };
  };

  const classifyRaycastHit = (hitObj) => {
    let cur = hitObj;
    while (cur) {
      if (cur === terrain?.terrainMesh) return { kind: 'terrain', id: 'terrain', name: 'terrain' };
      if (atomicPlatform?.group && cur === atomicPlatform.group) return { kind: 'landmark', id: 'science_platform', name: 'science_platform' };
      if (cur.userData?.mcpId) return { kind: 'block', id: cur.userData.mcpId, name: cur.name || cur.userData.mcpId };
      if (primitives?.items) {
        for (const [id, rec] of primitives.items) {
          if (rec.mesh === cur) return { kind: 'primitive', id, shape: rec.shape, name: rec.name, parentId: rec.parentId };
        }
      }
      for (const glb of importedModels) {
        if (glb.object === cur) return { kind: 'glb', id: glb.id, name: glb.name };
      }
      cur = cur.parent;
    }
    return { kind: 'world', id: null, name: hitObj?.name || 'mesh' };
  };

  // Per-frame tick hook called from index.html animation loop
  const _waveEuler = new THREE.Euler();
  const _waveQuat = new THREE.Quaternion();
  mcp.update = () => {
    const now = performance.now() / 1000;
    for (const [key, b] of speechBubbles) {
      const rem = b.expiresAt - now;
      if (rem <= 0) {
        b.sprite.removeFromParent();
        b.sprite.userData.disposeLabel?.();
        speechBubbles.delete(key);
      } else if (rem < 0.85) {
        b.sprite.material.opacity = THREE.MathUtils.clamp(rem / 0.85, 0, 1);
      }
    }
    if (speakUntil > 0 && avatar?.setMouth) {
      if (now >= speakUntil) {
        speakUntil = 0;
        avatar.setMouth({ open: 0, round: 0, wide: 0 });
      } else {
        const t = now * 11.5;
        avatar.setMouth({
          open: Math.max(0, Math.sin(t) * 0.36 + Math.sin(t * 1.73) * 0.22),
          round: Math.max(0, Math.cos(t * 0.8) * 0.25),
          wide: Math.max(0, Math.sin(t * 1.3 + 1.1) * 0.2),
        });
      }
    }
    if (activeEmote) {
      if (!player?.posing) {
        activeEmote = null;
      } else if (activeEmote.expiresAt && now >= activeEmote.expiresAt) {
        applyEmotePose('reset');
      } else if (activeEmote.name === 'wave') {
        const elbow = getCanonicalBone(avatar, 'mElbowRight');
        if (elbow) {
          const swing = Math.sin((now - activeEmote.startedAt) * 6.5) * 0.26;
          _waveEuler.set(-1.42 + swing, 0.08, 0.16 + swing * 0.45, 'XYZ');
          _waveQuat.setFromEuler(_waveEuler);
          elbow.quaternion.copy(_waveQuat);
          syncBoneToAllParts(avatar, 'mElbowRight');
        }
      }
    }
  };

  const registerPromise = Promise.all([
    // --- World Registry & Import/Export Entity ---
    mcp.registerEntity('world', {
      type: 'world',
      description: 'Top-level world entity directory and JSON world import/export.',
      getState: () => ({
        backend: mcp.getBackend(),
        entityCount: mcp.entities.size,
        exportable: worldIO?.listExportableEntities?.() ?? null,
      }),
      tools: [
        {
          name: 'world_list_entities',
          description: 'List all WebMCP-driven world entities, their available tools, and current live states.',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            return mcpResult({
              backend: mcp.getBackend(),
              entities: mcp.listEntities(),
            });
          },
        },
        {
          name: 'world_scan_nearby',
          description: 'Second Life spatial radar (llSensor): inspects the player biome/altitude and returns nearby landmarks, remote avatars/peers, and placed primitives/groups/blocks/GLBs with distance and compass bearing.',
          inputSchema: {
            type: 'object',
            properties: {
              radius: { type: 'number', minimum: 5, maximum: 600, description: 'Scan radius in meters (default 90).' },
              includeLandmarks: { type: 'boolean', description: 'Include named island & space landmarks (default true).' },
            },
          },
          async execute({ radius = 90, includeLandmarks = true } = {}) {
            const p = avatar?.group?.position ?? new THREE.Vector3();
            const px = p.x, py = p.y, pz = p.z;
            const maxR = THREE.MathUtils.clamp(radius, 5, 600);
            const measure = (pos) => {
              const dx = pos[0] - px, dy = pos[1] - py, dz = pos[2] - pz;
              return {
                distance: Number(Math.hypot(dx, dy, dz).toFixed(2)),
                bearing: compassBearing(dx, dz),
              };
            };

            const nearbyObjects = [];
            const primList = primitives?.list?.() ?? { primitives: [], groups: [] };
            for (const g of primList.groups) {
              const m = measure(g.position);
              if (m.distance <= maxR) nearbyObjects.push({ id: g.id, kind: 'group', name: g.name, position: g.position, childCount: g.childCount, hoverText: g.hoverText, ...m });
            }
            for (const pr of primList.primitives) {
              if (pr.parentId) continue;
              const m = measure(pr.worldPosition);
              if (m.distance <= maxR) nearbyObjects.push({ id: pr.id, kind: 'primitive', shape: pr.shape, name: pr.name, position: pr.worldPosition, hoverText: pr.hoverText, ...m });
            }
            for (const b of (blocks?.blocks ?? [])) {
              const wp = new THREE.Vector3();
              b.mesh.updateWorldMatrix(true, false);
              b.mesh.getWorldPosition(wp);
              const pos = wp.toArray().map((n) => Number(n.toFixed(2)));
              const m = measure(pos);
              if (m.distance <= maxR) nearbyObjects.push({ id: b.mesh.userData.mcpId ?? 'block', kind: 'block', position: pos, ...m });
            }
            for (const glb of importedModels) {
              const pos = glb.object.position.toArray().map((n) => Number(n.toFixed(2)));
              const m = measure(pos);
              if (m.distance <= maxR) nearbyObjects.push({ id: glb.id, kind: 'glb', name: glb.name, position: pos, ...m });
            }
            nearbyObjects.sort((a, b) => a.distance - b.distance);

            const nearbyAvatars = [];
            if (multiplayer?.remotes) {
              for (const [playerId, r] of multiplayer.remotes) {
                const pos = r.pos.toArray().map((n) => Number(n.toFixed(2)));
                const m = measure(pos);
                if (m.distance <= maxR) nearbyAvatars.push({ playerId, name: r.name, position: pos, anim: r.anim, ...m });
              }
            }
            nearbyAvatars.sort((a, b) => a.distance - b.distance);

            const landmarks = includeLandmarks
              ? listAllLandmarks().map((lm) => ({ ...lm, ...measure(lm.position) })).sort((a, b) => a.distance - b.distance)
              : undefined;

            return mcpResult({
              playerPosition: [Number(px.toFixed(2)), Number(py.toFixed(2)), Number(pz.toFixed(2))],
              biome: classifyBiome(px, py, pz),
              inOuterSpace: typeof getSpaceFactor === 'function' ? getSpaceFactor() >= 0.99 : false,
              nearbyAvatars,
              nearbyObjects: nearbyObjects.slice(0, 40),
              landmarks,
            });
          },
        },
        {
          name: 'world_raycast',
          description: 'Cast a 3D ray from the avatar eyes along their facing direction, from the camera view center, or from a custom origin/direction to inspect what is directly ahead (terrain, platform, primitives, blocks, GLBs).',
          inputSchema: {
            type: 'object',
            properties: {
              from: { type: 'string', enum: ['avatar_eyes', 'camera', 'custom'], description: 'Ray origin/direction source (default "avatar_eyes").' },
              origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Custom ray origin [x, y, z] when from="custom".' },
              direction: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Custom ray direction [dx, dy, dz] when from="custom".' },
              pitchDeg: { type: 'number', minimum: -85, maximum: 85, description: 'Optional vertical pitch adjustment in degrees for from="avatar_eyes" (negative looks down toward ground, positive looks up).' },
              maxDistance: { type: 'number', minimum: 0.5, maximum: 500, description: 'Maximum ray length in meters (default 150).' },
            },
          },
          async execute(args = {}) {
            const mode = args.from ?? 'avatar_eyes';
            const maxDist = THREE.MathUtils.clamp(args.maxDistance ?? 150, 0.5, 500);
            const orig = new THREE.Vector3();
            const dir = new THREE.Vector3();

            if (mode === 'camera') {
              orig.copy(camera.position);
              camera.getWorldDirection(dir).normalize();
            } else if (mode === 'custom') {
              if (!Array.isArray(args.origin) || !Array.isArray(args.direction)) {
                throw new Error('custom raycast requires origin [x,y,z] and direction [dx,dy,dz]');
              }
              orig.set(...args.origin);
              dir.set(...args.direction).normalize();
            } else {
              const m = getAvatarMetrics();
              orig.set(...m.landmarks.eyes);
              const pitch = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(args.pitchDeg ?? 0, -85, 85));
              dir.set(
                m.facing.forward[0] * Math.cos(pitch),
                Math.sin(pitch),
                m.facing.forward[2] * Math.cos(pitch),
              ).normalize();
            }

            const targets = [...(blocks?.meshes?.() ?? []), ...(primitives?.meshes?.() ?? [])];
            if (terrain?.group?.visible && terrain?.terrainMesh) targets.push(terrain.terrainMesh);
            if (atomicPlatform?.group?.visible) targets.push(atomicPlatform.group);
            for (const glb of importedModels) targets.push(glb.object);

            const rc = new THREE.Raycaster(orig, dir, 0.05, maxDist);
            const hits = rc.intersectObjects(targets, true).filter((h) => !h.object.isSprite);
            if (!hits.length) {
              return mcpResult({
                hit: false,
                origin: _round3(orig.toArray()),
                direction: _round3(dir.toArray()),
                maxDistance: maxDist,
              });
            }
            const first = hits[0];
            const normal = first.face?.normal
              ? first.face.normal.clone().transformDirection(first.object.matrixWorld).normalize()
              : null;
            return mcpResult({
              hit: true,
              distance: Number(first.distance.toFixed(3)),
              point: _round3(first.point.toArray()),
              normal: normal ? _round3(normal.toArray()) : null,
              target: classifyRaycastHit(first.object),
              origin: _round3(orig.toArray()),
              direction: _round3(dir.toArray()),
            });
          },
        },
        {
          name: 'world_landmarks',
          description: 'Second Life Landmarks & Teleport: list built-in/saved landmarks (science_platform, island_beach, mountain_summit, sky_clouds, outer_space_orbit), save your current spot, delete custom landmarks, or teleport directly to any landmark.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['list', 'save', 'delete', 'teleport'] },
              name: { type: 'string', description: 'Landmark slug/name (e.g. "science_platform", "outer_space_orbit", or your custom name).' },
              description: { type: 'string', description: 'Optional description when saving a custom landmark.' },
              position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Optional explicit [x, y, z] when saving; defaults to current player position.' },
              yaw: { type: 'number' },
              flying: { type: 'boolean' },
            },
            required: ['action'],
          },
          async execute(args = {}) {
            if (args.action === 'list') {
              return mcpResult({ landmarks: listAllLandmarks() });
            }
            if (args.action === 'save') {
              if (!args.name || !String(args.name).trim()) throw new Error('save requires a landmark name');
              const slug = String(args.name).trim().toLowerCase().replace(/\s+/g, '_');
              const pos = Array.isArray(args.position) && args.position.length === 3
                ? args.position.map((n) => Number(n.toFixed(2)))
                : (avatar?.group?.position?.toArray().map((n) => Number(n.toFixed(2))) ?? [0, 32, 0]);
              const lm = {
                name: slug,
                description: args.description || 'Custom saved landmark.',
                position: pos,
                yaw: typeof args.yaw === 'number' ? args.yaw : Number((player?.yaw ?? 0).toFixed(3)),
                flying: typeof args.flying === 'boolean' ? args.flying : Boolean(player?.flying),
              };
              customLandmarks.set(slug, lm);
              return mcpResult({ saved: lm, landmarks: listAllLandmarks() });
            }
            if (args.action === 'delete') {
              const slug = String(args.name || '').trim().toLowerCase();
              const removed = customLandmarks.delete(slug);
              return mcpResult({ deleted: removed ? slug : null, landmarks: listAllLandmarks() });
            }
            if (args.action === 'teleport') {
              const lm = findLandmark(args.name);
              if (!lm) throw new Error(`Landmark not found: ${args.name}. Available: ${listAllLandmarks().map((l) => l.name).join(', ')}`);
              teleportPlayerTo({ position: lm.position, yaw: lm.yaw, flying: lm.flying });
              return mcpResult({
                teleportedTo: lm.name,
                position: avatar?.group?.position?.toArray().map((n) => Number(n.toFixed(2))) ?? lm.position,
                flying: Boolean(player?.flying),
                biome: classifyBiome(...lm.position),
              });
            }
            return mcpResult({ landmarks: listAllLandmarks() });
          },
        },
        {
          name: 'world_export',
          description: 'Export world entities (terrain, atmosphere, objects, avatars) as global-space JSON, optionally triggering a browser download.',
          inputSchema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Export name / filename stem (default "world-export").' },
              entities: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional subset of entity keys to export: "terrain", "atmosphere", "objects", "avatars", or "avatar:<name>". Omit to export all.',
              },
              download: { type: 'boolean', description: 'If true, also trigger a browser .json download.' },
            },
          },
          async execute({ name = 'world-export', entities = null, download = false } = {}) {
            if (!worldIO) return mcpResult({ error: 'worldIO unavailable' });
            const data = await worldIO.exportWorld(name, entities);
            if (download) worldIO.downloadJson(data, name);
            return mcpResult(data);
          },
        },
        {
          name: 'world_import',
          description: 'Import a global-space JSON object (or JSON string) into the live world, optionally selecting a subset of entities.',
          inputSchema: {
            type: 'object',
            properties: {
              data: {
                description: 'Parsed global-space JSON object or raw JSON string.',
              },
              entities: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional subset of entity keys to import: "terrain", "atmosphere", "objects", "avatars", or "avatar:<name>". Omit to import all present.',
              },
            },
            required: ['data'],
          },
          async execute({ data, entities = null } = {}) {
            if (!worldIO) return mcpResult({ error: 'worldIO unavailable' });
            const summary = await worldIO.importWorldData(data, entities);
            return mcpResult(summary);
          },
        },
      ],
    }),

    // --- Terrain Entity ---
    mcp.registerEntity('terrain', {
      type: 'terrain',
      description: 'Sculptable heightfield terrain with elevation/slope biomes (sand, grass, triplanar rock cliffs, snow) and hydraulic erosion.',
      getState: getTerrainState,
      tools: [
        {
          name: 'terrain_get_state',
          description: 'Inspect terrain elevation stats, biome height bands, and optionally sample height & ocean surface at world (x, z).',
          inputSchema: {
            type: 'object',
            properties: {
              x: { type: 'number', description: 'Optional world X coordinate to sample.' },
              z: { type: 'number', description: 'Optional world Z coordinate to sample.' },
            },
          },
          async execute({ x, z } = {}) {
            const state = getTerrainState();
            if (typeof x === 'number' && typeof z === 'number') {
              const terrainY = sampleTerrainHeightAt(terrain, x, z);
              const waterY = terrain.getWaterSurfaceHeight(x, z);
              state.sample = { x, z, terrainY, waterY, waterDepth: terrain.waterLevel - terrainY };
            }
            return mcpResult(state);
          },
        },
        {
          name: 'terrain_sculpt',
          description: 'Raise, lower, or flatten terrain at world (x, z). Dynamically updates normals, cliff rock strata, valley curvature AO, ocean depth, vegetation, and physics.',
          inputSchema: {
            type: 'object',
            properties: {
              x: { type: 'number', description: 'World X coordinate.' },
              z: { type: 'number', description: 'World Z coordinate.' },
              mode: { type: 'string', enum: ['raise', 'lower', 'flatten'], description: 'Sculpt operation.' },
              radius: { type: 'number', minimum: 2, maximum: 64, description: 'Brush radius in meters (default 14).' },
              strength: { type: 'number', minimum: 0.05, maximum: 5, description: 'Brush strength per step (default 1.0).' },
              steps: { type: 'integer', minimum: 1, maximum: 80, description: 'Number of brush applications (default 12).' },
              targetHeight: { type: 'number', description: 'Optional target height when mode is "flatten".' },
            },
            required: ['x', 'z', 'mode'],
          },
          async execute({ x, z, mode, radius = 14, strength = 1.0, steps = 12, targetHeight }) {
            const prevRadius = terrain.brush.radius;
            const prevStrength = terrain.brush.strength;
            const prevMode = terrain.brush.mode;

            terrain.setBrushRadius(THREE.MathUtils.clamp(radius, 2, 64));
            terrain.setBrushStrength(THREE.MathUtils.clamp(strength, 0.05, 5));
            terrain.setBrushMode(mode);
            terrain.beginStroke();

            const baseY = typeof targetHeight === 'number' ? targetHeight : sampleTerrainHeightAt(terrain, x, z);
            const pt = new THREE.Vector3(x, baseY, z);
            const count = Math.max(1, Math.min(80, Math.round(steps)));
            for (let i = 0; i < count; i += 1) {
              terrain.paint(pt, { mode, live: true });
            }
            terrain.endStroke();
            player?.rebuildTerrainCollider?.();

            terrain.setBrushRadius(prevRadius);
            terrain.setBrushStrength(prevStrength);
            terrain.setBrushMode(prevMode);

            return mcpResult({
              sculpted: { x, z, mode, radius, strength, steps: count },
              newHeightAtPoint: sampleTerrainHeightAt(terrain, x, z),
              heightStats: terrain.getHeightmapStats(),
            });
          },
        },
        {
          name: 'terrain_set_elevation_bands',
          description: 'Update terrain elevation thresholds (water, sand, grass, rock, snow), blend width, wet sand, tiling, region size, or PBR intensities.',
          inputSchema: {
            type: 'object',
            properties: {
              regionSize: { type: 'number', minimum: 64, maximum: 512, description: 'Terrain region width/depth in meters.' },
              waterLevel: { type: 'number', minimum: -10, maximum: 48 },
              sandMax: { type: 'number', minimum: 0, maximum: 48 },
              grassStart: { type: 'number', minimum: 0, maximum: 48 },
              grassEnd: { type: 'number', minimum: 0, maximum: 48 },
              rockStart: { type: 'number', minimum: 0, maximum: 48 },
              snowStart: { type: 'number', minimum: 0, maximum: 48 },
              textureDensity: { type: 'number', minimum: 4, maximum: 48 },
              blendWidth: { type: 'number', minimum: 0.5, maximum: 12 },
              wetSandEnabled: { type: 'boolean' },
              wetSandHeight: { type: 'number', minimum: 0, maximum: 4 },
              normalStrength: { type: 'number', minimum: 0, maximum: 2.5 },
              terrainMetalIntensity: { type: 'number', minimum: 0, maximum: 2 },
              terrainRoughnessIntensity: { type: 'number', minimum: 0, maximum: 2 },
              terrainAOIntensity: { type: 'number', minimum: 0, maximum: 2 },
            },
          },
          async execute(args = {}) {
            if (typeof args.regionSize === 'number') {
              terrain.setRegionSize(args.regionSize);
              player?.rebuildTerrainCollider?.();
            }
            if (typeof args.waterLevel === 'number') terrain.setWaterLevel(args.waterLevel);
            const nextHeights = {};
            for (const key of ['sandMax', 'grassStart', 'grassEnd', 'rockStart', 'snowStart']) {
              if (typeof args[key] === 'number') nextHeights[key] = args[key];
            }
            if (typeof args.blendWidth === 'number') {
              terrain.textureBlendWidth = args.blendWidth;
            }
            if (Object.keys(nextHeights).length > 0) {
              terrain.setTextureHeights(nextHeights);
            } else if (typeof args.blendWidth === 'number') {
              terrain.syncTextureHeightUniforms();
            }
            if (typeof args.textureDensity === 'number') terrain.setTextureDensity(args.textureDensity);
            if (typeof args.wetSandEnabled === 'boolean') terrain.setWetSandEnabled(args.wetSandEnabled);
            if (typeof args.wetSandHeight === 'number') terrain.setWetSandHeight(args.wetSandHeight);
            if (typeof args.normalStrength === 'number') terrain.setNormalStrength(args.normalStrength);
            if (typeof args.terrainMetalIntensity === 'number') {
              terrain.terrainMetalIntensity = args.terrainMetalIntensity;
              const u = terrain.terrainMesh?.material?.userData?.shader?.uniforms;
              if (u?.uTerrainMetalIntensity) u.uTerrainMetalIntensity.value = args.terrainMetalIntensity;
            }
            if (typeof args.terrainRoughnessIntensity === 'number') {
              terrain.terrainRoughnessIntensity = args.terrainRoughnessIntensity;
              const u = terrain.terrainMesh?.material?.userData?.shader?.uniforms;
              if (u?.uTerrainRoughnessIntensity) u.uTerrainRoughnessIntensity.value = args.terrainRoughnessIntensity;
            }
            if (typeof args.terrainAOIntensity === 'number') terrain.setTerrainAOIntensity(args.terrainAOIntensity);
            return mcpResult(getTerrainState());
          },
        },
        {
          name: 'terrain_generate',
          description: 'Regenerate the eroded procedural terrain from a seed, or flatten the entire region to levelHeight.',
          inputSchema: {
            type: 'object',
            properties: {
              seed: { type: 'integer', description: 'Deterministic seed for ridged hydraulic-erosion terrain.' },
              levelHeight: { type: 'number', description: 'If provided, flattens the entire terrain to this elevation instead of generating.' },
            },
          },
          async execute({ seed, levelHeight } = {}) {
            if (typeof levelHeight === 'number') {
              terrain.level(levelHeight);
            } else {
              terrain.randomize(typeof seed === 'number' ? seed : undefined);
            }
            player?.rebuildTerrainCollider?.();
            return mcpResult(getTerrainState());
          },
        },
      ],
    }),

    // --- Ocean Entity ---
    mcp.registerEntity('ocean', {
      type: 'ocean',
      description: 'Dual-cascade JONSWAP 2D FFT spectral ocean with Beer-Lambert absorption, chromatic Voronoi caustics, SSS, and horizon skirt.',
      getState: getOceanState,
      tools: [
        {
          name: 'ocean_set_state',
          description: 'Configure ocean optics, water level, clarity/darkness, refraction, IOR, colors, and wind-driven wave spectrum.',
          inputSchema: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              waterLevel: { type: 'number', minimum: -10, maximum: 48 },
              waterDarkness: { type: 'number', minimum: 0, maximum: 1, description: '0 = pristine turquoise, 0.45 = ocean, 1 = murky swamp.' },
              waterIOR: { type: 'number', minimum: 1.0, maximum: 1.55 },
              refractionEnabled: { type: 'boolean' },
              pbrEnabled: { type: 'boolean', description: 'Toggle optional water PBR normal overlay.' },
              windSpeed: { type: 'number', minimum: 0, maximum: 15, description: 'Ocean wind speed in m/s (0 calm .. 15 storm).' },
              windDirectionDeg: { type: 'number', minimum: 0, maximum: 360 },
              shallowColor: { type: 'string', description: 'Hex color string e.g. "#189db2".' },
              deepColor: { type: 'string', description: 'Hex color string e.g. "#03182c".' },
              foamColor: { type: 'string', description: 'Hex color string e.g. "#f2f9ff".' },
            },
          },
          async execute(args = {}) {
            if (typeof args.enabled === 'boolean') terrain.setWaterEnabled(args.enabled);
            if (typeof args.waterLevel === 'number') terrain.setWaterLevel(args.waterLevel);
            if (typeof args.waterDarkness === 'number') terrain.setWaterDarkness(args.waterDarkness);
            if (typeof args.waterIOR === 'number') terrain.setWaterIOR(args.waterIOR);
            if (typeof args.refractionEnabled === 'boolean') terrain.setRefractionEnabled(args.refractionEnabled);
            if (typeof args.pbrEnabled === 'boolean') terrain.setPBREnabled(args.pbrEnabled);
            if (typeof args.windDirectionDeg === 'number') {
              const rad = THREE.MathUtils.degToRad(args.windDirectionDeg);
              terrain.setWindDirection([Math.cos(rad), Math.sin(rad)]);
              syncWorldWind?.({ directionDeg: args.windDirectionDeg });
            }
            if (typeof args.windSpeed === 'number') {
              terrain.setWindSpeed(args.windSpeed);
            }
            if (args.shallowColor || args.deepColor || args.foamColor) {
              terrain.setWaterColors({
                shallowColor: args.shallowColor,
                deepColor: args.deepColor,
                foamColor: args.foamColor,
              });
            }
            return mcpResult(getOceanState());
          },
        },
      ],
    }),

    // --- Sky, Atmosphere, Clouds, Wind & Weather Entity ---
    mcp.registerEntity('sky', {
      type: 'sky',
      description: 'Physical Rayleigh/Mie/Ozone atmospheric sky, sun angle, IBL range, 3D volumetric clouds, world wind, and precipitation.',
      getState: getSkyState,
      tools: [
        {
          name: 'sky_set_state',
          description: 'Apply a one-call Second Life Windlight/EEP atmosphere preset (tropical_noon, golden_hour, sunset_blush, twilight_violet, midnight_aurora, stormy_rain, snowy_alpine, deep_space) or fine-tune sun angle, Rayleigh/Mie sky, exposure, volumetric clouds, wind, and precipitation.',
          inputSchema: {
            type: 'object',
            properties: {
              preset: {
                type: 'string',
                enum: Object.keys(WINDLIGHT_PRESETS),
                description: 'Optional Windlight/EEP mood preset applied first; any explicit fields below override the preset.',
              },
              elevation: { type: 'number', minimum: -20, maximum: 90 },
              azimuth: { type: 'number', minimum: -180, maximum: 180 },
              turbidity: { type: 'number', minimum: 0, maximum: 20 },
              rayleigh: { type: 'number', minimum: 0, maximum: 4 },
              mieCoefficient: { type: 'number', minimum: 0, maximum: 0.1 },
              mieDirectionalG: { type: 'number', minimum: 0, maximum: 1 },
              envIntensityMin: { type: 'number', minimum: 0, maximum: 2 },
              envIntensityMax: { type: 'number', minimum: 0, maximum: 2 },
              exposure: { type: 'number', minimum: 0.1, maximum: 2.0 },
              cloudsEnabled: { type: 'boolean' },
              cloudCoverage: { type: 'number', minimum: 0.0, maximum: 1.2 },
              cloudOpacity: { type: 'number', minimum: 0, maximum: 1 },
              cloudAltitude: { type: 'number', minimum: 55, maximum: 220 },
              cloudTile: { type: 'number', minimum: 2, maximum: 12 },
              cloudType: { type: 'number', minimum: 0, maximum: 1 },
              cloudBanks: { type: 'number', minimum: 0, maximum: 1 },
              cloudCirrus: { type: 'number', minimum: 0, maximum: 1 },
              cloudDarkness: { type: 'number', minimum: 0, maximum: 1 },
              cloudHoles: { type: 'number', minimum: 0, maximum: 1 },
              cloudNoiseScale: { type: 'number', minimum: 0.005, maximum: 0.08 },
              cloudDetailStrength: { type: 'number', minimum: 0, maximum: 1 },
              cloudSharpness: { type: 'number', minimum: 0, maximum: 1 },
              cloudWispiness: { type: 'number', minimum: 0, maximum: 1 },
              cloudDrawDistance: { type: 'number', minimum: 180, maximum: 900 },
              cloudAutoTint: { type: 'boolean' },
              cloudColor: { type: 'string', description: 'Hex color string e.g. "#f8fbff".' },
              windSpeed: { type: 'number', minimum: 0, maximum: 0.25, description: 'World wind speed (default 0.08; syncs clouds, ocean, vegetation, and rain).' },
              windDirectionDeg: { type: 'number', minimum: 0, maximum: 360 },
              precipitation: { type: 'string', enum: ['none', 'rain', 'snow', 'hail'] },
              precipitationIntensity: { type: 'number', minimum: 0, maximum: 3 },
              precipitationSpeed: { type: 'number', minimum: 0.1, maximum: 3 },
              precipitationSize: { type: 'number', minimum: 0.2, maximum: 3 },
              precipitationWindDrift: { type: 'number', minimum: 0, maximum: 2 },
            },
          },
          async execute(rawArgs = {}) {
            const presetCfg = (typeof rawArgs.preset === 'string' && WINDLIGHT_PRESETS[rawArgs.preset])
              ? WINDLIGHT_PRESETS[rawArgs.preset]
              : null;
            const args = presetCfg ? { ...presetCfg, ...rawArgs } : rawArgs;
            if (celestialBodies && presetCfg) {
              if (typeof args.auroraIntensity === 'number') celestialBodies.setAurora(args.auroraIntensity);
              if (typeof args.milkyWayIntensity === 'number') celestialBodies.setMilkyWay(args.milkyWayIntensity);
              if (typeof args.meteorsEnabled === 'boolean') celestialBodies.setMeteors(args.meteorsEnabled);
              if (typeof args.starOpacity === 'number') celestialBodies.setStars({ starOpacity: args.starOpacity });
              if (typeof args.planetsVisible === 'boolean') celestialBodies.setPlanets({ planetsVisible: args.planetsVisible });
            }
            if (skyCtrl) {
              let sunDirty = false;
              if (typeof args.elevation === 'number') { skyCtrl.elevation = args.elevation; sunDirty = true; }
              if (typeof args.azimuth === 'number') { skyCtrl.azimuth = args.azimuth; sunDirty = true; }
              if (typeof args.envIntensityMin === 'number') { skyCtrl.envIntensityMin = args.envIntensityMin; sunDirty = true; }
              if (typeof args.envIntensityMax === 'number') { skyCtrl.envIntensityMax = args.envIntensityMax; sunDirty = true; }
              if (skyCtrl.u) {
                if (typeof args.turbidity === 'number') skyCtrl.u.turbidity.value = args.turbidity;
                if (typeof args.rayleigh === 'number') skyCtrl.u.rayleigh.value = args.rayleigh;
                if (typeof args.mieCoefficient === 'number') skyCtrl.u.mieCoefficient.value = args.mieCoefficient;
                if (typeof args.mieDirectionalG === 'number') skyCtrl.u.mieDirectionalG.value = args.mieDirectionalG;
              }
              if (sunDirty) skyCtrl._updateSun();
            }
            if (typeof args.exposure === 'number' && renderer) {
              renderer.toneMappingExposure = args.exposure;
            }
            if (clouds) {
              const cloudPatch = {};
              if (typeof args.cloudsEnabled === 'boolean') cloudPatch.cloudsEnabled = args.cloudsEnabled;
              if (typeof args.cloudAutoTint === 'boolean') cloudPatch.cloudAutoTint = args.cloudAutoTint;
              if (typeof args.cloudColor === 'string' || typeof args.cloudColor === 'number') {
                cloudPatch.cloudColor = args.cloudColor;
                if (typeof args.cloudAutoTint !== 'boolean') cloudPatch.cloudAutoTint = false;
              }
              for (const k of [
                'cloudCoverage', 'cloudOpacity', 'cloudAltitude', 'cloudTile', 'cloudType',
                'cloudBanks', 'cloudCirrus', 'cloudDarkness', 'cloudHoles', 'cloudNoiseScale',
                'cloudDetailStrength', 'cloudSharpness', 'cloudWispiness', 'cloudDrawDistance',
              ]) {
                if (typeof args[k] === 'number') cloudPatch[k] = args[k];
              }
              if (Object.keys(cloudPatch).length) clouds.applyAtmosphereSettings(cloudPatch);
            }
            if (typeof args.windSpeed === 'number' || typeof args.windDirectionDeg === 'number') {
              syncWorldWind?.({
                speed: typeof args.windSpeed === 'number' ? args.windSpeed : undefined,
                directionDeg: typeof args.windDirectionDeg === 'number' ? args.windDirectionDeg : undefined,
              });
            }
            if (precipitation) {
              const precipPatch = {};
              if (typeof args.precipitation === 'string') precipPatch.type = args.precipitation;
              if (typeof args.precipitationIntensity === 'number') precipPatch.intensity = args.precipitationIntensity;
              if (typeof args.precipitationSpeed === 'number') precipPatch.speed = args.precipitationSpeed;
              if (typeof args.precipitationSize === 'number') precipPatch.size = args.precipitationSize;
              if (typeof args.precipitationWindDrift === 'number') precipPatch.windDrift = args.precipitationWindDrift;
              if (Object.keys(precipPatch).length) precipitation.setPrecipitation(precipPatch);
            }
            return mcpResult(getSkyState());
          },
        },
      ],
    }),

    // --- Celestial Entity ---
    mcp.registerEntity('celestial', {
      type: 'celestial',
      description: 'Telescope-grade procedural Moon, Milky Way with Great Rift dust lanes, 15k twinkling stars, planets (Mars, Venus, Jupiter, ringed Saturn), meteors, and aurora.',
      getState: () => (celestialBodies ? { ...celestialBodies.settings } : null),
      tools: [
        {
          name: 'celestial_set_state',
          description: 'Configure Moon position/phase/size/glow, planets, twinkling stars, Milky Way intensity, shooting stars, and optional aurora.',
          inputSchema: {
            type: 'object',
            properties: {
              visible: { type: 'boolean' },
              moonPhase: { type: 'number', minimum: 0, maximum: 1, description: '0 = new, 0.25 = first quarter, 0.5 = full, 0.75 = last quarter.' },
              moonElevation: { type: 'number', minimum: -10, maximum: 85 },
              moonAzimuth: { type: 'number', minimum: -180, maximum: 180 },
              moonSize: { type: 'number', minimum: 6, maximum: 160 },
              moonGlow: { type: 'number', minimum: 0, maximum: 1.5 },
              moonHorizonBoost: { type: 'number', minimum: 0, maximum: 1.5 },
              sunElevation: { type: 'number', minimum: -10, maximum: 90, description: 'Override celestial lighting sun elevation for lunar/planet phase.' },
              sunAzimuth: { type: 'number', minimum: -180, maximum: 180 },
              planetsVisible: { type: 'boolean' },
              planetScale: { type: 'number', minimum: 0.25, maximum: 5 },
              planetGlow: { type: 'number', minimum: 0, maximum: 2 },
              starsVisible: { type: 'boolean' },
              starOpacity: { type: 'number', minimum: 0, maximum: 1.5 },
              starSize: { type: 'number', minimum: 0.15, maximum: 3 },
              milkyWayIntensity: { type: 'number', minimum: 0, maximum: 2.5 },
              meteorsEnabled: { type: 'boolean' },
              auroraIntensity: { type: 'number', minimum: 0, maximum: 2.0 },
            },
          },
          async execute(args = {}) {
            if (!celestialBodies) return mcpResult({ error: 'celestialBodies unavailable' });
            if (typeof args.visible === 'boolean') celestialBodies.setVisible(args.visible);
            if (typeof args.moonPhase === 'number') celestialBodies.setMoonPhase(args.moonPhase);
            const moonPatch = {};
            for (const k of ['moonElevation', 'moonAzimuth', 'moonSize', 'moonGlow', 'moonHorizonBoost']) {
              if (typeof args[k] === 'number') moonPatch[k] = args[k];
            }
            if (Object.keys(moonPatch).length) celestialBodies.setMoon(moonPatch);
            const sunPatch = {};
            if (typeof args.sunElevation === 'number') sunPatch.sunElevation = args.sunElevation;
            if (typeof args.sunAzimuth === 'number') sunPatch.sunAzimuth = args.sunAzimuth;
            if (Object.keys(sunPatch).length) celestialBodies.setSun(sunPatch);
            const planetPatch = {};
            if (typeof args.planetsVisible === 'boolean') planetPatch.planetsVisible = args.planetsVisible;
            if (typeof args.planetScale === 'number') planetPatch.planetScale = args.planetScale;
            if (typeof args.planetGlow === 'number') planetPatch.planetGlow = args.planetGlow;
            if (Object.keys(planetPatch).length) celestialBodies.setPlanets(planetPatch);
            const starPatch = {};
            if (typeof args.starsVisible === 'boolean') starPatch.starsVisible = args.starsVisible;
            if (typeof args.starOpacity === 'number') starPatch.starOpacity = args.starOpacity;
            if (typeof args.starSize === 'number') starPatch.starSize = args.starSize;
            if (Object.keys(starPatch).length) celestialBodies.setStars(starPatch);
            if (typeof args.milkyWayIntensity === 'number') celestialBodies.setMilkyWay(args.milkyWayIntensity);
            if (typeof args.meteorsEnabled === 'boolean') celestialBodies.setMeteors(args.meteorsEnabled);
            if (typeof args.auroraIntensity === 'number') celestialBodies.setAurora(args.auroraIntensity);
            return mcpResult({ ...celestialBodies.settings });
          },
        },
      ],
    }),

    // --- Vegetation Entity ---
    mcp.registerEntity('vegetation', {
      type: 'vegetation',
      description: 'First-principles opaque 3D botanical vegetation (arched grass carpets, coastal sea-oats, clustered wildflower drifts, rosette ferns, leafy shrubs) with traveling wind waves and avatar parting.',
      getState: () => (vegetation?.getStats ? { seed: vegetation.seed, ...vegetation.getStats() } : null),
      tools: [
        {
          name: 'vegetation_set_state',
          description: 'Toggle vegetation visibility, adjust instance density scale (0.1..1.0), scale traveling wind gust sway (0..3.0), or re-seed/rebuild placement on the terrain.',
          inputSchema: {
            type: 'object',
            properties: {
              visible: { type: 'boolean' },
              densityScale: { type: 'number', minimum: 0.1, maximum: 1.0 },
              windGustScale: { type: 'number', minimum: 0.0, maximum: 3.0 },
              seed: { type: 'integer', description: 'Optional seed to regenerate organic meadow/wildflower/shrub clustering.' },
              rebuild: { type: 'boolean', description: 'If true, resamples vegetation placement from the current terrain.' },
            },
          },
          async execute(args = {}) {
            if (!vegetation) return mcpResult({ error: 'vegetation unavailable' });
            if (typeof args.seed === 'number' || args.rebuild) {
              rebuildVegetation?.(typeof args.seed === 'number' ? args.seed : undefined);
            }
            if (typeof args.visible === 'boolean') vegetation.setVisible(args.visible);
            if (typeof args.densityScale === 'number') vegetation.setDensity(args.densityScale);
            if (typeof args.windGustScale === 'number') vegetation.setWindGust(args.windGustScale);
            return mcpResult({ seed: vegetation.seed, ...vegetation.getStats() });
          },
        },
      ],
    }),

    // --- Camera, Color, DOF, Filmic Compositing & AA Entity ---
    mcp.registerEntity('camera', {
      type: 'camera',
      description: 'Observer camera, tone mapping, exposure, FOV, depth of field, filmic compositing (bloom, vignette, grain), and MSAA.',
      getState: getCameraState,
      tools: [
        {
          name: 'camera_look_at',
          description: 'Position the camera at [x, y, z] focused on target [x, y, z], optionally setting FOV or depth of field.',
          inputSchema: {
            type: 'object',
            properties: {
              position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              fov: { type: 'number', minimum: 25, maximum: 95 },
              dofEnabled: { type: 'boolean' },
            },
            required: ['position', 'target'],
          },
          async execute({ position, target, fov, dofEnabled }) {
            const tgt = new THREE.Vector3(target[0], target[1], target[2]);
            player?.setFocusPoint?.(tgt);
            camera.position.set(position[0], position[1], position[2]);
            controls.target.copy(tgt);
            if (cameraState?.setState) {
              const patch = {};
              if (typeof fov === 'number') patch.fov = fov;
              if (typeof dofEnabled === 'boolean') patch.dofEnabled = dofEnabled;
              if (Object.keys(patch).length) cameraState.setState(patch);
            } else {
              if (typeof fov === 'number') {
                camera.fov = THREE.MathUtils.clamp(fov, 25, 95);
                camera.updateProjectionMatrix();
              }
              if (typeof dofEnabled === 'boolean') setDofEnabled?.(dofEnabled);
            }
            controls.update();
            return mcpResult(getCameraState());
          },
        },
        {
          name: 'camera_set_state',
          description: 'Configure camera tone mapping, exposure, FOV, depth of field, filmic compositing (grade, HDR bloom, vignette, film grain), MSAA samples, or recenter behind the avatar.',
          inputSchema: {
            type: 'object',
            properties: {
              toneMapping: { type: 'string', enum: ['none', 'linear', 'reinhard', 'cineon', 'aces', 'agx', 'neutral'] },
              exposure: { type: 'number', minimum: 0, maximum: 2 },
              fov: { type: 'number', minimum: 25, maximum: 95 },
              dofEnabled: { type: 'boolean' },
              dofAutoFocus: { type: 'boolean' },
              dofFocusDistance: { type: 'number', minimum: 1, maximum: 220 },
              dofFocusRange: { type: 'number', minimum: 2, maximum: 120 },
              dofBokehScale: { type: 'number', minimum: 0, maximum: 10 },
              dofFStop: { type: ['number', 'null'], minimum: 1.2, maximum: 22, description: 'Optional fixed f-stop override (or null to restore dynamic camera-driven aperture).' },
              filmicEnabled: { type: 'boolean' },
              bloomStrength: { type: 'number', minimum: 0, maximum: 0.6 },
              vignetteStrength: { type: 'number', minimum: 0, maximum: 0.45 },
              grainStrength: { type: 'number', minimum: 0, maximum: 0.03 },
              aaSamples: { type: 'integer', enum: [0, 2, 4, 8] },
              recenter: { type: 'boolean', description: 'If true, clears camera focus and recenters behind the player avatar.' },
            },
          },
          async execute(args = {}) {
            if (args.recenter) {
              if (!player?.clearFocus?.()) player?.recenterBehind?.();
            }
            if (cameraState?.setState) {
              cameraState.setState(args);
            }
            return mcpResult(getCameraState());
          },
        },
        {
          name: 'camera_preset',
          description: 'Second Life / Machinima smart camera framing relative to your avatar, any object/group ID, or a landmark (portrait, medium, full_body, over_shoulder, front_selfie, scenic_wide, overhead, orbit_object, or follow to resume chase camera).',
          inputSchema: {
            type: 'object',
            properties: {
              preset: {
                type: 'string',
                enum: ['portrait', 'medium', 'full_body', 'over_shoulder', 'front_selfie', 'scenic_wide', 'overhead', 'orbit_object', 'follow'],
              },
              targetId: { type: 'string', description: 'Optional object ID ("prim-1", "group-1", "block-1", "glb-1"), peer name, or landmark name for orbit_object.' },
              angleDeg: { type: 'number', minimum: -180, maximum: 180, description: 'Optional horizontal orbit offset in degrees.' },
              elevationDeg: { type: 'number', minimum: -45, maximum: 85, description: 'Optional vertical pitch angle in degrees.' },
              distanceScale: { type: 'number', minimum: 0.3, maximum: 4.0, description: 'Optional multiplier on framing distance (default 1.0).' },
              fov: { type: 'number', minimum: 25, maximum: 95 },
            },
            required: ['preset'],
          },
          async execute(args = {}) {
            if (args.preset === 'follow') {
              if (!player?.clearFocus?.()) player?.recenterBehind?.();
              if (typeof args.fov === 'number') cameraState?.setState?.({ fov: args.fov });
              return mcpResult({ preset: 'follow', ...getCameraState() });
            }
            const distScale = args.distanceScale ?? 1.0;
            let focus = new THREE.Vector3();
            let baseYaw = player?.yaw ?? 0;
            let dist = 3.2;
            let elevDeg = 12;
            let yawOffsetDeg = 180;
            let fov = args.fov;

            if (args.preset === 'orbit_object') {
              const resolved = resolveTargetPositionAndRadius(args.targetId);
              if (!resolved) throw new Error(`Target not found for orbit_object: ${args.targetId}`);
              focus.set(...resolved.center);
              dist = Math.max(2.6, resolved.radius * 2.4) * distScale;
              elevDeg = args.elevationDeg ?? 20;
              yawOffsetDeg = args.angleDeg ?? 35;
              fov = fov ?? 46;
            } else {
              const p = avatar?.group?.position ?? new THREE.Vector3();
              const s = player?.scale ?? 1.0;
              const configs = {
                portrait:      { lookY: 1.56, dist: 1.55, yawOff: 18,   elev: 4,  fov: 38 },
                medium:        { lookY: 1.32, dist: 2.55, yawOff: 28,   elev: 8,  fov: 42 },
                full_body:     { lookY: 0.96, dist: 3.75, yawOff: 32,   elev: 10, fov: 44 },
                front_selfie:  { lookY: 1.48, dist: 1.95, yawOff: -12,  elev: 6,  fov: 42 },
                over_shoulder: { lookY: 1.48, dist: 2.35, yawOff: 158,  elev: 10, fov: 46 },
                scenic_wide:   { lookY: 1.25, dist: 11.5, yawOff: 138,  elev: 18, fov: 50 },
                overhead:      { lookY: 1.0,  dist: 14.0, yawOff: 180,  elev: 68, fov: 48 },
              };
              const cfg = configs[args.preset] ?? configs.full_body;
              focus.set(p.x, p.y + cfg.lookY * s, p.z);
              dist = cfg.dist * s * distScale;
              yawOffsetDeg = args.angleDeg ?? cfg.yawOff;
              elevDeg = args.elevationDeg ?? cfg.elev;
              fov = fov ?? cfg.fov;
            }

            const worldAngle = baseYaw + THREE.MathUtils.degToRad(yawOffsetDeg);
            const elevRad = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(elevDeg, -45, 85));
            const horiz = Math.cos(elevRad) * dist;
            const camPos = new THREE.Vector3(
              focus.x + Math.cos(worldAngle) * horiz,
              focus.y + Math.sin(elevRad) * dist,
              focus.z - Math.sin(worldAngle) * horiz,
            );

            player?.setFocusPoint?.(focus);
            camera.position.copy(camPos);
            controls.target.copy(focus);
            if (typeof fov === 'number') cameraState?.setState?.({ fov });
            controls.update();
            return mcpResult({ preset: args.preset, ...getCameraState() });
          },
        },
        {
          name: 'camera_snapshot',
          description: 'Capture a live in-world snapshot of the current 3D view as a compressed JPEG/PNG data URL (optionally triggering a local file download).',
          inputSchema: {
            type: 'object',
            properties: {
              format: { type: 'string', enum: ['jpeg', 'png'], description: 'Image format (default "jpeg").' },
              quality: { type: 'number', minimum: 0.2, maximum: 1.0, description: 'JPEG quality 0.2..1.0 (default 0.82).' },
              maxWidth: { type: 'integer', minimum: 240, maximum: 1920, description: 'Max output width in pixels (default 960).' },
              download: { type: 'boolean', description: 'If true, triggers a browser file download of the snapshot.' },
              filename: { type: 'string', description: 'Optional filename stem when download is true.' },
            },
          },
          async execute({ format = 'jpeg', quality = 0.82, maxWidth = 960, download = false, filename = 'global-space-snapshot' } = {}) {
            const src = renderer?.domElement;
            if (!src || !src.width || !src.height) return mcpResult({ error: 'renderer canvas unavailable' });
            const scale = Math.min(1, maxWidth / src.width);
            const w = Math.max(1, Math.round(src.width * scale));
            const h = Math.max(1, Math.round(src.height * scale));
            const out = document.createElement('canvas');
            out.width = w;
            out.height = h;
            const ctx = out.getContext('2d');
            ctx.drawImage(src, 0, 0, w, h);
            const mime = format === 'png' ? 'image/png' : 'image/jpeg';
            const dataUrl = out.toDataURL(mime, quality);
            if (download) {
              const a = document.createElement('a');
              a.href = dataUrl;
              a.download = `${filename}.${format === 'png' ? 'png' : 'jpg'}`;
              a.click();
            }
            return mcpResult({
              width: w,
              height: h,
              mimeType: mime,
              byteLength: Math.round((dataUrl.length * 3) / 4),
              dataUrl,
              camera: getCameraState(),
            });
          },
        },
      ],
    }),

    // --- Player Locomotion, Flight & Space Altitude Entity ---
    mcp.registerEntity('player', {
      type: 'player',
      description: 'Player character position, facing direction, avatar height/eye level, velocity, walking/running/crouching/flying state, orbital outer-space ascent, and agent name.',
      getState: () => getPlayerStateSnapshot(),
      tools: [
        {
          name: 'player_get_state',
          description: 'Inspect player position, facing direction (forward/right vectors, yaw, compass), live avatar height & eye position, ground clearance, velocity, biome, flying/crouching/grounded flags, animation state, and optional world point at a relative [forward, up, right] offset.',
          inputSchema: {
            type: 'object',
            properties: {
              relativeOffset: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
                description: 'Optional [forward, up, right] offset in meters relative to the avatar feet & facing direction; returns exact relativeWorldPoint and relativeGroundY.',
              },
            },
          },
          async execute({ relativeOffset = null } = {}) {
            return mcpResult(getPlayerStateSnapshot(relativeOffset));
          },
        },
        {
          name: 'player_set_state',
          description: 'Teleport the player (to coordinates, a named landmark, or outer space y>=260), optionally auto-snapping to terrain ground, rotate yaw, toggle flight/crouch, set agent name, or recenter chase camera.',
          inputSchema: {
            type: 'object',
            properties: {
              position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World [x, y, z] feet position (set y >= 265 with flying:true for outer space).' },
              landmark: { type: 'string', description: 'Optional landmark name (e.g. "science_platform", "island_beach", "mountain_summit", "outer_space_orbit").' },
              snapToGround: { type: 'boolean', description: 'If true with position [x, y, z], automatically sets Y flush with the terrain surface.' },
              yaw: { type: 'number', description: 'Facing yaw in radians.' },
              flying: { type: 'boolean', description: 'Enable or disable free 3D flight / orbital zero-G hover.' },
              crouching: { type: 'boolean', description: 'Toggle crouching stance.' },
              agentName: { type: 'string', description: 'Operator / agent display name.' },
              recenterCamera: { type: 'boolean', description: 'If true, snaps chase camera cleanly behind the player.' },
            },
          },
          async execute(args = {}) {
            if (!player) return mcpResult({ error: 'player unavailable' });
            if (typeof args.agentName === 'string' && args.agentName.trim()) {
              player.agentName = args.agentName.trim();
              multiplayer?.setLocalName?.(player.agentName);
            }
            if (args.landmark) {
              const lm = findLandmark(args.landmark);
              if (!lm) throw new Error(`Landmark not found: ${args.landmark}`);
              teleportPlayerTo({
                position: lm.position,
                yaw: typeof args.yaw === 'number' ? args.yaw : lm.yaw,
                flying: typeof args.flying === 'boolean' ? args.flying : lm.flying,
              });
            } else {
              if (typeof args.flying === 'boolean') {
                player.flying = args.flying;
                if (args.flying) {
                  player.crouching = false;
                  player._vy = 0;
                }
              }
              if (typeof args.crouching === 'boolean' && !player.flying) {
                player.crouching = args.crouching;
              }
              if (typeof args.yaw === 'number') {
                player.yaw = args.yaw;
              }
              if (Array.isArray(args.position) && args.position.length === 3) {
                teleportPlayerTo({
                  position: args.position,
                  yaw: args.yaw,
                  flying: args.flying,
                  snapToGround: Boolean(args.snapToGround),
                });
              } else if (args.recenterCamera) {
                player.clearFocus?.();
                player.recenterBehind?.();
              }
            }
            const pos = avatar?.group?.position?.toArray() ?? [0, 0, 0];
            return mcpResult({
              agentName: player.agentName ?? null,
              position: pos,
              altitude: pos[1],
              biome: classifyBiome(pos[0], pos[1], pos[2]),
              yaw: player.yaw,
              flying: player.flying,
              crouching: player.crouching,
              spaceFactor: typeof getSpaceFactor === 'function' ? Number(getSpaceFactor().toFixed(3)) : 0,
            });
          },
        },
        {
          name: 'player_navigate',
          description: 'Second Life live autonomous movement: smoothly walk, run, sprint, or fly using real physics & animations to a coordinate, landmark, or object/avatar ID; turn to face a target/sun/moon; jump; or stop.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['move_to', 'face', 'jump', 'stop', 'status'], description: 'Navigation command (default "move_to").' },
              target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Destination world [x, y, z].' },
              landmark: { type: 'string', description: 'Named landmark destination (e.g. "science_platform", "island_beach", "outer_space_orbit").' },
              targetId: { type: 'string', description: 'Object ID ("prim-1", "group-1", "block-1", "glb-1") or peer name to approach or face.' },
              direction: { type: 'string', enum: ['sun', 'moon'], description: 'For action="face": turn smoothly toward the live Sun or Moon.' },
              speed: { type: 'string', enum: ['walk', 'run', 'sprint', 'fly'], description: 'Locomotion gait (default "walk").' },
              stopRadius: { type: 'number', minimum: 0.4, maximum: 25, description: 'Arrival radius in meters (default 1.5).' },
              timeout: { type: 'number', minimum: 1, maximum: 60, description: 'Max autopilot duration in seconds (default 20).' },
              wait: { type: 'boolean', description: 'If true, waits (up to 12s) for arrival before returning.' },
            },
          },
          async execute(args = {}) {
            if (!player) return mcpResult({ error: 'player unavailable' });
            const action = args.action ?? 'move_to';
            if (action === 'stop') {
              player.stopNavigation?.();
              return mcpResult({ stopped: true, navigation: player.getNavigationState?.() });
            }
            if (action === 'status') {
              return mcpResult({ navigation: player.getNavigationState?.(), position: avatar?.group?.position?.toArray() ?? [0, 0, 0] });
            }
            if (action === 'jump') {
              player.triggerJump?.();
              return mcpResult({ jumped: true });
            }
            if (action === 'face') {
              let pt = args.target;
              const p = avatar?.group?.position ?? new THREE.Vector3();
              if (args.direction === 'sun' && skyCtrl?.u?.sunPosition?.value) {
                const sd = skyCtrl.u.sunPosition.value;
                pt = [p.x + sd.x * 100, p.y + sd.y * 100, p.z + sd.z * 100];
              } else if (args.direction === 'moon' && celestialBodies?.getMoonDirection) {
                const md = celestialBodies.getMoonDirection(new THREE.Vector3());
                pt = [p.x + md.x * 100, p.y + md.y * 100, p.z + md.z * 100];
              } else if (args.landmark) {
                pt = findLandmark(args.landmark)?.position;
              } else if (args.targetId) {
                pt = resolveTargetPositionAndRadius(args.targetId)?.center;
              }
              if (!Array.isArray(pt) || pt.length !== 3) throw new Error('face requires target, landmark, targetId, or direction ("sun"|"moon")');
              const yaw = player.faceToward?.(pt, { instant: false });
              return mcpResult({ facing: pt, targetYaw: Number((yaw ?? 0).toFixed(3)), navigation: player.getNavigationState?.() });
            }

            let dest = args.target;
            let speed = args.speed ?? 'walk';
            if (args.landmark) {
              const lm = findLandmark(args.landmark);
              if (!lm) throw new Error(`Landmark not found: ${args.landmark}`);
              dest = lm.position;
              if (lm.flying && !args.speed) speed = 'fly';
            } else if (args.targetId) {
              const res = resolveTargetPositionAndRadius(args.targetId);
              if (!res) throw new Error(`Target not found: ${args.targetId}`);
              dest = res.center;
            }
            if (!Array.isArray(dest) || dest.length !== 3) {
              throw new Error('move_to requires target [x,y,z], landmark, or targetId');
            }
            if (activeEmote) applyEmotePose('reset');
            const nav = player.navigateTo({
              target: dest,
              speed,
              stopRadius: args.stopRadius ?? 1.5,
              timeout: args.timeout ?? 20,
            });
            if (args.wait) {
              const deadline = performance.now() + Math.min((args.timeout ?? 12) * 1000, 12000);
              while (performance.now() < deadline && player.getNavigationState?.().active) {
                await new Promise((r) => setTimeout(r, 120));
              }
            }
            const pos = avatar?.group?.position?.toArray().map((n) => Number(n.toFixed(2))) ?? [0, 0, 0];
            return mcpResult({
              position: pos,
              navigation: player.getNavigationState?.() ?? nav,
              arrived: !player.getNavigationState?.().active,
              flying: Boolean(player.flying),
            });
          },
        },
      ],
    }),

    // --- Avatar Customization Entity (Shape, Appearance, Clothing Layers, Attachments, Soft Physics, Expression) ---
    mcp.registerEntity('avatar', {
      type: 'avatar',
      description: 'Ruth2 avatar shape sliders & sex presets, skin/clothing PBR layers, 3D bone attachments (hair, glasses, boots, custom GLBs), soft-body physics, blinking, eye look-at, and lip-sync.',
      getState: () => {
        if (!avatar) return null;
        const layers = {};
        for (const r of ['upper', 'lower']) {
          layers[r] = (avatar.getClothingLayers?.(r) ?? []).map((l, i) => ({
            index: i,
            name: l.name || `${r} layer ${i + 1}`,
            visible: l.visible !== false,
          }));
        }
        return {
          metrics: getAvatarMetrics(),
          sliders: { ...(avatarState?.sliderState ?? {}) },
          clothingLayers: layers,
          attachments: (avatar.attachments?.entries ?? []).map((e) => ({
            id: e.id,
            name: e.name,
            boneName: e.boneName,
            visible: e.object?.visible !== false,
            offset: e.offset,
          })),
          softPhysics: {
            pecEnabled: Boolean(avatar.pecPhysics?.enabled),
            gluteEnabled: Boolean(avatar.glutePhysics?.enabled),
          },
          blinking: Boolean(avatar.blinker?.enabled),
          lookAt: avatar.getLookAt?.() ?? null,
          availablePresets: Object.keys(SEX_PRESETS),
          availableAttachmentPoints: ATTACHMENT_POINTS.map((p) => p.bone),
          availableBuiltinAttachments: BUILTIN_PRESETS.map((b) => b.id),
        };
      },
      tools: [
        {
          name: 'avatar_get_state',
          description: 'Inspect live avatar spatial metrics (height, standingHeight, eyeHeight, width/depth, facing forward/right/yaw/compass, position, ground clearance, velocity, world-space head/eyes/chest/hand landmarks, boundingBox, and optional [forward, up, right] relativeWorldPoint) plus shape sliders, clothing layers, 3D attachments, soft-body physics, blinking, and eye look-at.',
          inputSchema: {
            type: 'object',
            properties: {
              includeSliderCatalog: { type: 'boolean', description: 'If true, includes the full list of all supported Ruth2 shape slider IDs, labels, and groups.' },
              relativeOffset: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
                description: 'Optional [forward, up, right] offset in meters relative to the avatar feet & facing direction; returns exact relativeWorldPoint and relativeGroundY inside metrics.',
              },
            },
          },
          async execute({ includeSliderCatalog = false, relativeOffset = null } = {}) {
            if (!avatar) return mcpResult({ error: 'avatar unavailable' });
            const layers = {};
            for (const r of ['upper', 'lower']) {
              layers[r] = (avatar.getClothingLayers?.(r) ?? []).map((l, i) => ({
                index: i,
                name: l.name || `${r} layer ${i + 1}`,
                visible: l.visible !== false,
              }));
            }
            const out = {
              metrics: getAvatarMetrics(relativeOffset),
              sliders: { ...(avatarState?.sliderState ?? {}) },
              clothingLayers: layers,
              attachments: (avatar.attachments?.entries ?? []).map((e) => ({
                id: e.id,
                name: e.name,
                boneName: e.boneName,
                visible: e.object?.visible !== false,
                offset: e.offset,
              })),
              softPhysics: {
                pecEnabled: Boolean(avatar.pecPhysics?.enabled),
                gluteEnabled: Boolean(avatar.glutePhysics?.enabled),
              },
              blinking: Boolean(avatar.blinker?.enabled),
              lookAt: avatar.getLookAt?.() ?? null,
              availablePresets: Object.keys(SEX_PRESETS),
              availableAttachmentPoints: ATTACHMENT_POINTS.map((p) => p.bone),
              availableBuiltinAttachments: BUILTIN_PRESETS.map((b) => b.id),
            };
            if (includeSliderCatalog) {
              out.sliderCatalog = SLIDERS.map((s) => ({ id: s.id, label: s.label, group: s.group }));
            }
            return mcpResult(out);
          },
        },
        {
          name: 'avatar_set_shape',
          description: 'Apply an avatar body/face preset (female, male, reset), set any Ruth2 shape slider values (-1.5..1.5), or toggle soft-body physics.',
          inputSchema: {
            type: 'object',
            properties: {
              preset: { type: 'string', enum: ['female', 'male', 'reset'] },
              sliders: { type: 'object', additionalProperties: { type: 'number' }, description: 'Map of slider ID -> value (-1.5 to 1.5), e.g. { height: 0.1, waist: -0.25 }.' },
              softPhysicsEnabled: { type: 'boolean', description: 'Enable/disable chest & glute soft-body spring physics.' },
            },
          },
          async execute(args = {}) {
            if (!avatar) return mcpResult({ error: 'avatar unavailable' });
            if (args.preset === 'reset') {
              avatarState?.resetShape?.();
            } else if (args.preset && avatarState?.applyPreset) {
              avatarState.applyPreset(args.preset);
            }
            if (args.sliders && typeof args.sliders === 'object') {
              avatarState?.setSliders?.(args.sliders);
            }
            if (typeof args.softPhysicsEnabled === 'boolean') {
              if (avatar.pecPhysics) avatar.pecPhysics.enabled = args.softPhysicsEnabled;
              if (avatar.glutePhysics) avatar.glutePhysics.enabled = args.softPhysicsEnabled;
            }
            return mcpResult({
              sliders: { ...(avatarState?.sliderState ?? {}) },
              softPhysics: {
                pecEnabled: Boolean(avatar.pecPhysics?.enabled),
                gluteEnabled: Boolean(avatar.glutePhysics?.enabled),
              },
            });
          },
        },
        {
          name: 'avatar_set_appearance',
          description: 'Configure avatar PBR skin & clothing layers (toggle/add/remove/load texture URLs), global roughness/metalness, blinking, eye look-at, mouth visemes, or TTS speech.',
          inputSchema: {
            type: 'object',
            properties: {
              textured: { type: 'boolean' },
              roughness: { type: 'number', minimum: 0, maximum: 1 },
              metalness: { type: 'number', minimum: 0, maximum: 1 },
              skinMaps: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    region: { type: 'string', enum: ['face', 'upper', 'lower', 'eyes'] },
                    channel: { type: 'string', enum: ['albedo', 'normal', 'roughness', 'metallic', 'ao'] },
                    url: { type: ['string', 'null'], description: 'Image URL to load, or null to clear.' },
                  },
                  required: ['region', 'channel'],
                },
              },
              clothingLayers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    region: { type: 'string', enum: ['upper', 'lower'] },
                    action: { type: 'string', enum: ['toggle', 'add', 'remove', 'move', 'setMap'] },
                    index: { type: 'integer', minimum: 0 },
                    visible: { type: 'boolean' },
                    direction: { type: 'integer', enum: [-1, 1] },
                    channel: { type: 'string', enum: ['albedo', 'normal', 'roughness', 'metallic', 'ao'] },
                    url: { type: ['string', 'null'] },
                  },
                  required: ['region', 'action'],
                },
              },
              blinking: { type: 'boolean' },
              blinkNow: { type: 'boolean' },
              lookAt: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                },
              },
              mouth: {
                type: 'object',
                properties: {
                  open: { type: 'number', minimum: 0, maximum: 1 },
                  round: { type: 'number', minimum: 0, maximum: 1 },
                  wide: { type: 'number', minimum: 0, maximum: 1 },
                },
              },
              speakUrl: { type: ['string', 'null'], description: 'Audio URL to play with lip-sync, or null to stop speaking.' },
            },
          },
          async execute(args = {}) {
            if (!avatar) return mcpResult({ error: 'avatar unavailable' });
            if (typeof args.textured === 'boolean') avatar.setTextured?.(args.textured);
            if (typeof args.roughness === 'number') avatar.setGlobalRoughness?.(args.roughness);
            if (typeof args.metalness === 'number') avatar.setGlobalMetalness?.(args.metalness);
            if (Array.isArray(args.skinMaps)) {
              for (const item of args.skinMaps) {
                const img = item.url ? await loadImageFromUrl(item.url) : null;
                avatar.setSkinMap?.(item.region, item.channel, img);
              }
            }
            if (Array.isArray(args.clothingLayers)) {
              for (const op of args.clothingLayers) {
                if (op.action === 'add') {
                  avatar.addClothingLayer?.(op.region);
                } else if (op.action === 'remove' && typeof op.index === 'number') {
                  avatar.removeClothingLayer?.(op.region, op.index);
                } else if (op.action === 'move' && typeof op.index === 'number') {
                  avatar.moveClothingLayer?.(op.region, op.index, op.direction ?? -1);
                } else if (op.action === 'toggle' && typeof op.index === 'number') {
                  avatar.setLayerVisible?.(op.region, op.index, op.visible !== false);
                } else if (op.action === 'setMap' && typeof op.index === 'number' && op.channel) {
                  const img = op.url ? await loadImageFromUrl(op.url) : null;
                  avatar.setLayerMap?.(op.region, op.index, op.channel, img);
                }
              }
            }
            if (typeof args.blinking === 'boolean') avatar.setBlinking?.(args.blinking);
            if (args.blinkNow) avatar.blinkNow?.();
            if (args.lookAt) {
              const p = args.lookAt.position;
              avatar.setLookAt?.({
                enabled: args.lookAt.enabled,
                x: p?.[0], y: p?.[1], z: p?.[2],
              });
            }
            if (args.mouth) avatar.setMouth?.(args.mouth);
            if (args.speakUrl === null) avatar.stopSpeaking?.();
            else if (typeof args.speakUrl === 'string' && args.speakUrl) avatar.speak?.(args.speakUrl);

            const layers = {};
            for (const r of ['upper', 'lower']) {
              layers[r] = (avatar.getClothingLayers?.(r) ?? []).map((l, i) => ({
                index: i, name: l.name || `${r} layer ${i + 1}`, visible: l.visible !== false,
              }));
            }
            return mcpResult({
              clothingLayers: layers,
              blinking: Boolean(avatar.blinker?.enabled),
              lookAt: avatar.getLookAt?.() ?? null,
            });
          },
        },
        {
          name: 'avatar_manage_attachments',
          description: 'List, attach (by GLB/glTF URL or built-in preset), reposition/scale, toggle visibility, or detach 3D avatar bone attachments (hair, glasses, boots, accessories).',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['list', 'attach_url', 'attach_builtin', 'transform', 'visibility', 'remove', 'clear'] },
              id: { type: 'integer', description: 'Attachment id (from list).' },
              url: { type: 'string', description: 'GLB/glTF URL for attach_url.' },
              builtin: { type: 'string', enum: ['sword', 'shield', 'wings', 'hair'] },
              boneName: { type: 'string', description: 'Ruth2 bone name (e.g. mHead, mChest, mWristRight, mAnkleLeft).' },
              name: { type: 'string' },
              visible: { type: 'boolean' },
              offset: {
                type: 'object',
                properties: {
                  pos: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  rot: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  scale: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                },
              },
            },
            required: ['action'],
          },
          async execute(args = {}) {
            if (!avatar?.attachments) return mcpResult({ error: 'avatar attachments unavailable' });
            const att = avatar.attachments;
            if (args.action === 'attach_url') {
              if (!args.url || !args.boneName) throw new Error('attach_url requires url and boneName');
              const entry = await att.attachUrl(args.url, args.boneName, args.offset ?? {}, args.name ?? null);
              bindPBREnvironment?.(entry.object);
            } else if (args.action === 'attach_builtin') {
              const preset = BUILTIN_PRESETS.find((p) => p.id === args.builtin);
              if (!preset) throw new Error(`Unknown builtin attachment: ${args.builtin}`);
              const entry = att.attachBuiltin(args.name ?? preset.label, args.boneName ?? preset.bone, preset.factory, args.offset ?? preset.offset);
              bindPBREnvironment?.(entry.object);
            } else if (args.action === 'transform' && typeof args.id === 'number' && args.offset) {
              att.setOffset(args.id, args.offset);
            } else if (args.action === 'visibility' && typeof args.id === 'number') {
              const entry = att.entries.find((e) => e.id === args.id);
              if (entry?.object) entry.object.visible = args.visible !== false;
            } else if (args.action === 'remove' && typeof args.id === 'number') {
              att.remove(args.id);
            } else if (args.action === 'clear') {
              att.clear();
            }
            return mcpResult({
              attachments: att.entries.map((e) => ({
                id: e.id,
                name: e.name,
                boneName: e.boneName,
                visible: e.object?.visible !== false,
                offset: e.offset,
              })),
            });
          },
        },
        {
          name: 'avatar_emote',
          description: 'Perform an expressive Second Life avatar gesture or pose (wave, cheer, bow, shrug, think, sit, meditate, stargaze, or reset to resume normal locomotion).',
          inputSchema: {
            type: 'object',
            properties: {
              emote: { type: 'string', enum: EMOTE_NAMES },
              duration: { type: 'number', minimum: 0.5, maximum: 60, description: 'Optional duration in seconds before automatically returning to normal locomotion.' },
            },
            required: ['emote'],
          },
          async execute({ emote, duration = null } = {}) {
            return mcpResult(applyEmotePose(emote, duration));
          },
        },
      ],
    }),

    // --- Social Local Chat & Floating 3D Speech Bubbles Entity ---
    mcp.registerEntity('social', {
      type: 'social',
      description: 'Second Life local chat (say, whisper, shout, /me emote) with floating 3D frosted speech bubbles above avatars, lip-sync, chat history, and WebRTC P2P broadcast.',
      getState: () => ({
        messageCount: chatHistory.length,
        recentMessages: chatHistory.slice(-10),
        activeBubbles: [...speechBubbles.keys()],
      }),
      tools: [
        {
          name: 'social_chat',
          description: 'Speak in local chat (say, whisper, shout, or /me emote) spawning a floating 3D speech bubble above your avatar with lip-sync and P2P peer broadcast, or read recent chat history.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['say', 'whisper', 'shout', 'emote', 'history', 'clear_bubble'], description: 'Chat action (default "say").' },
              text: { type: 'string', description: 'Message text (for emote, written like "waves at the ocean").' },
              duration: { type: 'number', minimum: 1.5, maximum: 30, description: 'Floating bubble lifetime in seconds (default 6.5).' },
              limit: { type: 'integer', minimum: 1, maximum: 80, description: 'Number of messages to return for action="history" (default 20).' },
            },
          },
          async execute(args = {}) {
            const action = args.action ?? 'say';
            if (action === 'history') {
              const n = THREE.MathUtils.clamp(args.limit ?? 20, 1, 80);
              return mcpResult({ messages: chatHistory.slice(-n) });
            }
            if (action === 'clear_bubble') {
              showSpeechBubble('local', avatar?.group, { text: null });
              return mcpResult({ cleared: true });
            }
            const text = String(args.text ?? '').trim();
            if (!text) throw new Error(`${action} requires non-empty text`);
            const sender = player?.agentName || multiplayer?.localName || 'Explorer';
            const pos = avatar?.group?.position?.toArray().map((n) => Number(n.toFixed(2))) ?? [0, 0, 0];
            const entry = {
              id: crypto.randomUUID(),
              senderId: multiplayer?.localId ?? 'local',
              sender,
              channel: action,
              text,
              position: pos,
              timestamp: new Date().toISOString(),
              remote: false,
            };
            recordChat(entry);
            showSpeechBubble('local', avatar?.group, {
              sender, text, channel: action, duration: args.duration ?? 6.5,
            });
            if (action !== 'emote') {
              speakUntil = performance.now() / 1000 + THREE.MathUtils.clamp(text.length * 0.055, 0.9, 4.5);
            }
            multiplayer?.sendChat?.({
              text, channel: action, position: pos, msgId: entry.id, timestamp: entry.timestamp,
            });
            return mcpResult({ sent: entry, peerCount: multiplayer?.connectedCount ?? 0 });
          },
        },
      ],
    }),

    // --- World Building & Orbital Space-Station Construction Entity (Blocks + Imported GLB Models) ---
    (() => {
      let nextModelId = 1;
      let nextBlockId = 1;
      const _tmpPos = new THREE.Vector3();
      const _tmpQuat = new THREE.Quaternion();
      const _tmpScale = new THREE.Vector3();
      const _tmpEuler = new THREE.Euler();

      const ensureBlockId = (b) => {
        if (!b.mesh.userData.mcpId) b.mesh.userData.mcpId = `block-${nextBlockId++}`;
        return b.mesh.userData.mcpId;
      };
      const serializeBlock = (b) => {
        b.mesh.updateWorldMatrix(true, false);
        b.mesh.matrixWorld.decompose(_tmpPos, _tmpQuat, _tmpScale);
        _tmpEuler.setFromQuaternion(_tmpQuat, 'XYZ');
        const faces = b.mesh.userData.materialState?.faces ?? [];
        return {
          id: ensureBlockId(b),
          kind: 'block',
          worldPosition: _tmpPos.toArray().map((n) => Number(n.toFixed(3))),
          rotation: [_tmpEuler.x, _tmpEuler.y, _tmpEuler.z].map((n) => Number(n.toFixed(3))),
          scale: [b.mesh.scale.x, b.mesh.scale.z, b.mesh.scale.y].map((n) => Number(n.toFixed(3))),
          tint: faces[0]?.tint ?? '#ffffff',
          roughness: faces[0]?.values?.roughness ?? 1,
          metalness: faces[0]?.values?.metalness ?? 0,
        };
      };
      const serializeModel = (m) => ({
        id: m.id,
        kind: 'glb',
        name: m.name,
        url: m.url,
        worldPosition: m.object.position.toArray().map((n) => Number(n.toFixed(3))),
        rotation: [m.object.rotation.x, m.object.rotation.y, m.object.rotation.z].map((n) => Number(n.toFixed(3))),
        scale: m.object.scale.toArray().map((n) => Number(n.toFixed(3))),
        collidable: Boolean(m.collider),
      });
      const listObjects = () => {
        const primList = primitives?.list?.() ?? { primitives: [], groups: [] };
        return {
          blocks: (blocks?.blocks ?? []).map(serializeBlock),
          primitives: primList.primitives,
          groups: primList.groups,
          models: importedModels.map(serializeModel),
        };
      };

      const defaultAheadPosition = (dist = 4.0) => {
        const p = avatar?.group?.position ?? new THREE.Vector3();
        const yaw = player?.yaw ?? 0;
        return [
          Number((p.x + Math.cos(yaw) * dist).toFixed(3)),
          Number(p.y.toFixed(3)),
          Number((p.z - Math.sin(yaw) * dist).toFixed(3)),
        ];
      };

      const primitiveItemProperties = {
        shape: {
          type: 'string',
          enum: PRIMITIVE_SHAPES,
          description: 'Parametric primitive geometry: box, sphere, dome (upper cupola), cylinder, cone, torus (flat XZ ring unless vertical:true), capsule, ring (extruded flat disc or hollow deck), tube (3D CatmullRom spline pipe), wedge (walkable ramp rising along +Z), arch, or plane.',
        },
        name: { type: 'string', description: 'Optional display name.' },
        parentId: { type: 'string', description: 'Optional group ID (e.g. "group-1") so position/rotation/scale are local to that parent group.' },
        position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World [x, y, z] (or local to parentId / batch origin).' },
        rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Euler [rx, ry, rz] in radians.' },
        rotationDeg: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Euler [rx, ry, rz] in degrees (takes precedence over rotation).' },
        scale: {
          oneOf: [
            { type: 'number' },
            { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
          ],
          description: 'Uniform scale number or [sx, sy, sz] scale vector.',
        },
        size: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Shorthand [width, height, depth] for box/wedge/plane.' },
        width: { type: 'number', minimum: 0.01 },
        height: { type: 'number', minimum: 0.01 },
        depth: { type: 'number', minimum: 0.01 },
        radius: { type: 'number', minimum: 0.01 },
        radiusTop: { type: 'number', minimum: 0 },
        radiusBottom: { type: 'number', minimum: 0 },
        innerRadius: { type: 'number', minimum: 0, description: 'Hollow hole radius for ring decks.' },
        outerRadius: { type: 'number', minimum: 0.05, description: 'Outer radius for ring decks.' },
        thickness: { type: 'number', minimum: 0.02, description: 'Vertical deck thickness for ring.' },
        bevel: { type: 'boolean', description: 'Add chamfered bevel edge on extruded ring decks.' },
        tube: { type: 'number', minimum: 0.01, description: 'Tube cross-section radius for torus, arch, or tube.' },
        arc: { type: 'number', minimum: 0.1, maximum: 6.29, description: 'Sweep angle in radians for torus/arch.' },
        length: { type: 'number', minimum: 0.01, description: 'Shaft length for capsule.' },
        thetaLength: { type: 'number', minimum: 0.15, maximum: 3.15, description: 'Polar angle sweep for sphere/dome (default PI/2 for dome).' },
        points: {
          type: 'array',
          items: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
          minItems: 2,
          description: 'Control points [[x,y,z], ...] for shape="tube" 3D spline struts/cables.',
        },
        closed: { type: 'boolean', description: 'Close spline loop for shape="tube".' },
        segments: { type: 'integer', minimum: 3, maximum: 128 },
        vertical: { type: 'boolean', description: 'For torus: orient upright in XY plane instead of horizontal XZ.' },
        horizontal: { type: 'boolean', description: 'For plane: orient flat in XZ plane.' },
        openEnded: { type: 'boolean', description: 'For cylinder/cone: omit top & bottom caps.' },
        color: { type: 'string', description: 'Hex color string e.g. "#e8f0f6".' },
        roughness: { type: 'number', minimum: 0, maximum: 1 },
        metalness: { type: 'number', minimum: 0, maximum: 1 },
        emissive: { type: 'string', description: 'Emissive glow hex color e.g. "#4ef0ff".' },
        emissiveIntensity: { type: 'number', minimum: 0, maximum: 8, description: 'HDR glow intensity (triggers filmic bloom!).' },
        opacity: { type: 'number', minimum: 0, maximum: 1, description: 'Material opacity (< 1 enables transparent glass).' },
        wireframe: { type: 'boolean' },
        doubleSide: { type: 'boolean' },
        textureUrl: { type: 'string', description: 'Optional albedo image URL.' },
        repeatX: { type: 'number', minimum: 0.1, maximum: 64 },
        repeatY: { type: 'number', minimum: 0.1, maximum: 64 },
        collidable: { type: 'boolean', description: 'Build solid walkable Rapier trimesh collider (default true for opaque static primitives).' },
        snapToGround: { type: 'boolean', description: 'If true, automatically sets Y flush with the terrain height at [x, z].' },
        light: {
          oneOf: [
            { type: 'null' },
            {
              type: 'object',
              properties: {
                color: { type: 'string', description: 'PointLight hex color (defaults to primitive color).' },
                intensity: { type: 'number', minimum: 0, maximum: 60, description: 'Light intensity (default 4.0).' },
                distance: { type: 'number', minimum: 0.5, maximum: 160, description: 'Light falloff range in meters (default 18).' },
                decay: { type: 'number', minimum: 0, maximum: 4 },
              },
            },
          ],
          description: 'Attach a real dynamic PointLight to illuminate nearby surfaces (Second Life prim light!).',
        },
        hoverText: { type: ['string', 'null'], description: 'Floating 3D hover text label above the object (Second Life llSetText!). Pass null to clear.' },
        hoverTextColor: { type: 'string', description: 'Hex color for hoverText (default "#f0f7ff").' },
        hoverTextHeight: { type: 'number', description: 'Optional local Y offset for hoverText.' },
        spin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Continuous angular velocity [rx, ry, rz] rad/s.' },
        bob: {
          type: 'object',
          properties: {
            amplitude: { type: 'number', minimum: 0, maximum: 20 },
            speed: { type: 'number', minimum: 0, maximum: 20 },
          },
          description: 'Gentle vertical sinusoidal floating animation.',
        },
      };

      const applyBlockStyle = async (block, opts = {}) => {
        const faceIndices = typeof opts.faceIndex === 'number'
          ? [THREE.MathUtils.clamp(Math.round(opts.faceIndex), 0, 5)]
          : [0, 1, 2, 3, 4, 5];
        for (const fi of faceIndices) {
          const st = blocks.materialStateFor(block, fi);
          if (!st) continue;
          if (typeof opts.color === 'string') st.tint = opts.color;
          if (typeof opts.tint === 'string') st.tint = opts.tint;
          if (typeof opts.roughness === 'number') st.values.roughness = THREE.MathUtils.clamp(opts.roughness, 0, 1);
          if (typeof opts.metalness === 'number') st.values.metalness = THREE.MathUtils.clamp(opts.metalness, 0, 1);
          if (typeof opts.alpha === 'number') st.values.alpha = THREE.MathUtils.clamp(opts.alpha, 0, 1);
          if (typeof opts.normalIntensity === 'number') st.values.normalIntensity = opts.normalIntensity;
          if (typeof opts.repeatX === 'number') st.values.repeatX = opts.repeatX;
          if (typeof opts.repeatY === 'number') st.values.repeatY = opts.repeatY;
          if (opts.textureUrl) {
            const img = await loadImageFromUrl(opts.textureUrl);
            blocks.setMaterialTexture(block, fi, opts.textureChannel ?? 'map', opts.textureUrl, img);
          } else {
            blocks.applyMaterialState(block, fi);
          }
        }
        if (typeof opts.script === 'string') {
          block.mesh.userData.attachments = [{ name: 'script.js', type: 'text/javascript', content: opts.script }];
        }
      };

      return mcp.registerEntity('builder', {
        type: 'builder',
        description: 'Build parametric 3D primitives (box, sphere, dome, cylinder, cone, torus, capsule, ring, tube, wedge, arch, plane), hierarchical animated assemblies, solid blocks, and imported GLB/glTF 3D models anywhere on the island or floating in outer space (e.g. orbital space stations) with PBR, emissive glow, glass transparency, and Rapier collision.',
        getState: listObjects,
        tools: [
          {
            name: 'object_list',
            description: 'List all placed primitives, hierarchical groups, building blocks, and imported GLB/glTF world models with their IDs and world transforms.',
            inputSchema: { type: 'object', properties: {} },
            async execute() { return mcpResult(listObjects()); },
          },
          {
            name: 'object_create_primitive',
            description: 'Create a parametric 3D primitive (box, sphere, dome, cylinder, cone, torus, capsule, ring, tube, wedge, arch, plane) anywhere on the island or floating in outer space, with PBR/emissive/glass materials, optional spin/bob animation, parent group, and solid Rapier trimesh collision.',
            inputSchema: {
              type: 'object',
              properties: primitiveItemProperties,
              required: ['shape'],
            },
            async execute(args = {}) {
              if (!primitives) return mcpResult({ error: 'primitives unavailable' });
              const spec = { ...args };
              if (!spec.parentId && !Array.isArray(spec.position)) {
                spec.position = defaultAheadPosition(4.0);
              }
              if (spec.snapToGround && !spec.parentId && Array.isArray(spec.position) && terrain) {
                const gy = sampleTerrainHeightAt(terrain, spec.position[0], spec.position[2]);
                const halfH = spec.shape === 'dome' ? 0 : (spec.height ?? spec.size?.[1] ?? (spec.radius ? spec.radius * 2 : 1)) * 0.5;
                spec.position = [spec.position[0], Number((gy + halfH).toFixed(3)), spec.position[2]];
              }
              return mcpResult(await primitives.createPrimitive(spec));
            },
          },
          {
            name: 'object_create_batch',
            description: 'Build an entire multi-primitive 3D architectural assembly (e.g., orbital space station, dome observatory, pagoda, bridge, monument) in one atomic call under a shared parent group with local coordinates, optional group spin/bob animation, and Rapier colliders.',
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Assembly group name (e.g. "orbital-station").' },
                origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World [x, y, z] origin of the assembly. Defaults 6m ahead of player if omitted.' },
                snapToGround: { type: 'boolean', description: 'If true, automatically sets origin Y flush with the terrain surface at [x, z].' },
                hoverText: { type: ['string', 'null'], description: 'Floating 3D hover text above the entire assembly.' },
                hoverTextColor: { type: 'string' },
                hoverTextHeight: { type: 'number' },
                rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Group Euler [rx, ry, rz] radians.' },
                rotationDeg: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Group Euler [rx, ry, rz] degrees.' },
                scale: {
                  oneOf: [
                    { type: 'number' },
                    { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  ],
                },
                spin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Continuous group angular velocity [rx, ry, rz] rad/s.' },
                bob: {
                  type: 'object',
                  properties: {
                    amplitude: { type: 'number', minimum: 0, maximum: 20 },
                    speed: { type: 'number', minimum: 0, maximum: 20 },
                  },
                },
                items: {
                  type: 'array',
                  minItems: 1,
                  items: {
                    type: 'object',
                    properties: primitiveItemProperties,
                    required: ['shape'],
                  },
                  description: 'Array of child primitive specs positioned relative to origin.',
                },
              },
              required: ['items'],
            },
            async execute(args = {}) {
              if (!primitives) return mcpResult({ error: 'primitives unavailable' });
              let origin = Array.isArray(args.origin) && args.origin.length === 3
                ? [...args.origin]
                : defaultAheadPosition(6.0);
              if (args.snapToGround && terrain) {
                origin[1] = Number(sampleTerrainHeightAt(terrain, origin[0], origin[2]).toFixed(3));
              }
              return mcpResult(await primitives.createBatch({ ...args, origin }));
            },
          },
          {
            name: 'object_create_group',
            description: 'Create an empty hierarchical transform/animation group (returns "group-N") so individual object_create_primitive calls can attach via parentId and move/rotate/spin together.',
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World [x, y, z] group origin. Defaults 5m ahead of player if omitted.' },
                rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                rotationDeg: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                scale: {
                  oneOf: [
                    { type: 'number' },
                    { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  ],
                },
                spin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                bob: {
                  type: 'object',
                  properties: {
                    amplitude: { type: 'number', minimum: 0, maximum: 20 },
                    speed: { type: 'number', minimum: 0, maximum: 20 },
                  },
                },
              },
            },
            async execute(args = {}) {
              if (!primitives) return mcpResult({ error: 'primitives unavailable' });
              const position = Array.isArray(args.position) && args.position.length === 3
                ? args.position
                : defaultAheadPosition(5.0);
              const rec = primitives.createGroup({ ...args, position });
              return mcpResult(primitives.serializeGroup(rec));
            },
          },
          {
            name: 'object_create_block',
            description: 'Create a solid physics-collided block at world [x, y, z] (on terrain or floating in outer space!) with optional scale, rotation, PBR color/roughness/metalness/alpha, texture URL, or script.',
            inputSchema: {
              type: 'object',
              properties: {
                position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World [x, y, z] center/base position. Defaults 3m in front of player if omitted.' },
                scale: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Euler [rx, ry, rz] radians.' },
                color: { type: 'string', description: 'Hex color string e.g. "#d8e4ec".' },
                roughness: { type: 'number', minimum: 0, maximum: 1 },
                metalness: { type: 'number', minimum: 0, maximum: 1 },
                alpha: { type: 'number', minimum: 0, maximum: 1 },
                textureUrl: { type: 'string' },
                script: { type: 'string', description: 'Optional JS script string attached to the block.' },
              },
            },
            async execute(args = {}) {
              if (!blocks) return mcpResult({ error: 'blocks unavailable' });
              let pt;
              if (Array.isArray(args.position) && args.position.length === 3) {
                pt = new THREE.Vector3(args.position[0], args.position[1], args.position[2]);
              } else {
                const p = avatar?.group?.position ?? new THREE.Vector3();
                const yaw = player?.yaw ?? 0;
                pt = new THREE.Vector3(p.x + Math.cos(yaw) * 3.0, p.y, p.z - Math.sin(yaw) * 3.0);
              }
              const block = blocks.addAt(pt);
              if (Array.isArray(args.scale) && args.scale.length === 3) {
                // blocks.root is rotated -90° around X (local Z = world Y up): map world [sx, sy, sz] -> local (sx, sz, sy)
                block.mesh.scale.set(args.scale[0], args.scale[2], args.scale[1]);
              }
              if (Array.isArray(args.rotation) && args.rotation.length === 3) {
                block.mesh.rotation.set(args.rotation[0], args.rotation[1], args.rotation[2]);
              }
              blocks.syncPhysics(block);
              await applyBlockStyle(block, args);
              return mcpResult(serializeBlock(block));
            },
          },
          {
            name: 'object_update',
            description: 'Transform (move/rotate/scale), style PBR/emissive/glass materials, toggle visibility/collision/spin/bob, clone, delete, or clear placed primitives, groups, blocks, and imported GLB world objects.',
            inputSchema: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Object ID from object_list (e.g. "prim-1", "group-1", "block-1", or "glb-1").' },
                action: { type: 'string', enum: ['update', 'clone', 'delete', 'clear_all'] },
                name: { type: 'string' },
                position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                scale: {
                  oneOf: [
                    { type: 'number' },
                    { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  ],
                },
                rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                rotationDeg: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                faceIndex: { type: 'integer', minimum: 0, maximum: 5 },
                color: { type: 'string' },
                roughness: { type: 'number', minimum: 0, maximum: 1 },
                metalness: { type: 'number', minimum: 0, maximum: 1 },
                emissive: { type: 'string' },
                emissiveIntensity: { type: 'number', minimum: 0, maximum: 8 },
                opacity: { type: 'number', minimum: 0, maximum: 1 },
                alpha: { type: 'number', minimum: 0, maximum: 1 },
                wireframe: { type: 'boolean' },
                doubleSide: { type: 'boolean' },
                visible: { type: 'boolean' },
                collidable: { type: 'boolean' },
                light: {
                  oneOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      properties: {
                        color: { type: 'string' },
                        intensity: { type: 'number', minimum: 0, maximum: 60 },
                        distance: { type: 'number', minimum: 0.5, maximum: 160 },
                        decay: { type: 'number', minimum: 0, maximum: 4 },
                      },
                    },
                  ],
                },
                hoverText: { type: ['string', 'null'] },
                hoverTextColor: { type: 'string' },
                hoverTextHeight: { type: 'number' },
                spin: {
                  oneOf: [
                    { type: 'null' },
                    { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  ],
                },
                bob: {
                  oneOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      properties: {
                        amplitude: { type: 'number', minimum: 0, maximum: 20 },
                        speed: { type: 'number', minimum: 0, maximum: 20 },
                      },
                    },
                  ],
                },
                textureUrl: { type: ['string', 'null'] },
                script: { type: 'string' },
              },
            },
            async execute(args = {}) {
              const action = args.action ?? 'update';
              if (action === 'clear_all') {
                blocks?.clear?.();
                primitives?.clear?.();
                for (const m of importedModels) {
                  m.object.removeFromParent();
                  if (m.body && player?.world) player.world.removeRigidBody(m.body);
                }
                importedModels.length = 0;
                return mcpResult(listObjects());
              }
              if (primitives && typeof args.id === 'string' && (args.id.startsWith('prim-') || args.id.startsWith('group-'))) {
                const res = await primitives.updateObject(args.id, args);
                if (res) return mcpResult(res);
              }
              const block = blocks?.blocks?.find((b) => ensureBlockId(b) === args.id);
              if (block) {
                if (action === 'delete') {
                  blocks.remove(block);
                  return mcpResult({ deleted: args.id, ...listObjects() });
                }
                if (action === 'clone') {
                  const copy = blocks.cloneBlock(block);
                  if (Array.isArray(args.position) && args.position.length === 3) {
                    const lp = blocks.worldToLocalPoint(new THREE.Vector3(...args.position));
                    copy.mesh.position.copy(lp);
                    blocks.syncPhysics(copy);
                  }
                  return mcpResult(serializeBlock(copy));
                }
                if (Array.isArray(args.position) && args.position.length === 3) {
                  const lp = blocks.worldToLocalPoint(new THREE.Vector3(...args.position));
                  block.mesh.position.copy(lp);
                }
                if (Array.isArray(args.scale) && args.scale.length === 3) {
                  block.mesh.scale.set(args.scale[0], args.scale[2], args.scale[1]);
                } else if (typeof args.scale === 'number') {
                  block.mesh.scale.setScalar(args.scale);
                }
                if (Array.isArray(args.rotation) && args.rotation.length === 3) {
                  block.mesh.rotation.set(...args.rotation);
                }
                blocks.syncPhysics(block);
                await applyBlockStyle(block, args);
                return mcpResult(serializeBlock(block));
              }
              const mIdx = importedModels.findIndex((m) => m.id === args.id);
              if (mIdx >= 0) {
                const m = importedModels[mIdx];
                if (action === 'delete') {
                  m.object.removeFromParent();
                  if (m.body && player?.world) player.world.removeRigidBody(m.body);
                  importedModels.splice(mIdx, 1);
                  return mcpResult({ deleted: args.id, ...listObjects() });
                }
                if (Array.isArray(args.position) && args.position.length === 3) m.object.position.set(...args.position);
                if (Array.isArray(args.scale) && args.scale.length === 3) m.object.scale.set(...args.scale);
                else if (typeof args.scale === 'number') m.object.scale.setScalar(args.scale);
                if (Array.isArray(args.rotation) && args.rotation.length === 3) m.object.rotation.set(...args.rotation);
                if (m.body && player?.world) {
                  player.world.removeRigidBody(m.body);
                  const rebuilt = buildStaticTrimesh(m.object, player.world);
                  m.body = rebuilt.body; m.collider = rebuilt.collider;
                }
                return mcpResult(serializeModel(m));
              }
              return mcpResult({ error: `Object not found: ${args.id}` });
            },
          },
          {
            name: 'object_import_glb',
            description: 'Import any GLB/glTF 3D model URL into the world at [x, y, z] with optional scale, rotation, and solid Rapier trimesh collision.',
            inputSchema: {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'URL of the .glb or .gltf model.' },
                name: { type: 'string' },
                position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                scale: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                collidable: { type: 'boolean', description: 'If true (default), builds a solid Rapier trimesh collider.' },
              },
              required: ['url'],
            },
            async execute(args = {}) {
              if (!scene) return mcpResult({ error: 'scene unavailable' });
              const gltf = await _gltfLoader.loadAsync(args.url);
              const obj = gltf.scene;
              const id = `glb-${nextModelId++}`;
              const label = args.name ?? args.url.split('/').pop().replace(/\.[^.]+$/, '');
              obj.name = label;
              if (Array.isArray(args.position) && args.position.length === 3) {
                obj.position.set(...args.position);
              } else {
                const p = avatar?.group?.position ?? new THREE.Vector3();
                const yaw = player?.yaw ?? 0;
                obj.position.set(p.x + Math.cos(yaw) * 4.0, p.y, p.z - Math.sin(yaw) * 4.0);
              }
              if (Array.isArray(args.scale) && args.scale.length === 3) obj.scale.set(...args.scale);
              if (Array.isArray(args.rotation) && args.rotation.length === 3) obj.rotation.set(...args.rotation);
              scene.add(obj);
              bindPBREnvironment?.(obj);
              let body = null, collider = null;
              if (args.collidable !== false && player?.world) {
                const res = buildStaticTrimesh(obj, player.world);
                body = res.body; collider = res.collider;
              }
              const rec = { id, name: label, url: args.url, object: obj, body, collider };
              importedModels.push(rec);
              return mcpResult(serializeModel(rec));
            },
          },
        ],
      });
    })(),

    // --- Avatar Animation & Bone Posing Entity ---
    mcp.registerEntity('animation', {
      type: 'animation',
      description: 'Control avatar locomotion clips, playback speed/pause, load & play external BVH animations, or pose individual Ruth2 skeleton bones.',
      getState: () => ({
        currentClip: avatar?.clip?.name ?? null,
        paused: Boolean(avatar?.paused),
        speed: avatar?.timeScale ?? 1,
        locomotionClips: Object.keys(player?._clips ?? {}),
        boneCount: avatar ? listBones(avatar).length : 0,
      }),
      tools: [
        {
          name: 'animation_set_state',
          description: 'Play any locomotion clip, adjust speed/pause, load a BVH animation from URL or raw BVH text, pose individual bones by Euler radians, or resume normal locomotion.',
          inputSchema: {
            type: 'object',
            properties: {
              clip: { type: 'string', description: 'Built-in locomotion state key (stand, walk, run, sprint, crouchIdle, crouchWalk, jump, jumpLoop, jumpLand, hover).' },
              loop: { type: 'boolean' },
              fade: { type: 'number', minimum: 0, maximum: 2 },
              speed: { type: 'number', minimum: 0, maximum: 4 },
              paused: { type: 'boolean' },
              bvhUrl: { type: 'string', description: 'URL of a .bvh motion-capture file to retarget and play on the Ruth2 avatar.' },
              bvhText: { type: 'string', description: 'Raw BVH file text to parse, retarget, and play.' },
              bones: { type: 'object', additionalProperties: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, description: 'Direct bone Euler [rx, ry, rz] radians pose overrides (pauses clip playback).' },
              resumeLocomotion: { type: 'boolean', description: 'If true, resumes normal interactive player locomotion.' },
            },
          },
          async execute(args = {}) {
            if (!avatar) return mcpResult({ error: 'avatar unavailable' });
            if (args.resumeLocomotion) {
              player?.exitPose?.();
              avatar.setPaused(false);
              if (player) player.active = true;
            }
            if (typeof args.bvhUrl === 'string' && args.bvhUrl) {
              const parsed = await loadBVH(args.bvhUrl);
              const clip = retargetToRuth(parsed, avatar);
              player?.enterPose?.();
              avatar.crossFadeTo(clip, args.fade ?? 0.25, args.loop !== false);
            } else if (typeof args.bvhText === 'string' && args.bvhText) {
              const parsed = parseBVH(args.bvhText);
              const clip = retargetToRuth(parsed, avatar);
              player?.enterPose?.();
              avatar.crossFadeTo(clip, args.fade ?? 0.25, args.loop !== false);
            } else if (typeof args.clip === 'string' && player?._clips?.[args.clip]) {
              const clipObj = player._clips[args.clip];
              avatar.crossFadeTo(clipObj, args.fade ?? 0.22, args.loop !== false);
            }
            if (typeof args.speed === 'number') avatar.setSpeed(args.speed);
            if (typeof args.paused === 'boolean') avatar.setPaused(args.paused);
            if (args.bones && typeof args.bones === 'object') {
              avatar.setPaused(true);
              const euler = new THREE.Euler();
              const q = new THREE.Quaternion();
              for (const [boneName, rot] of Object.entries(args.bones)) {
                const bone = getCanonicalBone(avatar, boneName);
                if (!bone || !Array.isArray(rot) || rot.length !== 3) continue;
                euler.set(rot[0], rot[1], rot[2], 'XYZ');
                q.setFromEuler(euler);
                bone.quaternion.copy(q);
                syncBoneToAllParts(avatar, boneName);
              }
            }
            return mcpResult({
              currentClip: avatar.clip?.name ?? null,
              paused: Boolean(avatar.paused),
              speed: avatar.timeScale ?? 1,
              locomotionClips: Object.keys(player?._clips ?? {}),
            });
          },
        },
      ],
    }),

    // --- Serverless WebRTC Multiplayer Entity ---
    mcp.registerEntity('multiplayer', {
      type: 'multiplayer',
      description: 'Serverless copy-paste SDP WebRTC P2P multiplayer hosting, joining, peer listing, and disconnect.',
      getState: () => (multiplayer?.getState ? multiplayer.getState() : null),
      tools: [
        {
          name: 'multiplayer_get_state',
          description: 'Inspect local multiplayer ID, display name, host/guest/offline role, and connected peers.',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            return mcpResult(multiplayer?.getState ? multiplayer.getState() : { error: 'multiplayer unavailable' });
          },
        },
        {
          name: 'multiplayer_action',
          description: 'Host a P2P invite offer, join with a host offer, accept a guest answer, set display name, or disconnect.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['host_offer', 'join_offer', 'accept_answer', 'disconnect', 'set_name'] },
              signal: { type: 'string', description: 'Encoded mv1:... WebRTC offer (for join_offer) or answer (for accept_answer).' },
              name: { type: 'string', description: 'Display name (for set_name).' },
            },
            required: ['action'],
          },
          async execute(args = {}) {
            if (!multiplayer) return mcpResult({ error: 'multiplayer unavailable' });
            if (args.action === 'host_offer') {
              const offer = await multiplayer.createHostOffer();
              return mcpResult({ offer, ...multiplayer.getState() });
            }
            if (args.action === 'join_offer') {
              if (!args.signal) throw new Error('join_offer requires signal');
              const answer = await multiplayer.joinWithOffer(args.signal);
              return mcpResult({ answer, ...multiplayer.getState() });
            }
            if (args.action === 'accept_answer') {
              if (!args.signal) throw new Error('accept_answer requires signal');
              await multiplayer.acceptAnswer(args.signal);
              return mcpResult(multiplayer.getState());
            }
            if (args.action === 'set_name' && args.name) {
              multiplayer.setLocalName(args.name);
              if (player) player.agentName = args.name;
              return mcpResult(multiplayer.getState());
            }
            if (args.action === 'disconnect') {
              multiplayer.disconnect();
              return mcpResult(multiplayer.getState());
            }
            return mcpResult(multiplayer.getState());
          },
        },
      ],
    }),
  ]);

  if (typeof document !== 'undefined' && typeof document.modelContext?.waitForToolsUntil === 'function') {
    document.modelContext.waitForToolsUntil(registerPromise);
  }
  await registerPromise;

  console.log(`[WebMCP] Registered ${mcp.tools.size} tools across ${mcp.entities.size} entities (${mcp.getBackend()}).`);
  return mcp;
}
