/**
 * global-space-vegetation — First-Principles AAA 3D Botanical Vegetation Layer for Three.js WebGPU/TSL.
 *
 * Designed from first principles for WebGPU & WebGL2 performance and photorealism:
 *   - 100% opaque real 3D procedural botanical geometry (arched tapered grass
 *     clumps, cupped 3D wildflower bouquets, spiral-rosette fern fronds, sculpted
 *     shrubs/bushes/trees with spherical-baked canopy normals) — ZERO crossed
 *     billboard cards, ZERO alpha-test shimmer, ZERO transparent overdraw!
 *   - Traveling 2-layer Ghost-of-Tsushima wind gust waves + high-frequency leaf
 *     flutter + arc-length bend dip + traveling specular wind-sheen ripples.
 *   - Real-time avatar/player parting & trampling around `setInteractor(pos)`.
 *   - Physical backlit subsurface translucency (SSS) for golden-hour sunlight
 *     AND nocturnal moonlight, paired with root-to-soil AO & macro meadow hue
 *     harmony so vegetation grows seamlessly out of the terrain.
 *   - Smooth GPU vertex-shader distance LOD collapse (zero popping, ~8-10 draw
 *     calls for tens of thousands of lush 3D botanical instances).
 */

import * as THREE from 'three/webgpu';
import {
  uniform,
  attribute,
  instancedBufferAttribute,
  vec2,
  vec3,
  vec4,
  float,
  sin,
  cos,
  abs,
  pow,
  sqrt,
  mix,
  dot,
  normalize,
  length,
  saturate,
  smoothstep,
  oneMinus,
  max,
  positionLocal,
  positionWorld,
  normalWorldGeometry,
  cameraPosition,
  cameraViewMatrix,
} from 'three/tsl';
import { getBotanicalGeometry, BOTANICAL_BASE_HEIGHTS } from './botanicalGeometry.js';

const textureUrl = (file) => new URL(`./textures/${file}`, import.meta.url).href;

// Kept exported for 100% backward API compatibility.
export const DEFAULT_TEXTURE_URLS = Object.freeze({
  leaf: textureUrl('leaf-cluster.png'),
  branch: textureUrl('branch.png'),
  grass: textureUrl('grass-blades.png'),
  meadowGrass: textureUrl('meadow-grass.png'),
  dryGrass: textureUrl('dry-grass.png'),
  flower: textureUrl('flower-head.png'),
  flowerStem: textureUrl('flower-stems.png'),
  flowerWhite: textureUrl('flower-white.png'),
  flowerPurple: textureUrl('flower-purple.png'),
  pine: textureUrl('pine-needles.png'),
  fern: textureUrl('fern.png'),
  shrub: textureUrl('shrub.png'),
  shrubBase: textureUrl('shrub-base.png'),
  berries: textureUrl('berries.png'),
  autumn: textureUrl('autumn-leaves.png'),
  broadleaf: textureUrl('broadleaf-canopy.png'),
  bambooStalk: textureUrl('bamboo-stalks.png'),
  bambooLeaf: textureUrl('bamboo-leaves.png'),
});

