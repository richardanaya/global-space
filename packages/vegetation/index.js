/**
 * metaverse-vegetation — efficient point-based vegetation rendering for Three.js WebGPU/TSL.
 *
 * The core abstraction is "vegetation at points". A point is just a position plus
 * optional kind, scale, rotation, color, and per-instance metadata. Terrain is not
 * assumed; use any placement system you want and pass the resulting points here.
 */

import * as THREE from 'three/webgpu';
import {
  uniform,
  texture,
  instancedBufferAttribute,
  vec3,
  vec4,
  float,
  sin,
  mix,
  dot,
  normalize,
  saturate,
  max,
  positionLocal,
  normalWorld,
  uv,
} from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const textureUrl = (file) => new URL(`./textures/${file}`, import.meta.url).href;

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

export const VEGETATION_KINDS = Object.freeze({
  grass: {
    label: 'grass',
    roles: [{ role: 'grass', texture: 'grass', width: 0.72, height: 1.05, y: 0.48, planes: 3 }],
    color: 0x79a94a,
    scale: [0.75, 1.35],
    castShadow: false,
  },
  meadowGrass: {
    label: 'meadow grass',
    roles: [{ role: 'grass', texture: 'meadowGrass', width: 0.82, height: 1.15, y: 0.52, planes: 3 }],
    color: 0x86aa52,
    scale: [0.75, 1.45],
    castShadow: false,
  },
  dryGrass: {
    label: 'dry grass',
    roles: [{ role: 'grass', texture: 'dryGrass', width: 0.78, height: 1.25, y: 0.56, planes: 3 }],
    color: 0xb69b58,
    scale: [0.72, 1.38],
    castShadow: false,
  },
  fern: {
    label: 'ferns',
    roles: [{ role: 'fern', texture: 'fern', width: 1.35, height: 1.05, y: 0.42, planes: 4 }],
    color: 0x4f8a43,
    scale: [0.75, 1.45],
    castShadow: false,
  },
  flower: {
    label: 'flowers',
    roles: [
      { role: 'stem', texture: 'flowerStem', width: 0.18, height: 0.44, y: 0.2, planes: 2, anchorBottom: 0.06 },
      { role: 'flower', texture: 'flower', width: 0.16, height: 0.16, y: 0.46, planes: 1 },
    ],
    color: 0x76a64f,
    accent: 0xff79b0,
    scale: [0.72, 1.15],
    castShadow: false,
  },
  whiteFlower: {
    label: 'white flowers',
    roles: [
      { role: 'stem', texture: 'flowerStem', width: 0.18, height: 0.44, y: 0.2, planes: 2, anchorBottom: 0.06 },
      { role: 'flower', texture: 'flowerWhite', width: 0.17, height: 0.17, y: 0.46, planes: 1 },
    ],
    color: 0x76a64f,
    accent: 0xffffff,
    scale: [0.72, 1.15],
    castShadow: false,
  },
  purpleFlower: {
    label: 'purple flowers',
    roles: [
      { role: 'stem', texture: 'flowerStem', width: 0.17, height: 0.42, y: 0.19, planes: 2, anchorBottom: 0.06 },
      { role: 'flower', texture: 'flowerPurple', width: 0.16, height: 0.16, y: 0.44, planes: 1 },
    ],
    color: 0x6fa24b,
    accent: 0x9d73ff,
    scale: [0.7, 1.12],
    castShadow: false,
  },
  bush: {
    label: 'bushes',
    roles: [
      { role: 'base', texture: 'shrubBase', width: 0.82, height: 0.75, y: 0.2, planes: 2, anchorBottom: 0.32 },
      { role: 'leaf', texture: 'leaf', width: 1.5, height: 1.25, y: 0.68, planes: 4 },
    ],
    color: 0x4f7f3d,
    scale: [0.85, 1.5],
    castShadow: true,
  },
  shrub: {
    label: 'shrubs',
    roles: [
      { role: 'base', texture: 'shrubBase', width: 0.9, height: 0.8, y: 0.2, planes: 2, anchorBottom: 0.34 },
      { role: 'shrub', texture: 'shrub', width: 1.55, height: 1.22, y: 0.66, planes: 4 },
    ],
    color: 0x507846,
    scale: [0.75, 1.45],
    castShadow: true,
  },
  berryBush: {
    label: 'berry bushes',
    roles: [
      { role: 'base', texture: 'shrubBase', width: 0.82, height: 0.76, y: 0.19, planes: 2, anchorBottom: 0.34 },
      { role: 'shrub', texture: 'shrub', width: 1.35, height: 1.1, y: 0.62, planes: 3 },
      { role: 'berries', texture: 'berries', width: 0.9, height: 0.8, y: 0.78, planes: 2 },
    ],
    color: 0x4d7a43,
    accent: 0xc7362f,
    scale: [0.75, 1.3],
    castShadow: true,
  },
  tree: {
    label: 'trees',
    roles: [
      { role: 'branch', texture: 'branch', width: 0.9, height: 2.3, y: 1.05, planes: 2, anchorBottom: 0.32 },
      { role: 'leaf', texture: 'leaf', width: 2.4, height: 2.0, y: 2.45, planes: 4 },
      { role: 'leaf', texture: 'leaf', width: 1.75, height: 1.55, y: 3.28, planes: 3, scale: 0.82 },
    ],
    color: 0x4d873f,
    trunk: 0x8a5b35,
    scale: [0.9, 1.35],
    castShadow: true,
  },
  broadleaf: {
    label: 'broadleaf trees',
    roles: [
      { role: 'branch', texture: 'branch', width: 0.9, height: 2.35, y: 1.05, planes: 2, anchorBottom: 0.32 },
      { role: 'leaf', texture: 'broadleaf', width: 2.7, height: 2.15, y: 2.55, planes: 4 },
      { role: 'leaf', texture: 'broadleaf', width: 2.05, height: 1.65, y: 3.25, planes: 3, scale: 0.86 },
    ],
    color: 0x4e8a3f,
    trunk: 0x805637,
    scale: [0.9, 1.4],
    castShadow: true,
  },
  autumnTree: {
    label: 'autumn trees',
    roles: [
      { role: 'branch', texture: 'branch', width: 0.9, height: 2.3, y: 1.05, planes: 2, anchorBottom: 0.32 },
      { role: 'leaf', texture: 'autumn', width: 2.5, height: 2.05, y: 2.5, planes: 4 },
      { role: 'leaf', texture: 'autumn', width: 1.85, height: 1.5, y: 3.18, planes: 3, scale: 0.84 },
    ],
    color: 0xd27634,
    trunk: 0x785133,
    scale: [0.85, 1.3],
    castShadow: true,
  },
  pine: {
    label: 'pines',
    roles: [
      { role: 'branch', texture: 'branch', width: 0.95, height: 3.4, y: 1.55, planes: 2, anchorBottom: 0.42 },
      { role: 'pine', texture: 'pine', width: 3.1, height: 2.0, y: 2.55, planes: 4 },
      { role: 'pine', texture: 'pine', width: 2.55, height: 1.8, y: 3.45, planes: 4, scale: 0.88 },
      { role: 'pine', texture: 'pine', width: 1.9, height: 1.55, y: 4.2, planes: 3, scale: 0.72 },
    ],
    color: 0x2f5f3a,
    trunk: 0x755236,
    scale: [1.05, 1.85],
    castShadow: true,
  },
  bamboo: {
    label: 'bamboo',
    roles: [
      { role: 'bambooStalk', texture: 'bambooStalk', width: 1.0, height: 4.8, y: 2.15, planes: 2, anchorBottom: 0.26 },
      { role: 'bambooLeaf', texture: 'bambooLeaf', width: 2.1, height: 1.65, y: 4.35, planes: 3 },
      { role: 'bambooLeaf', texture: 'bambooLeaf', width: 1.55, height: 1.25, y: 5.15, planes: 2, scale: 0.78 },
    ],
    color: 0x6f9f45,
    trunk: 0x7fa84f,
    scale: [0.9, 1.4],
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
    roughness: 0.92,
    metalness: 0,
    envMapIntensity: 0.8,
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
  return function random() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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

function crossedPlaneGeometry({ width, height, y = height / 2, planes = 2 }) {
  const geometries = [];
  for (let i = 0; i < planes; i += 1) {
    const geometry = new THREE.PlaneGeometry(width, height);
    geometry.translate(0, y, 0);
    geometry.rotateY((Math.PI / planes) * i);
    geometries.push(geometry);
  }
  const merged = mergeGeometries(geometries, false);
  for (const geometry of geometries) geometry.dispose();
  return merged;
}

function kindBaseHeight(kind) {
  if (!kind?.roles?.length) return 1;
  return kind.roles.reduce((max, role) => Math.max(max, (role.y ?? role.height / 2) + role.height / 2), 1);
}

function kindBaseBottom(kind) {
  if (!kind?.roles?.length) return 0;
  return kind.roles.reduce((min, role) => {
    const geometricBottom = (role.y ?? role.height / 2) - role.height / 2;
    return Math.min(min, geometricBottom + (role.anchorBottom ?? 0));
  }, 0);
}

function jitterColor(base, rng, amount = 0.08) {
  const color = new THREE.Color(base);
  color.offsetHSL((rng() - 0.5) * 0.025, (rng() - 0.5) * amount, (rng() - 0.5) * amount);
  return color;
}

function makeMaterial({ map, alphaTest, uniforms, windScale = 1, originAttr, materialOptions }) {
  const material = new THREE.MeshStandardNodeMaterial({
    color: 0xffffff,
    transparent: false,
    alphaTest,
    depthWrite: true,
    depthTest: true,
    roughness: materialOptions.roughness,
    metalness: materialOptions.metalness,
    envMapIntensity: materialOptions.envMapIntensity,
    side: THREE.DoubleSide,
  });

  // InstancedMesh transforms positionLocal before material.positionNode runs,
  // so positionLocal is already in layer-local/world space. Subtracting the
  // per-instance base origin gives height above ground (0 at roots) and a
  // stable spatial phase per instance, while offsetting XZ in world wind space.
  const aOrigin = instancedBufferAttribute(originAttr, 'vec3');
  const heightAboveBase = max(positionLocal.y.sub(aOrigin.y), float(0.0));
  const swayPhase = aOrigin.x.mul(0.31).add(aOrigin.z.mul(0.23));
  const sway = sin(uniforms.uTime.mul(1.7).add(swayPhase));
  const swayAmount = sway.mul(uniforms.uWindSpeed).mul(float(windScale)).mul(heightAboveBase);
  const windOffset = uniforms.uWindDirection.mul(swayAmount);
  material.positionNode = positionLocal.add(vec3(windOffset.x, float(0.0), windOffset.y));

  // Sample sprite RGBA and apply half-Lambert sun wrap tinting.
  // MeshStandardNodeMaterial automatically multiplies mesh.instanceColor onto
  // colorNode and discards alpha <= alphaTest.
  const texSample = map ? texture(map, uv()) : vec4(1.0, 1.0, 1.0, 1.0);
  const vegetationSun = saturate(dot(normalize(normalWorld), normalize(uniforms.uSunDirection)).mul(0.5).add(0.5));
  const sunTint = mix(float(0.72), float(1.12), vegetationSun);
  material.colorNode = vec4(texSample.rgb.mul(sunTint), texSample.a);

  material.userData.windScale = windScale;
  material.userData.uniforms = uniforms;
  return material;
}

function textureLoaderLoad(loader, url, filtering = DEFAULT_VEGETATION_OPTIONS.textureFiltering) {
  if (!url) return null;
  const texture = loader.load(url);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = filtering !== 'cutout';
  texture.minFilter = filtering === 'cutout' ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.premultiplyAlpha = true;
  return texture;
}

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
    const uniformScale = sampled.scale ?? rangeValue(mixItem.scale, rng, lerp(0.85, 1.2, rng()));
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
    throw new Error('metaverse-vegetation: heightMap, samples, and regionSize are required');
  }
  const sampleHeight = (x, z) => {
    const half = regionSize / 2;
    const max = samples - 1;
    const fx = clamp(((x + half) / regionSize) * max, 0, max);
    const fz = clamp(((z + half) / regionSize) * max, 0, max);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(max, x0 + 1);
    const z1 = Math.min(max, z0 + 1);
    const tx = fx - x0;
    const tz = fz - z0;
    const h00 = heightMap[z0 * samples + x0];
    const h10 = heightMap[z0 * samples + x1];
    const h01 = heightMap[z1 * samples + x0];
    const h11 = heightMap[z1 * samples + x1];
    return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), tz);
  };
  return createVegetationPoints({
    count,
    area: regionSize,
    seed,
    kinds,
    mix,
    sample: (x, z, index, mixItem) => {
      const y = sampleHeight(x, z);
      return filter?.({ x, y, z, index, mixItem }) === false ? { kind: null, y } : { y };
    },
  }).filter((point) => point.kind);
}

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
    this._externalTextures = Boolean(textures);
    this._textureLoader = null;
    this._textureCache = {};
    this.seed = seed;
    this.alphaTest = alphaTest;
    this.sunDirection = vector3From(sunDirection);
    this.windDirection = vector2From(windDirection);
    this.windSpeed = Math.max(0, windStrength ?? windSpeed);
    this.materialOptions = { ...DEFAULT_VEGETATION_OPTIONS.material, ...material };
    this.textureFiltering = textureFiltering;
    this.onMesh = onMesh;
    this.group = new THREE.Group();
    this.group.name = 'vegetation';
    this._uniforms = {
      uTime: uniform(0),
      uWindDirection: uniform(this.windDirection.clone()),
      uWindSpeed: uniform(this.windSpeed),
      uSunDirection: uniform(this.sunDirection.clone()),
    };
    this._meshes = [];
    this._materials = [];
    this._geometries = [];
    this._textures = [];
    this._ready = false;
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

  _getTexture(key) {
    if (!key) return null;
    if (this.textures && key in this.textures) return this.textures[key];
    if (!this._textureLoader) this._textureLoader = new THREE.TextureLoader();
    if (!(key in this._textureCache)) {
      const tex = textureLoaderLoad(this._textureLoader, this.textureUrls[key], this.textureFiltering);
      this._textureCache[key] = tex;
      if (tex) this._textures.push(tex);
    }
    return this._textureCache[key];
  }

  _build() {
    const buckets = new Map();
    const rng = mulberry32((this.seed | 0) ^ 0xa53c9e1d);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const matrix = new THREE.Matrix4();

    for (const rawPoint of this.points) {
      const point = normalizePoint(rawPoint, rawPoint._index ?? 0);
      const kind = this.kinds[point.kind] ?? this.kinds.grass;
      if (!kind) continue;
      const baseScale = point.scale ?? lerp(kind.scale?.[0] ?? 1, kind.scale?.[1] ?? 1, rng());
      const heightScale = point.height != null ? point.height / kindBaseHeight(kind) : baseScale;
      const widthScale = point.width != null ? point.width : baseScale;
      const rotation = point.rotation ?? rng() * Math.PI * 2;
      pointPosition(point, position);
      position.y -= kindBaseBottom(kind) * heightScale;
      quaternion.setFromEuler(new THREE.Euler(point.leanX ?? 0, rotation, point.leanZ ?? 0, 'XYZ'));

      for (const role of kind.roles) {
        scale.set(widthScale * (role.scale ?? 1), heightScale * (role.scale ?? 1), widthScale * (role.scale ?? 1));
        matrix.compose(position, quaternion, scale);
        const key = `${point.kind}:${role.role}:${role.texture}:${role.width}:${role.height}:${role.planes ?? 1}:${role.y ?? 0}`;
        if (!buckets.has(key)) buckets.set(key, { kind, role, matrices: [], colors: [], origins: [] });
        const bucket = buckets.get(key);
        bucket.matrices.push(matrix.clone());
        bucket.origins.push(position.x, position.y, position.z);
        const colorBase = point.color ?? (role.role === 'branch' ? kind.trunk : role.role === 'flower' ? kind.accent : kind.color);
        bucket.colors.push(jitterColor(colorBase ?? 0xffffff, rng));
      }
    }

    for (const bucket of buckets.values()) {
      const geometry = crossedPlaneGeometry(bucket.role);
      const originAttr = new THREE.InstancedBufferAttribute(new Float32Array(bucket.origins), 3);
      geometry.setAttribute('aInstanceOrigin', originAttr);
      const windScale = bucket.role.role === 'branch' ? 0.25 : 1;
      const material = makeMaterial({
        map: this._getTexture(bucket.role.texture),
        alphaTest: this.alphaTest,
        uniforms: this._uniforms,
        windScale,
        originAttr,
        materialOptions: this.materialOptions,
      });
      const mesh = new THREE.InstancedMesh(geometry, material, bucket.matrices.length);
      mesh.name = `vegetation-${bucket.role.role}`;
      mesh.castShadow = bucket.kind.castShadow;
      mesh.receiveShadow = true;
      for (let i = 0; i < bucket.matrices.length; i += 1) {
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
    for (const texture of this._textures) texture.dispose();
    this._textures = [];
    this._textureCache = {};
    if (!this._externalTextures) this.textures = null;
    if (this.scene) this.scene.remove(this.group);
    this._ready = false;
  }
}
