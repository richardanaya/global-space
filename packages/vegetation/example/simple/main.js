import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { VegetationLayer, createVegetationPoints } from 'metaverse-vegetation';

const REGION_SIZE = 256;
const SAMPLES = 257;
const WATER_LEVEL = 21.5;
const TEXTURE_HEIGHTS = { sandMax: 22.5, grassStart: 22.5, grassEnd: 30, rockStart: 30, snowStart: 36 };
const SEED = 42;

// --- tiny value-noise heightmap so the example runs without metaverse-terrain ---
function mulberry32(seed) {
  return function random() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeValueNoise(seed) {
  const random = mulberry32(seed);
  const size = 512;
  const table = new Float32Array(size * size);
  for (let i = 0; i < table.length; i += 1) table[i] = random();
  const sample = (x, y) => table[((y & (size - 1)) * size) + (x & (size - 1))];
  const smooth = (t) => t * t * (3 - 2 * t);
  return function noise(x, y) {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const tx = smooth(x - x0);
    const ty = smooth(y - y0);
    const a = sample(x0, y0);
    const b = sample(x0 + 1, y0);
    const c = sample(x0, y0 + 1);
    const d = sample(x0 + 1, y0 + 1);
    const ab = a + (b - a) * tx;
    const cd = c + (d - c) * tx;
    return ab + (cd - ab) * ty;
  };
}

function generateHeightMap(seed) {
  const noise = makeValueNoise(seed);
  const half = REGION_SIZE / 2;
  const step = REGION_SIZE / (SAMPLES - 1);
  const heightMap = new Float32Array(SAMPLES * SAMPLES);
  for (let z = 0; z < SAMPLES; z += 1) {
    for (let x = 0; x < SAMPLES; x += 1) {
      const wx = x * step - half;
      const wz = z * step - half;
      const dist = Math.hypot(wx, wz) / Math.hypot(half, half);
      const edgeDrop = Math.max(0, (dist - 0.82) / 0.18) * 10;
      const broad = noise(wx * 0.012, wz * 0.012);
      const ridges = Math.abs(noise(wx * 0.032 + 41, wz * 0.032 - 17) - 0.5) * 2;
      const detail = noise(wx * 0.09 - 22, wz * 0.09 + 13);
      heightMap[z * SAMPLES + x] = Math.max(-12, Math.min(52, 9 + broad * 28 + ridges * 9 + detail * 3 - edgeDrop));
    }
  }
  return heightMap;
}

function sampleHeight(terrain, x, z) {
  const { heightMap, samples, regionSize } = terrain;
  const half = regionSize / 2;
  const max = samples - 1;
  const fx = Math.max(0, Math.min(max, ((x + half) / regionSize) * max));
  const fz = Math.max(0, Math.min(max, ((z + half) / regionSize) * max));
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
  return (h00 + (h10 - h00) * tx) + ((h01 + (h11 - h01) * tx) - (h00 + (h10 - h00) * tx)) * tz;
}

// --- scene setup ---
const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fb7d5);
scene.fog = new THREE.Fog(0x9fb7d5, 300, 700);

const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 900);
camera.position.set(60, 60, 90);

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 12, 0);
controls.update();

const sun = new THREE.DirectionalLight(0xfff0d2, 2.2);
sun.position.set(60, 90, 40);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -140;
sun.shadow.camera.right = 140;
sun.shadow.camera.top = 140;
sun.shadow.camera.bottom = -140;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 400;
scene.add(sun);
scene.add(new THREE.AmbientLight(0x8090a8, 0.6));
scene.add(new THREE.HemisphereLight(0xbcd6ff, 0x4a4030, 0.5));

// --- terrain-like object + a simple shaded mesh so the plants have ground ---
const terrain = {
  heightMap: generateHeightMap(SEED),
  samples: SAMPLES,
  regionSize: REGION_SIZE,
  waterLevel: WATER_LEVEL,
  textureHeights: TEXTURE_HEIGHTS,
  seed: SEED,
};

