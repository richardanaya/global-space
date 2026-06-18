import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { VegetationLayer, createVegetationPoints } from 'metaverse-vegetation';

const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');
const mixItemsEl = document.querySelector('#mixItems');
const controlsUi = {
  preset: document.querySelector('#preset'),
  count: document.querySelector('#count'),
  spread: document.querySelector('#spread'),
  seed: document.querySelector('#seed'),
  sunAzimuth: document.querySelector('#sunAzimuth'),
  sunElevation: document.querySelector('#sunElevation'),
  windDirection: document.querySelector('#windDirection'),
  wind: document.querySelector('#wind'),
  grass: document.querySelector('#grass'),
  flowers: document.querySelector('#flowers'),
  bushes: document.querySelector('#bushes'),
  trees: document.querySelector('#trees'),
  pines: document.querySelector('#pines'),
  regenerate: document.querySelector('#regenerate'),
};

const ECOSYSTEM_PRESETS = {
  beach: {
    label: 'Sandy Beach',
    ground: 0xbfa46f,
    mix: [
      { kind: 'dryGrass', weight: 8, height: [0.28, 0.8], width: [0.65, 1.2], lean: [0.05, 0.22], density: 0.72 },
      { kind: 'grass', weight: 2, height: [0.22, 0.48], width: [0.55, 0.95], density: 0.28 },
      { kind: 'shrub', weight: 0.8, height: [0.5, 1.05], width: [0.9, 1.7], density: 0.16 },
    ],
  },
  meadow: {
    label: 'Wild Meadow',
    ground: 0x60764c,
    mix: [
      { kind: 'grass', weight: 5, height: [0.45, 1.15], width: [0.75, 1.25] },
      { kind: 'meadowGrass', weight: 6, height: [0.65, 1.55], width: [0.8, 1.35] },
      { kind: 'flower', weight: 1.6, height: [0.22, 0.55], width: [0.35, 0.7] },
      { kind: 'whiteFlower', weight: 1.4, height: [0.2, 0.52], width: [0.35, 0.7] },
      { kind: 'purpleFlower', weight: 1.1, height: [0.18, 0.48], width: [0.3, 0.65] },
      { kind: 'shrub', weight: 0.5, height: [0.7, 1.35], width: [0.9, 1.55], density: 0.35 },
    ],
  },
  temperateForest: {
    label: 'Temperate Forest',
    ground: 0x4f6241,
    mix: [
      { kind: 'fern', weight: 5, height: [0.55, 1.45], width: [0.9, 1.7] },
      { kind: 'shrub', weight: 3, height: [0.75, 1.8], width: [1.0, 2.0] },
      { kind: 'berryBush', weight: 1.2, height: [0.65, 1.5], width: [0.9, 1.7] },
      { kind: 'broadleaf', weight: 2.2, height: [8.0, 24.0], width: [2.0, 5.2], lean: [0.0, 0.05] },
      { kind: 'tree', weight: 1.4, height: [7.0, 20.0], width: [1.8, 4.5], lean: [0.0, 0.06] },
    ],
  },
  rainforest: {
    label: 'Rainforest',
    ground: 0x35543a,
    mix: [
      { kind: 'fern', weight: 8, height: [0.8, 2.2], width: [1.1, 2.2] },
      { kind: 'shrub', weight: 5, height: [1.0, 2.6], width: [1.2, 2.5] },
      { kind: 'berryBush', weight: 2, height: [0.9, 1.9], width: [1.0, 2.0] },
      { kind: 'broadleaf', weight: 3.5, height: [14.0, 38.0], width: [3.0, 8.0], lean: [0.0, 0.04] },
      { kind: 'tree', weight: 1.8, height: [12.0, 32.0], width: [2.5, 6.5], lean: [0.0, 0.05] },
    ],
  },
  bambooForest: {
    label: 'Bamboo Forest',
    ground: 0x4a6542,
    mix: [
      { kind: 'bamboo', weight: 7, height: [8.0, 24.0], width: [1.2, 3.4], lean: [0.0, 0.05] },
      { kind: 'fern', weight: 3, height: [0.6, 1.7], width: [0.9, 1.8] },
      { kind: 'shrub', weight: 1.2, height: [0.7, 1.6], width: [0.9, 1.8] },
      { kind: 'meadowGrass', weight: 1.5, height: [0.35, 0.8], width: [0.7, 1.2], density: 0.55 },
    ],
  },
  pnwForest: {
    label: 'Pacific Northwest',
    ground: 0x41513b,
    mix: [
      { kind: 'fern', weight: 5, height: [0.65, 1.8], width: [1.0, 1.9] },
      { kind: 'shrub', weight: 2.5, height: [0.8, 1.8], width: [1.0, 2.0] },
      { kind: 'berryBush', weight: 1, height: [0.7, 1.5], width: [0.9, 1.7] },
      { kind: 'pine', weight: 4, height: [18.0, 55.0], width: [2.0, 5.5], lean: [0.0, 0.025] },
      { kind: 'broadleaf', weight: 0.8, height: [6.0, 18.0], width: [1.8, 4.0], density: 0.55 },
    ],
  },
};