// Species metadata (tuned to harmonize naturally with coastal meadow terrain).
export const VEGETATION_KINDS = Object.freeze({
  grass: {
    label: 'grass',
    category: 'ground',
    color: 0xd8e6c4,
    scale: [0.80, 1.38],
    windScale: 1.0,
    interactorScale: 1.0,
    cullRange: [24, 50],
    castShadow: false,
  },
  meadowGrass: {
    label: 'meadow grass',
    category: 'ground',
    color: 0xe0ebc8,
    scale: [0.85, 1.48],
    windScale: 1.15,
    interactorScale: 1.0,
    cullRange: [26, 54],
    castShadow: false,
  },
  dryGrass: {
    label: 'dry grass',
    category: 'ground',
    color: 0xf2e4bc,
    scale: [0.82, 1.42],
    windScale: 1.25,
    interactorScale: 1.0,
    cullRange: [28, 58],
    castShadow: false,
  },
  fern: {
    label: 'ferns',
    category: 'understory',
    color: 0xd0e4c8,
    scale: [0.80, 1.42],
    windScale: 0.72,
    interactorScale: 0.82,
    cullRange: [34, 66],
    castShadow: false,
  },
  flower: {
    label: 'flowers',
    category: 'flower',
    color: 0xdde8c8,
    accent: 0xdcb848,
    scale: [0.82, 1.25],
    windScale: 0.50,
    interactorScale: 1.0,
    cullRange: [10, 18],
    castShadow: false,
  },
  whiteFlower: {
    label: 'white flowers',
    category: 'flower',
    color: 0xdde8c8,
    accent: 0xbec4b6,
    scale: [0.80, 1.22],
    windScale: 0.50,
    interactorScale: 1.0,
    cullRange: [10, 18],
    castShadow: false,
  },
  purpleFlower: {
    label: 'purple flowers',
    category: 'flower',
    color: 0xd8e6c6,
    accent: 0x9078ce,
    scale: [0.78, 1.22],
    windScale: 0.48,
    interactorScale: 1.0,
    cullRange: [10, 18],
    castShadow: false,
  },
  bush: {
    label: 'bushes',
    category: 'shrub',
    color: 0xd8e4cc,
    scale: [0.85, 1.48],
    windScale: 0.28,
    interactorScale: 0.24,
    cullRange: [88, 145],
    castShadow: true,
  },
  shrub: {
    label: 'shrubs',
    category: 'shrub',
    color: 0xd4e2cc,
    scale: [0.80, 1.42],
    windScale: 0.26,
    interactorScale: 0.22,
    cullRange: [88, 145],
    castShadow: true,
  },
  berryBush: {
    label: 'berry bushes',
    category: 'shrub',
    color: 0xd6e2ca,
    accent: 0xd4382c,
    scale: [0.78, 1.32],
    windScale: 0.26,
    interactorScale: 0.22,
    cullRange: [88, 145],
    castShadow: true,
  },
  tree: {
    label: 'trees',
    category: 'tree',
    color: 0xdce6cc,
    trunk: 0x5c412a,
    scale: [0.92, 1.42],
    windScale: 0.16,
    interactorScale: 0.0,
    cullRange: [280, 380],
    castShadow: true,
  },
  broadleaf: {
    label: 'broadleaf trees',
    category: 'tree',
    color: 0xdce6cc,
    trunk: 0x5c412a,
    scale: [0.92, 1.45],
    windScale: 0.16,
    interactorScale: 0.0,
    cullRange: [280, 380],
    castShadow: true,
  },
  autumnTree: {
    label: 'autumn trees',
    category: 'tree',
    color: 0xf4e4d0,
    trunk: 0x543c28,
    scale: [0.88, 1.35],
    windScale: 0.16,
    interactorScale: 0.0,
    cullRange: [280, 380],
    castShadow: true,
  },
  pine: {
    label: 'pines',
    category: 'tree',
    color: 0xd2e0d4,
    trunk: 0x4f3825,
    scale: [1.0, 1.72],
    windScale: 0.14,
    interactorScale: 0.0,
    cullRange: [300, 400],
    castShadow: true,
  },
  bamboo: {
    label: 'bamboo',
    category: 'tree',
    color: 0xdce8c8,
    trunk: 0x6f9642,
    scale: [0.92, 1.40],
    windScale: 0.42,
    interactorScale: 0.15,
    cullRange: [240, 320],
    castShadow: true,
  },
});