const halfRegion = REGION_SIZE / 2;
const terrainGeo = new THREE.PlaneGeometry(REGION_SIZE, REGION_SIZE, SAMPLES - 1, SAMPLES - 1);
terrainGeo.rotateX(-Math.PI / 2);
const positions = terrainGeo.attributes.position;
for (let i = 0; i < positions.count; i += 1) {
  positions.setY(i, sampleHeight(terrain, positions.getX(i), positions.getZ(i)));
}
terrainGeo.computeVertexNormals();
const terrainMesh = new THREE.Mesh(
  terrainGeo,
  new THREE.MeshStandardMaterial({ color: 0x6f7d56, roughness: 1, metalness: 0 }),
);
terrainMesh.receiveShadow = true;
scene.add(terrainMesh);

const water = new THREE.Mesh(
  new THREE.PlaneGeometry(REGION_SIZE, REGION_SIZE).rotateX(-Math.PI / 2),
  new THREE.MeshStandardMaterial({
    color: 0x2a6f8a, transparent: true, opacity: 0.7, roughness: 0.2, metalness: 0.1,
  }),
);
water.position.y = WATER_LEVEL;
scene.add(water);

// --- vegetation points + renderer ---
const vegetationPoints = createVegetationPoints({
  count: 3600,
  area: REGION_SIZE * 0.88,
  seed: SEED,
  kinds: ['grass', 'meadowGrass', 'dryGrass', 'fern', 'flower', 'whiteFlower', 'purpleFlower', 'bush', 'shrub', 'berryBush', 'tree', 'broadleaf', 'autumnTree', 'pine'],
  sample: (x, z, index) => {
    const y = sampleHeight(terrain, x, z);
    if (y < WATER_LEVEL + 0.8) return { kind: null, y };
    const kind = index % 31 === 0 ? 'pine'
      : index % 29 === 0 ? 'broadleaf'
        : index % 23 === 0 ? 'autumnTree'
          : index % 19 === 0 ? 'tree'
            : index % 13 === 0 ? 'fern'
              : index % 11 === 0 ? 'berryBush'
                : index % 7 === 0 ? 'shrub'
                  : index % 5 === 0 ? 'whiteFlower'
                    : index % 3 === 0 ? 'meadowGrass'
                      : 'grass';
    return { y, kind };
  },
});

const vegetation = new VegetationLayer({
  scene,
  points: vegetationPoints,
  seed: SEED,
  sunDirection: sun.position.clone().normalize(),
  windDirection: [1, 0.3],
  windSpeed: 0.08,
  textureUrls: {
    leaf: '../../textures/leaf-cluster.png',
    branch: '../../textures/branch.png',
    grass: '../../textures/grass-blades.png',
    meadowGrass: '../../textures/meadow-grass.png',
    dryGrass: '../../textures/dry-grass.png',
    flower: '../../textures/flower-head.png',
    flowerStem: '../../textures/flower-stems.png',
    flowerWhite: '../../textures/flower-white.png',
    flowerPurple: '../../textures/flower-purple.png',
    pine: '../../textures/pine-needles.png',
    fern: '../../textures/fern.png',
    shrub: '../../textures/shrub.png',
    shrubBase: '../../textures/shrub-base.png',
    berries: '../../textures/berries.png',
    autumn: '../../textures/autumn-leaves.png',
    broadleaf: '../../textures/broadleaf-canopy.png',
    bambooStalk: '../../textures/bamboo-stalks.png',
    bambooLeaf: '../../textures/bamboo-leaves.png',
  },
  onMesh: (mesh) => { mesh.material.envMapIntensity = 1; },
});
vegetation.init().setSunDirection(sun.position).setWind(18, 0.08);

window.__vegetationExample = {
  points: vegetationPoints.length,
  meshes: vegetation.group.children.length,
  group: vegetation.group,
};
status.textContent = `${vegetationPoints.length.toLocaleString()} points batched into ${vegetation.group.children.length} instanced meshes.`;

function resize() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
}

function animate(time) {
  controls.update();
  vegetation.update(time / 1000);
  renderer.render(scene, camera);
  requestAnimationFrame(animate);
}

window.addEventListener('resize', resize);
resize();
animate();