let editableMix = null;

const outputs = {
  count: document.querySelector('#countValue'),
  spread: document.querySelector('#spreadValue'),
  seed: document.querySelector('#seedValue'),
  sunAzimuth: document.querySelector('#sunAzimuthValue'),
  sunElevation: document.querySelector('#sunElevationValue'),
  windDirection: document.querySelector('#windDirectionValue'),
  wind: document.querySelector('#windValue'),
};

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9db5cf);
scene.fog = new THREE.Fog(0x9db5cf, 130, 320);

const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 600);
camera.position.set(48, 42, 70);

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 2, 0);
orbit.enableDamping = true;

const sun = new THREE.DirectionalLight(0xfff1cf, 2.5);
sun.position.set(55, 80, 38);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -100;
sun.shadow.camera.right = 100;
sun.shadow.camera.top = 100;
sun.shadow.camera.bottom = -100;
scene.add(sun);
scene.add(new THREE.HemisphereLight(0xc9ddff, 0x425137, 1.1));

const ground = new THREE.Mesh(
  new THREE.CircleGeometry(95, 96).rotateX(-Math.PI / 2),
  new THREE.MeshStandardMaterial({ color: 0x60764c, roughness: 1, metalness: 0 }),
);
ground.receiveShadow = true;
scene.add(ground);

const grid = new THREE.GridHelper(180, 18, 0xdcecc9, 0x8fa67a);
grid.material.transparent = true;
grid.material.opacity = 0.28;
scene.add(grid);

let vegetation = null;

function sunDirectionFromControls() {
  const azimuth = THREE.MathUtils.degToRad(Number(controlsUi.sunAzimuth.value));
  const elevation = THREE.MathUtils.degToRad(Number(controlsUi.sunElevation.value));
  return new THREE.Vector3(
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation),
    Math.cos(elevation) * Math.cos(azimuth),
  ).normalize();
}

function syncSun() {
  const direction = sunDirectionFromControls();
  sun.position.copy(direction).multiplyScalar(100);
  vegetation?.setSunDirection(direction);
}

function syncWind() {
  vegetation?.setWind(Number(controlsUi.windDirection.value), Number(controlsUi.wind.value));
}

function selectedKinds() {
  const kinds = [];
  if (controlsUi.grass.checked) kinds.push('grass', 'grass', 'meadowGrass', 'meadowGrass', 'dryGrass', 'fern');
  if (controlsUi.flowers.checked) kinds.push('flower', 'whiteFlower', 'purpleFlower');
  if (controlsUi.bushes.checked) kinds.push('bush', 'shrub', 'berryBush');
  if (controlsUi.trees.checked) kinds.push('tree', 'broadleaf', 'autumnTree');
  if (controlsUi.pines.checked) kinds.push('pine', 'pine');
  return kinds.length ? kinds : ['grass'];
}

function selectedMix() {
  if (editableMix) return editableMix;
  return selectedKinds().map((kind) => ({ kind, weight: 1 }));
}

function cloneMix(mix) {
  return mix.map((item) => ({
    ...item,
    height: Array.isArray(item.height) ? [...item.height] : item.height,
    width: Array.isArray(item.width) ? [...item.width] : item.width,
    scale: Array.isArray(item.scale) ? [...item.scale] : item.scale,
    lean: Array.isArray(item.lean) ? [...item.lean] : item.lean,
  }));
}

function setRangeValue(item, key, index, value) {
  if (!Array.isArray(item[key])) item[key] = [item[key] ?? 1, item[key] ?? 1];
  item[key][index] = Number(value);
}

function renderMixEditor() {
  const mix = selectedMix();
  mixItemsEl.innerHTML = '';
  for (const [index, item] of mix.entries()) {
    const height = Array.isArray(item.height) ? item.height : [item.height ?? 1, item.height ?? 1];
    const width = Array.isArray(item.width) ? item.width : [item.width ?? 1, item.width ?? 1];
    const row = document.createElement('div');
    row.className = 'mix-item';
    row.innerHTML = `
      <div class="mix-item-title"><span>${item.kind}</span><span>meters</span></div>
      <div class="mini-grid">
        <label>Weight<input data-index="${index}" data-key="weight" type="number" min="0" step="0.1" value="${item.weight ?? 1}"></label>
        <label>Density<input data-index="${index}" data-key="density" type="number" min="0" max="1" step="0.05" value="${item.density ?? 1}"></label>
        <label>Min H<input data-index="${index}" data-key="height" data-range="0" type="number" min="0.05" step="0.1" value="${height[0]}"></label>
        <label>Max H<input data-index="${index}" data-key="height" data-range="1" type="number" min="0.05" step="0.1" value="${height[1]}"></label>
        <label>Min W<input data-index="${index}" data-key="width" data-range="0" type="number" min="0.05" step="0.1" value="${width[0]}"></label>
        <label>Max W<input data-index="${index}" data-key="width" data-range="1" type="number" min="0.05" step="0.1" value="${width[1]}"></label>
      </div>
    `;
    mixItemsEl.appendChild(row);
  }
}