export const DEFAULT_VEGETATION_OPTIONS = Object.freeze({
  seed: 42,
  textureUrls: DEFAULT_TEXTURE_URLS,
  alphaTest: 0.42,
  sunDirection: [0.35, 0.8, 0.45],
  windDirection: [1, 0.3],
  windSpeed: 0.08,
  material: {
    roughness: 0.96,
    metalness: 0,
    envMapIntensity: 0.06,
  },
  textureFiltering: 'cutout',
});

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function mulberry32(seed) {
  let s = seed >>> 0;
  return function random() {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fast 2D smooth ecological patch noise for natural meadow/wildflower/shrub clustering.
function hash2(ix, iz, seed) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iz | 0, 668265263) + Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noise2(x, z, seed = 17) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const u = fx * fx * (3 - 2 * fx);
  const v = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

function fbm2(x, z, seed = 17) {
  return noise2(x, z, seed) * 0.62
    + noise2(x * 2.07 + 13.4, z * 2.07 - 7.1, seed + 31) * 0.28
    + noise2(x * 4.19 - 5.2, z * 4.19 + 19.8, seed + 67) * 0.10;
}

function pointPosition(point, out) {
  if (point.position) return out.fromArray(point.position);
  return out.set(point.x ?? 0, point.y ?? 0, point.z ?? 0);
}

function vector2From(direction) {
  const v = Array.isArray(direction)
    ? new THREE.Vector2(direction[0] ?? 1, direction[1] ?? 0)
    : new THREE.Vector2(direction?.x ?? 1, direction?.y ?? 0);
  return v.lengthSq() > 1e-8 ? v.normalize() : v.set(1, 0);
}

function vector3From(direction) {
  const v = Array.isArray(direction)
    ? new THREE.Vector3(direction[0] ?? 0, direction[1] ?? 1, direction[2] ?? 0)
    : new THREE.Vector3(direction?.x ?? 0, direction?.y ?? 1, direction?.z ?? 0);
  return v.lengthSq() > 1e-8 ? v.normalize() : v.set(0, 1, 0);
}

function normalizePoint(point, index) {
  if (Array.isArray(point)) return { position: point, kind: 'grass', _index: index };
  return { kind: 'grass', ...point, _index: index };
}

function rangeValue(value, rng, fallback = 1) {
  if (Array.isArray(value)) return lerp(value[0], value[1], rng());
  return value ?? fallback;
}

function normalizeMix(kinds, mix) {
  if (mix?.length) return mix.map((item) => (typeof item === 'string' ? { kind: item } : item));
  return kinds.map((kind) => ({ kind, weight: 1 }));
}

function pickMixItem(mix, rng) {
  const total = mix.reduce((sum, item) => sum + Math.max(0, item.weight ?? 1), 0) || 1;
  let pick = rng() * total;
  for (const item of mix) {
    pick -= Math.max(0, item.weight ?? 1);
    if (pick <= 0) return item;
  }
  return mix[mix.length - 1];
}

function kindBaseHeight(kindName) {
  return BOTANICAL_BASE_HEIGHTS[kindName] ?? 0.6;
}

function jitterColor(base, rng, hueAmt = 0.024, satAmt = 0.09, lumAmt = 0.09) {
  const color = new THREE.Color(base);
  color.offsetHSL(
    (rng() - 0.5) * hueAmt,
    (rng() - 0.5) * satAmt,
    (rng() - 0.5) * lumAmt,
  );
  return color;
}

// ===========================================================================
// Unified AAA TSL Botanical Foliage Material (Opaque, Zero Alpha Overdraw!)
// ===========================================================================

function createBotanicalMaterial({
  uniforms,
  originAttr,
  windScale = 1.0,
  interactorScale = 1.0,
  cullStart = 100.0,
  cullEnd = 150.0,
  doubleSided = true,
  isThinFoliage = true,
  materialOptions,
}) {
  // MeshPhysicalNodeMaterial with specularIntensity = 0 completely disables Fresnel/GGX
  // specular reflection lobes — eliminating 100% of grazing-angle HDRI/sun white firefly
  // sparks on thin swaying foliage triangles!
  const material = new THREE.MeshPhysicalNodeMaterial({
    color: 0xffffff,
    vertexColors: true,
    transparent: false,
    depthWrite: true,
    depthTest: true,
    roughness: materialOptions.roughness ?? 0.96,
    metalness: 0.0,
    specularIntensity: 0.0,
    ior: 1.0,
    envMapIntensity: materialOptions.envMapIntensity ?? 0.06,
    side: doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  });

  const aOrigin = instancedBufferAttribute(originAttr, 'vec3');
  const aBot = attribute('aBotanical', 'vec4');
  const heightFrac = aBot.x;   // 0 at roots -> 1 at tips
  const flutterMask = aBot.y;  // high-frequency tip/leaf shimmer weight
  const sssWeight = aBot.z;    // backlit subsurface translucency weight
  const tintMask = aBot.w;     // 1 = modulate by macro meadow palette, 0 = pure petal/bark/berry

  // InstancedMesh transforms positionLocal to world/group space BEFORE material.positionNode.
  const relPos = positionLocal.sub(aOrigin);

  // Smooth GPU distance LOD collapse + calm distance falloff:
  // Never shrink blade X/Z width into sub-pixel needles! Instead, slightly widen
  // blades in the midrange so they stay >= 1.5px wide, sink ONLY height Y into the
  // turf as they approach cullEnd, and cleanly drop culled clumps below ground so
  // zero degenerate micro-triangles Z-fight on the terrain surface!
  const camDist = length(aOrigin.sub(cameraPosition));
  const distScale = oneMinus(smoothstep(float(cullStart), float(cullEnd), camDist));
  const farCalm = smoothstep(float(10.0), float(30.0), camDist);
  const xzWidthBoost = isThinFoliage ? mix(float(1.0), float(1.38), farCalm) : float(1.0);
  const isCulled = oneMinus(smoothstep(float(0.005), float(0.04), distScale));
  const scaledRel = vec3(
    relPos.x.mul(xzWidthBoost),
    relPos.y.mul(distScale).sub(isCulled.mul(2.5)),
    relPos.z.mul(xzWidthBoost),
  );

  // --- Traveling 2-Layer Ghost-of-Tsushima Wind Gust Waves ---
  const windDir = normalize(uniforms.uWindDirection);
  const windCross = vec2(windDir.y.negate(), windDir.x);
  // Map SkyEditor wind speed (0..0.15, default 0.08) to lively physical breeze amplitude.
  const gustStrength = uniforms.uWindSpeed.mul(uniforms.uWindGustScale).mul(4.8);
  const gustSpeed = float(1.35).add(uniforms.uWindSpeed.mul(16.0));

  const windProj = dot(aOrigin.xz, windDir);
  const crossProj = dot(aOrigin.xz, windCross);
  const waveA = sin(windProj.mul(0.088).sub(uniforms.uTime.mul(gustSpeed)).add(sin(crossProj.mul(0.055)).mul(1.35)));
  const waveB = sin(windProj.mul(0.19).sub(uniforms.uTime.mul(gustSpeed.mul(1.52))).add(crossProj.mul(0.095)));
  const gustWave = waveA.mul(0.64).add(waveB.mul(0.36)); // [-1, 1]

  const localPhase = aOrigin.x.mul(1.73).add(aOrigin.z.mul(2.19));
  // Damp rapid high-freq tip flutter AND calm broad gust amplitude with distance
  // so midrange blades glide smoothly instead of strobing across pixel columns.
  const tipFlutter = sin(uniforms.uTime.mul(4.6).add(localPhase)).mul(0.18).mul(flutterMask).mul(oneMinus(farCalm));
  const distWindCalm = mix(float(1.0), float(0.28), farCalm);

  // Use NaN-safe polynomial powers (never pow(0, y), which is undefined in GLSL ES 3.00!)
  const safeH = saturate(heightFrac);
  const hBend = safeH.mul(sqrt(max(safeH, 0.0001)));
  const bendWeight = hBend.mul(gustStrength).mul(float(windScale)).mul(distScale).mul(distWindCalm);
  const forwardBend = float(0.24).add(gustWave.mul(0.5).add(0.5).mul(0.82)).add(tipFlutter);
  const bendMag = forwardBend.mul(bendWeight);
  const lateralMag = tipFlutter.mul(bendWeight).mul(0.60);
  const swayXZ = windDir.mul(bendMag).add(windCross.mul(lateralMag));
  // Arc-length conservation: blades dip naturally downward as they arch in strong gusts.
  const dipY = bendMag.mul(bendMag).mul(-0.24);

  // --- Real-Time Avatar / Player Parting & Trampling ---
  const toPlant = aOrigin.xz.sub(uniforms.uInteractorPos.xz);
  const dInter = sqrt(max(dot(toPlant, toPlant), 0.0004));
  const vClear = oneMinus(smoothstep(0.65, 2.2, abs(aOrigin.y.sub(uniforms.uInteractorPos.y))));
  const pushMask = oneMinus(smoothstep(0.18, 1.42, dInter))
    .mul(vClear)
    .mul(safeH)
    .mul(float(interactorScale))
    .mul(distScale);
  const pushDir = toPlant.div(dInter);
  const pushXZ = pushDir.mul(pushMask.mul(0.68));
  const pushY = pushMask.mul(-0.32);

  material.positionNode = aOrigin
    .add(scaledRel)
    .add(vec3(swayXZ.x.add(pushXZ.x), dipY.add(pushY), swayXZ.y.add(pushXZ.y)));

  // --- Fragment Stage: Ground-Harmonized Meadow Shading + Root AO + SSS ---
  const vColor = attribute('color', 'vec3');

  // Organic world-space macro meadow color patches (lush emerald <-> warm sunlit coastal olive)
  // so hillsides flow in natural painterly sweeps that match the terrain turf!
  const macroA = sin(aOrigin.x.mul(0.055).add(cos(aOrigin.z.mul(0.048)).mul(1.4))).mul(0.5).add(0.5);
  const macroB = cos(aOrigin.z.mul(0.082).sub(sin(aOrigin.x.mul(0.064)).mul(1.2))).mul(0.5).add(0.5);
  const meadowPatch = macroA.mul(0.62).add(macroB.mul(0.38));
  const coolEmerald = vec3(0.84, 0.96, 0.78);
  const warmSunlit = vec3(1.16, 1.08, 0.82);
  const macroTint = mix(vec3(1.0, 1.0, 1.0), mix(coolEmerald, warmSunlit, meadowPatch), tintMask.mul(0.50));

  // Soft root-to-soil ambient occlusion anchors every clump into the ground without turning dark!
  // Gently lift root AO at midrange distances to prevent harsh dark-on-light temporal aliasing.
  const nearRootAO = mix(float(0.68), float(1.0), smoothstep(0.0, 0.52, heightFrac));
  const rootAO = mix(nearRootAO, float(0.92), farCalm.mul(0.65));

  // Subtle traveling wind-sheen highlight sweeping across bowing grass hills.
  const sunDir = normalize(uniforms.uSunDirection);
  const daylight = smoothstep(-0.06, 0.22, sunDir.y);
  const sunset = smoothstep(-0.05, 0.08, sunDir.y).mul(oneMinus(smoothstep(0.08, 0.34, sunDir.y)));
  const windSheen = gustWave.mul(0.5).add(0.5)
    .mul(heightFrac)
    .mul(saturate(gustStrength.mul(1.6)))
    .mul(daylight)
    .mul(oneMinus(farCalm))
    .mul(0.14)
    .mul(tintMask);

  // Stable upward-biased foliage normal using normalWorldGeometry (NaN-safe even on
  // degenerate/grazing triangles; eliminates DoubleSide face-flip strobing).
  const upBias = mix(float(0.78), float(0.96), farCalm);
  const safeGeoN = normalWorldGeometry.greaterThanEqual(vec3(-2.0)).select(normalWorldGeometry, vec3(0.0, 1.0, 0.0));
  const stableWorldNormal = normalize(mix(safeGeoN, vec3(0.0, 1.0, 0.0), upBias).add(vec3(0.0, 0.001, 0.0)));
  const wrapNdotL = saturate(dot(stableWorldNormal, sunDir).mul(0.5).add(0.5));
  const foliageLift = mix(float(0.86), float(1.12), wrapNdotL);
  material.normalNode = normalize(cameraViewMatrix.mul(vec4(stableWorldNormal, 0.0)).xyz);

  // CRITICAL: Bypass indoor studio HDRI softboxes (scene.environment) on outdoor
  // foliage! Three.js WebGPURenderer ignores envMapIntensity on equirectangular
  // HDRIs, causing blazing white studio softbox fireflies on swaying blades/flowers.
  // Replace with smooth physical outdoor sky-ground hemisphere ambient below.
  material.envNode = vec3(0.0);

  // Anti-sparkle flower/berry distance harmony:
  // Bright flower petals & berries (tintMask == 0, sssWeight > 0) stay vivid up close
  // (< 5.5m), then smoothly soften into muted meadow green before they ever shrink
  // sub-pixel (6..14m) — completely eliminating 1-frame white flower spark flickers!
  const isAccent = oneMinus(tintMask).mul(smoothstep(float(0.1), float(0.3), sssWeight));
  const accentFade = smoothstep(float(5.5), float(13.5), camDist);
  const meadowHarmonyColor = vec3(0.22, 0.32, 0.13);
  const baseAlbedo = vColor.mul(macroTint).mul(rootAO).mul(foliageLift).add(vec3(0.10, 0.14, 0.04).mul(windSheen));
  const finalColor = mix(baseAlbedo, meadowHarmonyColor.mul(foliageLift), isAccent.mul(accentFade));
  material.colorNode = finalColor;

  // Matte botanical foliage roughness
  const nearRough = mix(float(0.96), float(0.92), safeH.mul(sssWeight));
  material.roughnessNode = mix(nearRough, float(0.99), max(farCalm, isAccent.mul(accentFade)));

  // Smooth physical outdoor sky-ground hemisphere fill (replaces studio HDRI with
  // zero white softbox hotspots!) + backlit subsurface translucency.
  const skyFillColor = mix(vec3(0.04, 0.06, 0.12), vec3(0.26, 0.34, 0.44), daylight);
  const groundFillColor = mix(vec3(0.02, 0.03, 0.04), vec3(0.14, 0.18, 0.09), daylight);
  const hemiWeight = stableWorldNormal.y.mul(0.5).add(0.5);
  const outdoorAmbient = finalColor.mul(mix(groundFillColor, skyFillColor, hemiWeight)).mul(rootAO);

  // --- Physical Backlit Subsurface Translucency (Sun + Sunset + Moonlight!) ---
  // Uses NaN-safe cubic multiply (never pow(0, y)!) and fades early on petals.
  const sssDistFade = oneMinus(farCalm).mul(oneMinus(isAccent.mul(accentFade)));
  const viewVec = cameraPosition.sub(positionWorld);
  const V = viewVec.div(sqrt(max(dot(viewVec, viewVec), 0.0001)));
  const sunBackBase = saturate(dot(V, sunDir.negate()));
  const sunBack = sunBackBase.mul(sunBackBase).mul(sunBackBase);
  const sunRim = saturate(dot(V, sunDir.negate()).mul(0.5).add(0.5)).mul(0.18);
  const sssSunHue = mix(vec3(0.30, 0.50, 0.10), vec3(0.82, 0.40, 0.10), sunset);
  const sunTrans = sssSunHue
    .mul(sunBack.mul(0.65).add(sunRim))
    .mul(sssWeight)
    .mul(safeH)
    .mul(daylight)
    .mul(sssDistFade)
    .mul(0.24);

  // Nocturnal moonlit silver-blue rim translucency!
  const moonDir = normalize(uniforms.uMoonDirection);
  const moonBackBase = saturate(dot(V, moonDir.negate()));
  const moonBack = moonBackBase.mul(moonBackBase).mul(moonBackBase);
  const moonTrans = vec3(0.22, 0.34, 0.56)
    .mul(moonBack.mul(0.60).add(0.10))
    .mul(sssWeight)
    .mul(safeH)
    .mul(uniforms.uMoonIntensity)
    .mul(oneMinus(daylight))
    .mul(sssDistFade)
    .mul(0.18);

  material.emissiveNode = outdoorAmbient.add(sunTrans.add(moonTrans).mul(rootAO));

  material.userData.windScale = windScale;
  material.userData.uniforms = uniforms;
  return material;
}

// ===========================================================================
// Organic Ecological Point Generators (100% Backward Compatible!)
// ===========================================================================

export function createVegetationPoints({
  count = 100,
  area = 100,
  seed = 42,
  kinds = ['grass'],
  mix = null,
  sample = null,
} = {}) {
  const rng = mulberry32(seed | 0);
  const half = area / 2;
  const points = [];
  const normalizedMix = normalizeMix(kinds, mix);
  for (let i = 0; i < count; i += 1) {
    const x = (rng() * 2 - 1) * half;
    const z = (rng() * 2 - 1) * half;
    const mixItem = pickMixItem(normalizedMix, rng);
    if (rng() > (mixItem.density ?? 1)) continue;
    const sampled = sample?.(x, z, i, mixItem) ?? {};
    if (sampled.kind === null || sampled.kind === false) continue;
    const kind = sampled.kind ?? mixItem.kind ?? 'grass';
    const height = sampled.height ?? (mixItem.height != null ? rangeValue(mixItem.height, rng, 1) : undefined);
    const width = sampled.width ?? (mixItem.width != null ? rangeValue(mixItem.width, rng, 1) : undefined);
    const uniformScale = sampled.scale ?? rangeValue(mixItem.scale, rng, lerp(0.85, 1.25, rng()));
    const lean = rangeValue(sampled.lean ?? mixItem.lean, rng, 0);
    points.push({
      x,
      y: sampled.y ?? 0,
      z,
      kind,
      scale: uniformScale,
      height,
      width,
      rotation: sampled.rotation ?? rng() * Math.PI * 2,
      leanX: sampled.leanX ?? (rng() - 0.5) * lean,
      leanZ: sampled.leanZ ?? (rng() - 0.5) * lean,
      color: sampled.color ?? mixItem.color,
    });
  }
  return points;
}

/**
 * Ecologically clustered heightmap vegetation placement:
 *   - Groups wildflowers into natural organic meadow drifts (no salt-and-pepper confetti!).
 *   - Clusters ferns and shrubs in organic pockets and sheltered terrain hollows.
 *   - Carpets sunlit meadows with dense, flowing grass sweeps & natural height variation.
 *   - Aligns tufts softly (~35%) with the local terrain slope so roots sit flush on hillsides.
 */
export function createVegetationPointsFromHeightMap({
  heightMap,
  samples,
  regionSize,
  count = 1000,
  seed = 42,
  kinds = ['grass', 'flower', 'bush', 'tree'],
  mix = null,
  filter = null,
} = {}) {
  if (!heightMap || !samples || !regionSize) {
    throw new Error('global-space-vegetation: heightMap, samples, and regionSize are required');
  }
  const half = regionSize / 2;
  const maxIdx = samples - 1;
  const step = regionSize / maxIdx;

  const sampleHeight = (x, z) => {
    const fx = clamp(((x + half) / regionSize) * maxIdx, 0, maxIdx);
    const fz = clamp(((z + half) / regionSize) * maxIdx, 0, maxIdx);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(maxIdx, x0 + 1);
    const z1 = Math.min(maxIdx, z0 + 1);
    const tx = fx - x0;
    const tz = fz - z0;
    const h00 = heightMap[z0 * samples + x0];
    const h10 = heightMap[z0 * samples + x1];
    const h01 = heightMap[z1 * samples + x0];
    const h11 = heightMap[z1 * samples + x1];
    return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), tz);
  };

  const rngPatch = mulberry32((seed | 0) ^ 0x51a9c3d7);

  return createVegetationPoints({
    count,
    area: regionSize,
    seed,
    kinds,
    mix,
    sample: (x, z, index, mixItem) => {
      const y = sampleHeight(x, z);
      if (filter?.({ x, y, z, index, mixItem }) === false) return { kind: null, y };

      const kindName = mixItem?.kind ?? 'grass';
      const meta = VEGETATION_KINDS[kindName];
      const cat = meta?.category ?? 'ground';

      // Ecological spatial patch clustering (organic wildflower drifts & dense lush meadows!)
      if (cat === 'flower') {
        const seedOff = kindName === 'whiteFlower' ? 73 : kindName === 'purpleFlower' ? 137 : 29;
        const drift = fbm2(x * 0.085, z * 0.085, seed + seedOff);
        if (drift < 0.50 || rngPatch() > (drift - 0.44) * 2.4) return { kind: null, y };
      } else if (cat === 'shrub') {
        const grove = fbm2(x * 0.055, z * 0.055, seed + 211);
        if (grove < 0.48 || rngPatch() > (grove - 0.40) * 2.0) return { kind: null, y };
      } else if (cat === 'understory') {
        const fernPatch = fbm2(x * 0.075, z * 0.075, seed + 307);
        if (fernPatch < 0.44 || rngPatch() > (fernPatch - 0.36) * 2.0) return { kind: null, y };
      } else if (cat === 'ground') {
        const turf = fbm2(x * 0.045, z * 0.045, seed + 17);
        if (turf < 0.20 && rngPatch() > 0.45) return { kind: null, y };
      }

      // Compute local terrain gradient so tufts lean subtly with hillside slopes
      const dx = (sampleHeight(x + step, z) - sampleHeight(x - step, z)) / (step * 2);
      const dz = (sampleHeight(x, z + step) - sampleHeight(x, z - step)) / (step * 2);
      const slopeAlign = cat === 'tree' ? 0.08 : 0.32;
      const leanX = clamp(dz * slopeAlign, -0.35, 0.35);
      const leanZ = clamp(-dx * slopeAlign, -0.35, 0.35);

      return { y, leanX, leanZ };
    },
  }).filter((point) => point.kind);
}

// ===========================================================================
// VegetationLayer Class (100% Backward Compatible + New AAA Controls!)
// ===========================================================================

export class VegetationLayer {
  constructor({
    scene = null,
    points = [],
    kinds = VEGETATION_KINDS,
    textureUrls = DEFAULT_TEXTURE_URLS,
    textures = null,
    seed = DEFAULT_VEGETATION_OPTIONS.seed,
    alphaTest = DEFAULT_VEGETATION_OPTIONS.alphaTest,
    sunDirection = DEFAULT_VEGETATION_OPTIONS.sunDirection,
    windDirection = DEFAULT_VEGETATION_OPTIONS.windDirection,
    windSpeed = DEFAULT_VEGETATION_OPTIONS.windSpeed,
    windStrength = null,
    material = DEFAULT_VEGETATION_OPTIONS.material,
    textureFiltering = DEFAULT_VEGETATION_OPTIONS.textureFiltering,
    onMesh = null,
  } = {}) {
    this.scene = scene;
    this.points = points.map(normalizePoint);
    this.kinds = kinds;
    this.textureUrls = { ...DEFAULT_TEXTURE_URLS, ...textureUrls };
    this.textures = textures;
    this.seed = seed;
    this.alphaTest = alphaTest;
    this.sunDirection = vector3From(sunDirection);
    this.windDirection = vector2From(windDirection);
    this.windSpeed = Math.max(0, windStrength ?? windSpeed);
    this.windGustScale = 1.0;
    this.densityScale = 1.0;
    this.materialOptions = { ...DEFAULT_VEGETATION_OPTIONS.material, ...material };
    this.textureFiltering = textureFiltering;
    this.onMesh = onMesh;
    this.group = new THREE.Group();
    this.group.name = 'vegetation';
    this._uniforms = {
      uTime: uniform(0),
      uWindDirection: uniform(this.windDirection.clone()),
      uWindSpeed: uniform(this.windSpeed),
      uWindGustScale: uniform(this.windGustScale),
      uSunDirection: uniform(this.sunDirection.clone()),
      uMoonDirection: uniform(new THREE.Vector3(-0.35, 0.45, -0.82).normalize()),
      uMoonIntensity: uniform(0.75),
      uInteractorPos: uniform(new THREE.Vector3(0, -9999, 0)),
    };
    this._meshes = [];
    this._materials = [];
    this._geometries = [];
    this._ready = false;
  }