function updateOutputs() {
  outputs.count.value = controlsUi.count.value;
  outputs.spread.value = controlsUi.spread.value;
  outputs.seed.value = controlsUi.seed.value;
  outputs.sunAzimuth.value = controlsUi.sunAzimuth.value;
  outputs.sunElevation.value = controlsUi.sunElevation.value;
  outputs.windDirection.value = controlsUi.windDirection.value;
  outputs.wind.value = Number(controlsUi.wind.value).toFixed(2);
}

function rebuild() {
  updateOutputs();
  const count = Number(controlsUi.count.value);
  const spread = Number(controlsUi.spread.value);
  const seed = Number(controlsUi.seed.value);
  const mix = selectedMix();
  const preset = ECOSYSTEM_PRESETS[controlsUi.preset.value];
  ground.material.color.setHex(preset?.ground ?? 0x60764c);
  const points = createVegetationPoints({
    count,
    area: spread,
    seed,
    mix,
    sample: (x, z) => {
      const radius = Math.hypot(x, z);
      if (radius > spread * 0.48) return { kind: null, y: 0 };
      return { y: Math.sin(x * 0.08) * 0.25 + Math.cos(z * 0.07) * 0.2 };
    },
  });

  if (vegetation) vegetation.dispose();
  vegetation = new VegetationLayer({
    scene,
    points,
    seed,
    sunDirection: sunDirectionFromControls(),
    windSpeed: Number(controlsUi.wind.value),
    textureUrls: {
      leaf: '../../textures/leaf-cluster.png',
      branch: '../../textures/branch.png',
      grass: '../../textures/grass-blades.png',
      meadowGrass: '../../textures/meadow-grass.png',
      dryGrass: '../../textures/dry-grass.png',
      flower: '../../textures/flower-head.png',
      flowerWhite: '../../textures/flower-white.png',
      flowerPurple: '../../textures/flower-purple.png',
      pine: '../../textures/pine-needles.png',
      fern: '../../textures/fern.png',
      shrub: '../../textures/shrub.png',
      berries: '../../textures/berries.png',
      autumn: '../../textures/autumn-leaves.png',
      broadleaf: '../../textures/broadleaf-canopy.png',
      bambooStalk: '../../textures/bamboo-stalks.png',
      bambooLeaf: '../../textures/bamboo-leaves.png',
      flowerStem: '../../textures/flower-stems.png',
      shrubBase: '../../textures/shrub-base.png',
    },
  }).init();
  syncWind();
  syncSun();

  window.__vegetationEditor = { points: points.length, meshes: vegetation.group.children.length, vegetation };
  const label = preset?.label ?? 'Custom Mix';
  status.textContent = `${label}: ${points.length.toLocaleString()} points, ${vegetation.group.children.length} instanced mesh batches.`;
  renderMixEditor();
}

function resize() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
}

function animate(time) {
  orbit.update();
  vegetation?.update(time / 1000);
  renderer.render(scene, camera);
  requestAnimationFrame(animate);
}

for (const input of Object.values(controlsUi)) {
  if (input !== controlsUi.regenerate) input.addEventListener('input', updateOutputs);
}

controlsUi.sunAzimuth.addEventListener('input', syncSun);
controlsUi.sunElevation.addEventListener('input', syncSun);
controlsUi.windDirection.addEventListener('input', syncWind);
controlsUi.wind.addEventListener('input', syncWind);
controlsUi.regenerate.addEventListener('click', rebuild);
controlsUi.preset.addEventListener('change', () => {
  const preset = ECOSYSTEM_PRESETS[controlsUi.preset.value];
  editableMix = preset ? cloneMix(preset.mix) : null;
  rebuild();
});
mixItemsEl.addEventListener('input', (event) => {
  const input = event.target;
  const item = selectedMix()[Number(input.dataset.index)];
  if (!item) return;
  if (input.dataset.range != null) setRangeValue(item, input.dataset.key, Number(input.dataset.range), input.value);
  else item[input.dataset.key] = Number(input.value);
  rebuild();
});
for (const input of [controlsUi.grass, controlsUi.flowers, controlsUi.bushes, controlsUi.trees, controlsUi.pines]) {
  input.addEventListener('change', rebuild);
}

window.addEventListener('resize', resize);
rebuild();
resize();
animate(0);