  setVisible(visible) {
    this.group.visible = Boolean(visible);
    return this;
  }

  setPoints(points) {
    this.points = points.map(normalizePoint);
    if (this._ready) this.rebuild();
    return this;
  }

  addPoints(points) {
    const start = this.points.length;
    this.points.push(...points.map((point, i) => normalizePoint(point, start + i)));
    if (this._ready) this.rebuild();
    return this;
  }

  init() {
    if (this._ready) return this;
    if (this.scene) this.scene.add(this.group);
    this._build();
    this._ready = true;
    return this;
  }

  rebuild() {
    this._clear();
    this._build();
    return this;
  }

  update(time = 0) {
    this._uniforms.uTime.value = time;
    return this;
  }

  /** Pass the player/avatar world position every frame for real-time foliage parting! */
  setInteractor(position) {
    if (!position) {
      this._uniforms.uInteractorPos.value.set(0, -9999, 0);
    } else if (position.isVector3) {
      this._uniforms.uInteractorPos.value.copy(position);
    } else if (Array.isArray(position)) {
      this._uniforms.uInteractorPos.value.set(position[0] ?? 0, position[1] ?? 0, position[2] ?? 0);
    } else {
      this._uniforms.uInteractorPos.value.set(position.x ?? 0, position.y ?? 0, position.z ?? 0);
    }
    return this;
  }

  /** Sync nocturnal foliage translucency to the real celestial Moon. */
  setMoonLight(direction, intensity = 0.75) {
    if (direction) this._uniforms.uMoonDirection.value.copy(vector3From(direction));
    this._uniforms.uMoonIntensity.value = clamp(Number(intensity) || 0, 0, 2);
    return this;
  }

  setSunDirection(direction) {
    this.sunDirection.copy(vector3From(direction));
    this._uniforms.uSunDirection.value.copy(this.sunDirection);
    return this;
  }

  setWindDirection(direction) {
    this.windDirection.copy(vector2From(direction));
    this._uniforms.uWindDirection.value.copy(this.windDirection);
    return this;
  }

  setWindSpeed(speed) {
    this.windSpeed = Math.max(0, speed);
    this._uniforms.uWindSpeed.value = this.windSpeed;
    return this;
  }

  setWindGust(scale) {
    const n = Number(scale);
    this.windGustScale = clamp(Number.isFinite(n) ? n : 1, 0, 3);
    this._uniforms.uWindGustScale.value = this.windGustScale;
    return this;
  }

  setDensity(scale) {
    this.densityScale = clamp(Number(scale) || 1, 0.1, 1.0);
    for (const mesh of this._meshes) {
      const fullCount = mesh.userData.fullCount ?? mesh.count;
      mesh.count = Math.max(0, Math.round(fullCount * this.densityScale));
    }
    return this;
  }

  setWind(directionOrAngle, speed) {
    let direction;
    if (Array.isArray(directionOrAngle) || directionOrAngle?.isVector2) {
      direction = directionOrAngle;
    } else {
      const rad = THREE.MathUtils.degToRad(Number(directionOrAngle) || 0);
      direction = [Math.cos(rad), Math.sin(rad)];
    }
    this.setWindDirection(direction);
    if (speed != null) this.setWindSpeed(speed);
    return this;
  }

  getStats() {
    let instances = 0;
    let triangles = 0;
    const byKind = {};
    for (const mesh of this._meshes) {
      const c = mesh.count;
      instances += c;
      const triPerInst = (mesh.geometry.index ? mesh.geometry.index.count : mesh.geometry.attributes.position.count) / 3;
      triangles += c * triPerInst;
      byKind[mesh.userData.kindName || mesh.name] = c;
    }
    return {
      visible: this.group.visible,
      drawCalls: this._meshes.length,
      instances,
      triangles: Math.round(triangles),
      densityScale: this.densityScale,
      windGustScale: this.windGustScale,
      byKind,
    };
  }

  _build() {
    const buckets = new Map();
    const rng = mulberry32((this.seed | 0) ^ 0xa53c9e1d);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const matrix = new THREE.Matrix4();
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');

    for (const rawPoint of this.points) {
      const point = normalizePoint(rawPoint, rawPoint._index ?? 0);
      const kindName = point.kind in this.kinds ? point.kind : 'grass';
      const kind = this.kinds[kindName] ?? this.kinds.grass;
      if (!kind) continue;

      const baseScale = point.scale ?? lerp(kind.scale?.[0] ?? 1, kind.scale?.[1] ?? 1, rng());
      const hScale = point.height != null ? point.height / kindBaseHeight(kindName) : baseScale;
      const wScale = point.width != null ? point.width : baseScale;
      const rotation = point.rotation ?? rng() * Math.PI * 2;

      pointPosition(point, position);
      euler.set(point.leanX ?? 0, rotation, point.leanZ ?? 0, 'YXZ');
      quaternion.setFromEuler(euler);
      scale.set(wScale, hScale, wScale);
      matrix.compose(position, quaternion, scale);

      if (!buckets.has(kindName)) {
        buckets.set(kindName, { kindName, kind, matrices: [], colors: [], origins: [] });
      }
      const bucket = buckets.get(kindName);
      bucket.matrices.push(matrix.clone());
      bucket.origins.push(position.x, position.y, position.z);
      const baseColor = point.color ?? kind.color ?? 0xffffff;
      bucket.colors.push(jitterColor(baseColor, rng, 0.022, 0.09, 0.10));
    }

    for (const bucket of buckets.values()) {
      const { kindName, kind } = bucket;
      const sharedGeo = getBotanicalGeometry(kindName);
      // Clone attribute references cheaply so each InstancedMesh owns its own aInstanceOrigin
      const geometry = sharedGeo.clone();
      const originAttr = new THREE.InstancedBufferAttribute(new Float32Array(bucket.origins), 3);
      geometry.setAttribute('aInstanceOrigin', originAttr);

      const cullRange = kind.cullRange ?? [100, 150];
      const isDoubleSided = kind.category !== 'tree';
      const isThinFoliage = kind.category === 'ground' || kind.category === 'understory';
      const material = createBotanicalMaterial({
        uniforms: this._uniforms,
        originAttr,
        windScale: kind.windScale ?? 1.0,
        interactorScale: kind.interactorScale ?? 1.0,
        cullStart: cullRange[0],
        cullEnd: cullRange[1],
        doubleSided: isDoubleSided,
        isThinFoliage,
        materialOptions: this.materialOptions,
      });

      const fullCount = bucket.matrices.length;
      const mesh = new THREE.InstancedMesh(geometry, material, fullCount);
      mesh.name = `vegetation-${kindName}`;
      mesh.userData.kindName = kindName;
      mesh.userData.fullCount = fullCount;
      mesh.castShadow = Boolean(kind.castShadow);
      mesh.receiveShadow = true;
      mesh.count = Math.max(0, Math.round(fullCount * this.densityScale));

      for (let i = 0; i < fullCount; i += 1) {
        mesh.setMatrixAt(i, bucket.matrices[i]);
        mesh.setColorAt(i, bucket.colors[i]);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();

      this.group.add(mesh);
      this._meshes.push(mesh);
      this._materials.push(material);
      this._geometries.push(geometry);
      this.onMesh?.(mesh);
    }
  }

  _clear() {
    for (const mesh of this._meshes) this.group.remove(mesh);
    for (const material of this._materials) material.dispose();
    for (const geometry of this._geometries) geometry.dispose();
    this._meshes = [];
    this._materials = [];
    this._geometries = [];
  }

  dispose() {
    this._clear();
    if (this.scene) this.scene.remove(this.group);
    this._ready = false;
  }
}
