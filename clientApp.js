// clientApp.js — 3D WebGPU/Three.js client world bootstrap (never loaded in Server Mode).
import * as THREE from 'three/webgpu';
import { color, exp, fog, oneMinus, pass, positionView, saturate, uniform, time, oscSine, screenUV, vec2, vec3, vec4, float, sin, cos, mix, smoothstep, length, pow, max, min, abs, dot, fract } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { outline } from 'three/addons/tsl/display/OutlineNode.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { Avatar, SLIDERS, SEX_PRESETS } from 'global-space-avatar';
import {
  TerrainRegion, loadPBRTextureSet,
  DEFAULT_TEXTURE_HEIGHTS, DEFAULT_TEXTURE_BLEND_WIDTH,
} from 'global-space-terrain';
import { createAtmosphereSky, CloudSkyLayer, Precipitation } from 'global-space-sky';
import { PlayerController } from './playerController.js';
import { BlockSummoner } from './blocks.js';
import { PrimitiveBuilder } from './primitives.js';
import { CelestialBodies } from 'global-space-celestial';
import { MultiplayerManager } from './multiplayer.js';
import { WorldIO } from './worldIO.js';
import { VegetationLayer, createVegetationPointsFromHeightMap } from 'global-space-vegetation';
import { resolveAgentName } from './agentName.js';
import { installGlobalSpaceWebMCP } from './webmcp.js';
import { WorldModels } from './worldModels.js';
import { InventoryManager } from './inventory.js';
import { computeDefaultBeachPalmSpecs } from './beachPalms.js?v=2';
import { createArcTeleporter } from './xrTeleport.js';

// Local assets from in-repo packages (mesh parts, skin textures, terrain
// layer PNGs, sky precipitation sprites).
const AVATAR_MODELS = './packages/avatar/models/';
const TEXTURE_BASE = './packages/terrain/texture';
const SKY_TEXTURE_BASE = './packages/sky/textures';
function installMobileControls(player) {
  const root = document.getElementById('mobile-controls');
  const pad = document.getElementById('mobile-joystick');
  const stick = document.getElementById('mobile-stick');
  if (!root || !pad || !stick) return;

  let pointerId = null;
  const resetStick = () => {
    pointerId = null;
    stick.style.transform = 'translate(0, 0)';
    player.setMobileMove(0, 0);
  };
  const moveStick = (e) => {
    const r = pad.getBoundingClientRect();
    const max = Math.min(r.width, r.height) * 0.38;
    let dx = e.clientX - (r.left + r.width / 2);
    let dy = e.clientY - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy);
    if (len > max) { dx = dx / len * max; dy = dy / len * max; }
    stick.style.transform = `translate(${dx}px, ${dy}px)`;
    player.setMobileMove(dx / max, dy / max);
  };
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault(); pointerId = e.pointerId; pad.setPointerCapture(pointerId); moveStick(e);
  });
  pad.addEventListener('pointermove', (e) => { if (e.pointerId === pointerId) { e.preventDefault(); moveStick(e); } });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) pad.addEventListener(type, resetStick);

  root.querySelectorAll('[data-mobile-hold]').forEach((btn) => {
    const name = btn.dataset.mobileHold;
    const set = (down) => { btn.classList.toggle('active', down); player.setMobileButton(name, down); };
    btn.addEventListener('pointerdown', (e) => { e.preventDefault(); btn.setPointerCapture(e.pointerId); set(true); });
    btn.addEventListener('pointerup', (e) => { e.preventDefault(); set(false); });
    btn.addEventListener('pointercancel', () => set(false));
    btn.addEventListener('lostpointercapture', () => set(false));
  });
  // Toggle / tap buttons fire on pointerdown rather than click: synthetic
  // click events are unreliable during multi-touch (e.g. while a finger is
  // holding the joystick), which made Run/Fly impossible to trigger mid-walk.
  root.querySelectorAll('[data-mobile-toggle]').forEach((btn) => {
    const name = btn.dataset.mobileToggle;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const on = !btn.classList.contains('active');
      btn.classList.toggle('active', on);
      player.setMobileButton(name, on);
    });
  });
  root.querySelectorAll('[data-mobile-tap]').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      player.tapMobileAction(btn.dataset.mobileTap);
      if (btn.dataset.mobileTap === 'fly') btn.classList.toggle('active');
    });
  });
}

const PBR_TEXTURE_URLS = {
  sand: {
    metal: `${TEXTURE_BASE}/terrain-sand_metal.png`,
    roughness: `${TEXTURE_BASE}/terrain-sand_roughness.png`,
    normal: `${TEXTURE_BASE}/terrain-sand_normal.png`,
    ao: `${TEXTURE_BASE}/terrain-sand_ao.png`,
    height: `${TEXTURE_BASE}/terrain-sand_height.png`,
  },
  grass: {
    metal: `${TEXTURE_BASE}/terrain-grass_metal.png`,
    roughness: `${TEXTURE_BASE}/terrain-grass_roughness.png`,
    normal: `${TEXTURE_BASE}/terrain-grass_normal.png`,
    ao: `${TEXTURE_BASE}/terrain-grass_ao.png`,
    height: `${TEXTURE_BASE}/terrain-grass_height.png`,
  },
  rock: {
    metal: `${TEXTURE_BASE}/terrain-rock_metal.png`,
    roughness: `${TEXTURE_BASE}/terrain-rock_roughness.png`,
    normal: `${TEXTURE_BASE}/terrain-rock_normal.png`,
    ao: `${TEXTURE_BASE}/terrain-rock_ao.png`,
    height: `${TEXTURE_BASE}/terrain-rock_height.png`,
  },
  snow: {
    metal: `${TEXTURE_BASE}/terrain-snow_metal.png`,
    roughness: `${TEXTURE_BASE}/terrain-snow_roughness.png`,
    normal: `${TEXTURE_BASE}/terrain-snow_normal.png`,
    ao: `${TEXTURE_BASE}/terrain-snow_ao.png`,
    height: `${TEXTURE_BASE}/terrain-snow_height.png`,
  },
  water: {
    metal: `${TEXTURE_BASE}/terrain-water_metal.png`,
    roughness: `${TEXTURE_BASE}/terrain-water_roughness.png`,
    normal: `${TEXTURE_BASE}/terrain-water_normal.png`,
    ao: `${TEXTURE_BASE}/terrain-water_ao.png`,
  },
};

// ---- renderer / scene -------------------------------------------------
// Match the sibling global-space-* examples: import from three/webgpu, create a
// WebGPURenderer, and await init() before constructing renderer-dependent
// helpers. Keep antialiasing on the renderer because WebGPU postprocessing
// is not wired up here.
const renderer = new THREE.WebGPURenderer({ antialias: true, powerPreference: 'high-performance' });
await renderer.init();
window.__bootProgress?.(0.18, 'Atmosphere & sky');
renderer.xr.enabled = true;
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = false;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.90;
document.body.appendChild(renderer.domElement);

const rendererNameEl = document.getElementById('topbar-renderer');
const rendererBackendName = renderer.backend?.isWebGPUBackend
  ? 'WEBGPU'
  : renderer.backend?.isWebGLBackend
    ? 'WEBGL'
    : 'UNKNOWN';
if (rendererNameEl) rendererNameEl.textContent = rendererBackendName;
console.log(`[Global Space] Using ${rendererBackendName} backend via WebGPURenderer.`, renderer.backend);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fb7d5);

// Underwater-only Beer-Lambert fog: in air (uwBlend == 0), density is 0.0
// so there is NEVER a flat-colored fog wall fighting the physical Rayleigh/Mie
// sky dome or creating a mismatched horizon band! When submerged, density
// ramps smoothly to deep aquatic teal-cobalt extinction.
const airFogColor = new THREE.Color(0x88b4dc);
const dayHorizonColor = new THREE.Color(0x88b4dc);
const sunsetHorizonColor = new THREE.Color(0xc87a54);
const twilightHorizonColor = new THREE.Color(0x16254a);
const nightHorizonColor = new THREE.Color(0x060b1a);
const AIR_FOG_DENSITY = 0.0;
const beerFogColor = uniform(airFogColor.clone());
const beerFogDensity = uniform(AIR_FOG_DENSITY);
const beerFogFactor = saturate(oneMinus(exp(positionView.z.mul(beerFogDensity))));
scene.fog = null;
scene.fogNode = fog(beerFogColor, beerFogFactor);

const HDRI_URL = 'https://threejs.org/examples/textures/equirectangular/monochrome_studio_02_1k.hdr';
const ELEVATION_MIN = -20;
const ELEVATION_MAX = 90;

const environmentReady = (async () => {
  try {
    const hdr = await new HDRLoader().loadAsync(HDRI_URL);
    // WebGPURenderer consumes equirectangular environment textures directly;
    // PMREMGenerator is tied to the classic WebGL renderer path.
    hdr.mapping = THREE.EquirectangularReflectionMapping;
    scene.environment = hdr;
    scene.environmentIntensity = 1.0;
  } catch (err) {
    console.warn('HDRI environment unavailable.', err);
  }
})();

const camera = new THREE.PerspectiveCamera(44, innerWidth / innerHeight, 0.25, 1500);
camera.position.set(40, 40, 60);

// AAA Camera-Driven Physical Thin-Lens Depth of Field (35mm Full-Frame standard).
// Computes physical signed Circle of Confusion from live `camera.fov`, spring-damped
// axial focus pull, and dynamic f-stop (portrait f/1.9 -> 3rd-person f/2.6 -> scenic f/4.8
// -> aerial/flying hyperfocal f/11.0), keeping gameplay mid-ground crisp while portraits
// bloom into shallow bokeh and distant mountain horizons softly fall off.
const dofState = {
  enabled: true,
  autoFocus: true,
  fStop: 2.6,            // live effective f-stop (auto-modulated unless manualFStop is set)
  manualFStop: null,     // optional fixed aperture override via WebMCP
  focusInitialized: false,
};
const dofFocusDistance = uniform(4.2); // spring-smoothed axial focus plane (meters)
const dofFocusRange = uniform(11);     // artistic depth-separation multiplier (11 = neutral 1.0x)
const dofBokehScale = uniform(2.2);    // natural AAA 35mm bokeh blur radius
const dofCocScale = uniform(0.58);     // physical thin-lens CoC factor updated per frame
const dofPass = {
  get enabled() { return dofState.enabled; },
  set enabled(v) { dofState.enabled = v; },
  uniforms: { focus: dofFocusDistance, aperture: dofFocusRange, maxblur: dofBokehScale },
};

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

const scenePass = pass(scene, camera, { samples: 4 });
const rawSceneColor = scenePass.getTextureNode();
// IEEE-754 NaN / +Inf / HalfFloat overflow sanitizer before ANY multi-tap blur
// (DOF or Bloom): `x >= 0` is strictly false for NaN, preventing single-pixel
// NaN/Inf values from exploding across Gaussian blur kernels as white sparkles!
const safeRgb = rawSceneColor.rgb.greaterThanEqual(vec3(0.0)).select(
  min(rawSceneColor.rgb, vec3(6.0)),
  vec3(0.0),
);
const sceneColorNode = vec4(safeRgb, rawSceneColor.a);

// Physical Thin-Lens TSL Depth of Field:
//   1) Signed CoC = cocScale * (viewZ - focusDist) / viewZ
//   2) Deadzone around focal plane keeps the avatar, glasses, hair & immediate footing 100% tack-sharp.
//   3) Karis luminance weighting + premultiplied far-field Gaussian prevents bright highlight
//      sparkling and guarantees zero foreground edge bleed onto blurred backgrounds.
//   4) Gentle near-field gather softens foreground objects passing right in front of the lens.
const dofFarRadius = dofBokehScale.mul(0.58);
const dofNearRadius = dofBokehScale.mul(0.38);
const rawViewDist = scenePass.getViewZNode().negate();
const dofViewDist = rawViewDist.greaterThanEqual(float(0.0)).select(
  min(rawViewDist, float(2000.0)),
  float(0.0),
);
const dofSignedCoC = dofCocScale.mul(dofViewDist.sub(dofFocusDistance)).div(max(dofViewDist, float(0.35)));
// AAA 35mm deadzone (0.35): keeps avatar, footing, beach & nearby landmarks (~4m..15m) razor sharp!
const dofFarCoC = smoothstep(float(0.35), float(1.0), max(float(0.0), dofSignedCoC));
const dofNearCoC = smoothstep(float(0.45), float(1.25), max(float(0.0), dofSignedCoC.negate())).mul(0.55);

// Karis-weighted premultiplied far-field bokeh (zero foreground halo, creamy specular highlights)
const dofLuma = dot(sceneColorNode.rgb, vec3(0.2126, 0.7152, 0.0722));
const dofKaris = float(1.0).div(float(1.0).add(dofLuma.mul(0.35)));
const dofFarWeight = dofFarCoC.mul(dofKaris);
const dofFarPremul = vec4(sceneColorNode.rgb.mul(dofFarWeight), dofFarWeight);
const dofFarBlurred = gaussianBlur(dofFarPremul, dofFarRadius, 4);
const dofFarRgb = dofFarBlurred.rgb.div(max(dofFarBlurred.a, float(0.0001)));
const dofFarBlend = dofFarCoC.mul(smoothstep(float(0.015), float(0.22), dofFarBlurred.a));
const dofFarComposite = mix(sceneColorNode.rgb, dofFarRgb, dofFarBlend);

// Subtle foreground near-field bokeh (softens foliage/rails passing close to the lens)
const dofNearPremul = vec4(sceneColorNode.rgb.mul(dofNearCoC), dofNearCoC);
const dofNearBlurred = gaussianBlur(dofNearPremul, dofNearRadius, 3);
const dofNearRgb = dofNearBlurred.rgb.div(max(dofNearBlurred.a, float(0.0001)));
const dofNearBlend = min(dofNearBlurred.a.mul(1.1), float(0.58));
const dofNode = vec4(mix(dofFarComposite, dofNearRgb, dofNearBlend), sceneColorNode.a);

// WebGPU/TSL editor outline pass. WorldEditor owns selectedObjects.
const outlineSelectedObjects = [];
const outlineEdgeStrength = uniform(3.5);
const outlineEdgeGlow = uniform(0.15);
const outlineEdgeThickness = uniform(2.0);
const outlinePulsePeriod = uniform(0);
const outlineVisibleColor = uniform(new THREE.Color(0xffcc33));
const outlineHiddenColor = uniform(new THREE.Color(0x6b4b10));
const outlinePass = outline(scene, camera, {
  selectedObjects: outlineSelectedObjects,
  edgeGlow: outlineEdgeGlow,
  edgeThickness: outlineEdgeThickness,
});
const outlineOsc = oscSine(time.div(outlinePulsePeriod).mul(2)).mul(0.5).add(0.5);
const outlineColor = outlinePass.visibleEdge.mul(outlineVisibleColor)
  .add(outlinePass.hiddenEdge.mul(outlineHiddenColor))
  .mul(outlineEdgeStrength);
const outlinePulse = outlinePulsePeriod.greaterThan(0).select(outlineColor.mul(outlineOsc), outlineColor);

// AAA Underwater Post-Processing (depth Beer-Lambert red-channel extinction,
// animated crepuscular sunlight shafts / god-rays, and subtle dive-lens vignette).
const uUnderwater = uniform(0.0);
const uUnderwaterDepth = uniform(0.0);
const uUnderwaterDaylight = uniform(1.0);

const applyUnderwaterGrade = (baseNode) => {
  const uvCoord = screenUV;
  // Beer-Lambert RGB depth absorption (red attenuates rapidly underwater).
  const depthExt = exp(vec3(0.065, 0.018, 0.008).mul(uUnderwaterDepth).negate());
  const aquaFilter = vec3(0.54, 0.90, 1.0).mul(depthExt);
  let uwColor = baseNode.rgb.mul(mix(vec3(1.0, 1.0, 1.0), aquaFilter, uUnderwater.mul(0.76)));

  // Diagonal animated sunlight god-rays streaming down from the surface.
  const rayCoord = uvCoord.x.mul(10.5).add(uvCoord.y.mul(3.4)).sub(time.mul(0.32));
  const shaftA = sin(rayCoord).mul(0.5).add(0.5);
  const shaftB = sin(rayCoord.mul(1.73).add(time.mul(0.46))).mul(0.5).add(0.5);
  const shaftC = cos(rayCoord.mul(0.61).sub(time.mul(0.18))).mul(0.5).add(0.5);
  const shafts = pow(shaftA.mul(shaftB).mul(0.75).add(shaftC.mul(0.25)), 2.2);
  const topFade = smoothstep(0.08, 0.96, oneMinus(uvCoord.y));
  const rayEnergy = shafts.mul(topFade)
    .mul(exp(uUnderwaterDepth.mul(-0.085)))
    .mul(uUnderwaterDaylight)
    .mul(uUnderwater)
    .mul(0.22);
  uwColor = uwColor.add(vec3(0.24, 0.72, 0.84).mul(rayEnergy));

  // Soft peripheral dive-mask vignette + subtle deep-teal scatter haze.
  const fromCenter = length(uvCoord.sub(vec2(0.5, 0.5)));
  const vig = float(1.0).sub(smoothstep(0.32, 0.92, fromCenter).mul(0.34).mul(uUnderwater));
  uwColor = uwColor.mul(vig);

  return vec4(uwColor, baseNode.a);
};

// AAA Filmic Compositing (HDR thresholded bloom + warm/cool split-tone color
// harmony + smart natural vibrance + filmic shadow toe + 35mm optical vignette
// + anti-banding silver-halide micro-grain, all before automatic AgX tone map).
const filmicState = { enabled: true };
const uFilmicEnabled = uniform(1.0);
const uBloomStrength = uniform(0.0);
const uVignetteStrength = uniform(0.16);
const uGrainStrength = uniform(0.006);

// Clamp bloom input luminance & use a high threshold (1.55) so even when
// enabled, single-pixel HDR edges on grass/foliage never bloom into sparkles.
const clampForBloom = (n) => vec4(min(max(n.rgb, vec3(0.0)), vec3(2.4)), n.a);
const bloomPassDof = bloom(clampForBloom(dofNode), uBloomStrength, 0.55, 1.55);
const bloomPassRaw = bloom(clampForBloom(sceneColorNode), uBloomStrength, 0.55, 1.55);

const applyFilmicComposite = (baseNode) => {
  const uvCoord = screenUV;
  let filmColor = max(baseNode.rgb, vec3(0.0));
  const filmLum = dot(filmColor, vec3(0.2126, 0.7152, 0.0722));

  // Subtle 35mm prime-lens optical vignette (no orange tint or artificial vibrance boost)
  const fromCenter = length(uvCoord.sub(vec2(0.5, 0.5)));
  const lensVig = float(1.0).sub(smoothstep(0.45, 1.0, fromCenter).mul(uVignetteStrength.mul(0.75)));
  filmColor = filmColor.mul(lensVig);

  // Anti-banding filmic micro-grain (fades smoothly in bright highlights)
  const grainSeed = dot(uvCoord.mul(vec2(1297.3, 783.7)).add(fract(time.mul(17.13)).mul(131.7)), vec2(12.9898, 78.233));
  const noise = fract(sin(grainSeed).mul(43758.5453)).sub(0.5);
  const grainWeight = oneMinus(smoothstep(0.55, 1.5, filmLum)).mul(uGrainStrength);
  filmColor = max(filmColor.add(vec3(noise.mul(grainWeight))), vec3(0.0));

  return vec4(mix(baseNode.rgb, filmColor, uFilmicEnabled), baseNode.a);
};

const postProcessing = new THREE.RenderPipeline(renderer);
let bloomActive = uBloomStrength.value > 0.001;
const updatePostProcessingOutput = () => {
  const base = dofState.enabled ? dofNode : sceneColorNode;
  const lit = bloomActive
    ? base.add((dofState.enabled ? bloomPassDof : bloomPassRaw).mul(uFilmicEnabled))
    : base;
  const withOutline = outlinePulse.add(lit);
  const graded = applyUnderwaterGrade(withOutline);
  postProcessing.outputNode = applyFilmicComposite(fxaa(graded));
  postProcessing.needsUpdate = true;
};
updatePostProcessingOutput();

// Per-frame AAA camera-driven thin-lens DOF solver:
//  - Axial focus distance along camera forward vector with cinema spring damping
//    (instant snap on first frame or large camera jumps > 18m).
//  - Dynamic f-stop: portrait (f/2.0) -> 3rd-person chase (f/2.3) -> scenic (f/4.2)
//    -> aerial/flying hyperfocal vista (f/10.5).
//  - Physical 65mm cinema gate thin-lens CoC derived live from `camera.fov`.
const _dofCamFwd = new THREE.Vector3();
const _dofToTarget = new THREE.Vector3();
const DOF_SENSOR_HEIGHT = 0.024; // True 35mm Full-Frame sensor height (24mm, UE5/AAA standard)
const DOF_MAX_COC_M = 0.00014;   // sensor CoC corresponding to normalized CoC = 1.0
const updateDepthOfField = (dt = 1 / 60, isFlying = false) => {
  if (!dofState.enabled) return;
  if (dofState.autoFocus) {
    camera.getWorldDirection(_dofCamFwd);
    _dofToTarget.subVectors(controls.target, camera.position);
    const axialDist = _dofToTarget.dot(_dofCamFwd);
    const targetDist = THREE.MathUtils.clamp(
      axialDist > 0.35 ? axialDist : camera.position.distanceTo(controls.target),
      0.45,
      240,
    );
    if (!dofState.focusInitialized || Math.abs(targetDist - dofFocusDistance.value) > 18) {
      dofFocusDistance.value = targetDist;
      dofState.focusInitialized = true;
    } else {
      const pull = 1 - Math.exp(-9.0 * Math.min(dt, 0.1));
      dofFocusDistance.value += (targetDist - dofFocusDistance.value) * pull;
    }
  }

  const focusDist = Math.max(dofFocusDistance.value, 0.45);
  // Dynamic AAA f-stop: shallow portrait (f/1.9) -> crisp 3rd-person (f/2.6) -> scenic (f/4.8) -> aerial hyperfocal (f/11)
  let targetFStop = dofState.manualFStop;
  if (targetFStop == null) {
    if (focusDist <= 2.0) {
      targetFStop = THREE.MathUtils.lerp(1.85, 2.1, THREE.MathUtils.clamp((focusDist - 0.8) / 1.2, 0, 1));
    } else if (focusDist <= 5.5) {
      targetFStop = THREE.MathUtils.lerp(2.1, 2.85, (focusDist - 2.0) / 3.5);
    } else if (focusDist <= 13.0) {
      targetFStop = THREE.MathUtils.lerp(2.85, 5.6, (focusDist - 5.5) / 7.5);
    } else {
      targetFStop = THREE.MathUtils.lerp(5.6, 11.5, THREE.MathUtils.clamp((focusDist - 13.0) / 15.0, 0, 1));
    }
    if (isFlying) {
      targetFStop = Math.max(targetFStop, 10.5);
    }
  }
  const fPull = 1 - Math.exp(-7.0 * Math.min(dt, 0.1));
  dofState.fStop += (targetFStop - dofState.fStop) * fPull;

  const focalLen = (DOF_SENSOR_HEIGHT * 0.5) / Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
  const apertureDiam = focalLen / Math.max(dofState.fStop, 1.2);
  const rawCocScale = (apertureDiam * focalLen) / Math.max(focusDist - focalLen, 0.25);
  const rangeMod = 11.0 / Math.max(dofFocusRange.value, 1.5);
  const bokehMod = dofBokehScale.value / 2.2;
  dofCocScale.value = THREE.MathUtils.clamp((rawCocScale / DOF_MAX_COC_M) * rangeMod * bokehMod, 0.0, 2.4);
};

// Headless camera / compositing / AA state controller (exposed via WebMCP only).
const TONE_MAP_BY_NAME = {
  none: THREE.NoToneMapping,
  linear: THREE.LinearToneMapping,
  reinhard: THREE.ReinhardToneMapping,
  cineon: THREE.CineonToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  agx: THREE.AgXToneMapping,
  neutral: THREE.NeutralToneMapping,
};
const TONE_NAME_BY_VAL = Object.fromEntries(
  Object.entries(TONE_MAP_BY_NAME).map(([k, v]) => [v, k]),
);
const cameraState = {
  getState() {
    return {
      position: camera.position.toArray(),
      target: controls.target.toArray(),
      fov: camera.fov,
      toneMapping: TONE_NAME_BY_VAL[renderer.toneMapping] ?? String(renderer.toneMapping),
      exposure: renderer.toneMappingExposure,
      dofEnabled: dofState.enabled,
      dofAutoFocus: dofState.autoFocus,
      dofFocusDistance: dofFocusDistance.value,
      dofFocusRange: dofFocusRange.value,
      dofBokehScale: dofBokehScale.value,
      dofFStop: Number(dofState.fStop.toFixed(2)),
      dofCocScale: Number(dofCocScale.value.toFixed(3)),
      filmicEnabled: filmicState.enabled,
      bloomStrength: uBloomStrength.value,
      vignetteStrength: uVignetteStrength.value,
      grainStrength: uGrainStrength.value,
      aaSamples: scenePass.renderTarget.samples || 0,
    };
  },
  setState(patch = {}) {
    let pipelineDirty = false;
    if (typeof patch.toneMapping === 'string' && patch.toneMapping in TONE_MAP_BY_NAME) {
      renderer.toneMapping = TONE_MAP_BY_NAME[patch.toneMapping];
    }
    if (typeof patch.exposure === 'number') {
      renderer.toneMappingExposure = THREE.MathUtils.clamp(patch.exposure, 0, 2);
    }
    if (typeof patch.fov === 'number') {
      camera.fov = THREE.MathUtils.clamp(patch.fov, 25, 95);
      camera.updateProjectionMatrix();
    }
    if (typeof patch.dofEnabled === 'boolean' && patch.dofEnabled !== dofState.enabled) {
      dofState.enabled = patch.dofEnabled;
      pipelineDirty = true;
    }
    if (typeof patch.dofAutoFocus === 'boolean') {
      dofState.autoFocus = patch.dofAutoFocus;
    }
    if (typeof patch.dofFocusDistance === 'number') {
      dofFocusDistance.value = THREE.MathUtils.clamp(patch.dofFocusDistance, 1, 220);
    }
    if (typeof patch.dofFocusRange === 'number') {
      dofFocusRange.value = THREE.MathUtils.clamp(patch.dofFocusRange, 2, 120);
    }
    if (typeof patch.dofBokehScale === 'number') {
      dofBokehScale.value = THREE.MathUtils.clamp(patch.dofBokehScale, 0, 10);
    }
    if (typeof patch.dofFStop === 'number') {
      dofState.manualFStop = THREE.MathUtils.clamp(patch.dofFStop, 1.2, 22);
      dofState.fStop = dofState.manualFStop;
    } else if (patch.dofFStop === null) {
      dofState.manualFStop = null;
    }
    if (typeof patch.filmicEnabled === 'boolean') {
      filmicState.enabled = patch.filmicEnabled;
      uFilmicEnabled.value = filmicState.enabled ? 1.0 : 0.0;
    }
    if (typeof patch.bloomStrength === 'number') {
      const val = THREE.MathUtils.clamp(patch.bloomStrength, 0, 0.6);
      uBloomStrength.value = val;
      const shouldBeActive = val > 0.001;
      if (shouldBeActive !== bloomActive) {
        bloomActive = shouldBeActive;
        pipelineDirty = true;
      }
    }
    if (typeof patch.vignetteStrength === 'number') {
      uVignetteStrength.value = THREE.MathUtils.clamp(patch.vignetteStrength, 0, 0.45);
    }
    if (typeof patch.grainStrength === 'number') {
      uGrainStrength.value = THREE.MathUtils.clamp(patch.grainStrength, 0, 0.03);
    }
    if (typeof patch.aaSamples === 'number') {
      const maxS = renderer.backend?.gl?.getParameter?.(renderer.backend.gl.MAX_SAMPLES) ?? 4;
      const nextSamples = Math.max(0, Math.min(Math.round(patch.aaSamples), maxS));
      if (scenePass.renderTarget.samples !== nextSamples) {
        scenePass.renderTarget.samples = nextSamples;
        scenePass.renderTarget.dispose();
      }
    }
    if (pipelineDirty) updatePostProcessingOutput();
    return this.getState();
  },
};

// ---- sky (Preetham atmospheric scattering skydome) --------------------
// Scaled to sit inside the camera's far plane and recentered on the camera
// each frame, so it always renders behind the world as an infinite sky.
const sky = createAtmosphereSky({
  scale: 600,
  turbidity: 8,
  rayleigh: 0.4,
  mieCoefficient: 0.005,
  mieDirectionalG: 0.8,
  sunPosition: [0.45, 0.86, 0.24],
});
// CRITICAL: The atmospheric sky dome computes its own physical Rayleigh/Mie
// scattering — distance fog must NEVER overwrite the sky dome!
sky.material.fog = false;
sky.material.needsUpdate = true;
scene.add(sky);
const celestialBodies = new CelestialBodies({ scene, camera, renderer, radius: 560 }).init();
// Stars are additive transparent sprites in the celestial package. Force depth
// testing so terrain/avatar depth occludes them instead of letting them draw on top.
if (celestialBodies.stars) celestialBodies.stars.renderOrder = -100;
if (celestialBodies.dome) celestialBodies.dome.renderOrder = -90;
// Keep local distance fog off the celestial dome/star sprites (moon, planets, Milky Way, stars).
if (celestialBodies.material) {
  celestialBodies.material.fog = false;
  celestialBodies.material.needsUpdate = true;
}
if (celestialBodies.starMaterial) {
  celestialBodies.starMaterial.depthTest = true;
  celestialBodies.starMaterial.depthWrite = false;
  celestialBodies.starMaterial.fog = false;
  celestialBodies.starMaterial.needsUpdate = true;
}
celestialBodies.setStars({ starSize: 0.45 });
const worldSunDirection = sky.material.uniforms.sunPosition.value.clone().normalize();
const worldWind = { directionDeg: 18, direction: new THREE.Vector2(Math.cos(THREE.MathUtils.degToRad(18)), Math.sin(THREE.MathUtils.degToRad(18))), speed: 0.08 };
window.__bootProgress?.(0.32, 'Island & ocean');

// ---- terrain ----------------------------------------------------------
const textures = {
  sand: `${TEXTURE_BASE}/terrain-sand.png`,
  grass: `${TEXTURE_BASE}/terrain-grass.png`,
  rock: `${TEXTURE_BASE}/terrain-rock.png`,
  snow: `${TEXTURE_BASE}/terrain-snow.png`,
  water: `${TEXTURE_BASE}/terrain-water.png`,
};
const [pbrTextures] = await Promise.all([
  loadPBRTextureSet(PBR_TEXTURE_URLS),
  environmentReady,
]);
const terrain = new TerrainRegion({
  textures,
  pbrTextures,
  regionSize: 256,
  seed: 42,
  waterLevel: 28.0,
  textureHeights: {
    ...DEFAULT_TEXTURE_HEIGHTS,
    sandMax: 29.4,
    grassStart: 29.4,
    grassEnd: 35.5,
    rockStart: 35.5,
    snowStart: 38.5,
  },
  textureDensity: 30,
  textureBlendWidth: 2.5,
  wetSandHeight: 0.22,
  shadowsEnabled: false,
  castShadowsEnabled: false,
  normalStrength: 1.1,
  terrainMetalIntensity: 0.0,
  terrainRoughnessIntensity: 1.45,
  terrainAOIntensity: 1.15,
  waterDarkness: 0.42,
  addBoundaryFrame: false,
  addOceanSkirt: true,
  addBrushCursor: false,
  // Layer bands: water 28m, sand 29.4m, grass 29.4..36.2m, rock 36.2m+, snow 40.5m+.
});
scene.add(terrain.group);

// First-principles AAA opaque 3D botanical vegetation (true human-avatar scale:
// ankle-to-shin fine grass carpets, coastal sea-oats, clustered wildflower
// drifts, rosette ferns, and waist-high sculpted shrubs with wind & parting).
const VEGETATION_CANDIDATES = 135000;
const VEGETATION_SEED = 42;
const VEGETATION_MIX = [
  { kind: 'grass', weight: 10.0, height: [0.16, 0.34], width: [0.75, 1.18] },
  { kind: 'meadowGrass', weight: 8.0, height: [0.22, 0.44], width: [0.78, 1.22] },
  { kind: 'dryGrass', weight: 2.4, height: [0.26, 0.50], width: [0.75, 1.15] },
  { kind: 'fern', weight: 1.4, height: [0.22, 0.44], width: [0.72, 1.12] },
  { kind: 'flower', weight: 1.6, height: [0.18, 0.34], width: [0.72, 1.10] },
  { kind: 'whiteFlower', weight: 1.4, height: [0.16, 0.32], width: [0.72, 1.10] },
  { kind: 'purpleFlower', weight: 1.2, height: [0.18, 0.34], width: [0.70, 1.08] },
  { kind: 'bush', weight: 0.45, height: [0.55, 0.98], width: [0.75, 1.18] },
  { kind: 'shrub', weight: 0.42, height: [0.48, 0.88], width: [0.72, 1.14] },
  { kind: 'berryBush', weight: 0.24, height: [0.48, 0.86], width: [0.72, 1.12] },
];
const sampleTerrainSlopeY = (t, x, z) => {
  const { regionSize, samples, heightMap } = t;
  const half = regionSize / 2;
  const maxIdx = samples - 1;
  const step = regionSize / maxIdx;
  const sampleAt = (px, pz) => {
    const fx = THREE.MathUtils.clamp(((px + half) / regionSize) * maxIdx, 0, maxIdx);
    const fz = THREE.MathUtils.clamp(((pz + half) / regionSize) * maxIdx, 0, maxIdx);
    const x0 = Math.floor(fx), z0 = Math.floor(fz);
    const x1 = Math.min(maxIdx, x0 + 1), z1 = Math.min(maxIdx, z0 + 1);
    const tx = fx - x0, tz = fz - z0;
    const a = heightMap[z0 * samples + x0], b = heightMap[z0 * samples + x1];
    const c = heightMap[z1 * samples + x0], d = heightMap[z1 * samples + x1];
    return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), tz);
  };
  const dx = (sampleAt(x + step, z) - sampleAt(x - step, z)) / (step * 2);
  const dz = (sampleAt(x, z + step) - sampleAt(x, z - step)) / (step * 2);
  return 1 / Math.hypot(dx, 1, dz);
};
let vegetationSeed = VEGETATION_SEED;
const buildVegetationPoints = (t, seed = vegetationSeed) => {
  const { grassStart, grassEnd } = t.textureHeights;
  const minWaterClearance = t.waterLevel + 0.35;
  return createVegetationPointsFromHeightMap({
    heightMap: t.heightMap,
    samples: t.samples,
    regionSize: t.regionSize,
    count: VEGETATION_CANDIDATES,
    seed,
    mix: VEGETATION_MIX,
    filter: ({ x, y, z, mixItem }) => {
      if (y <= minWaterClearance) return false;
      const kind = mixItem?.kind;
      if (kind === 'dryGrass') {
        // Coastal dune sea-oats along upper beach rim & alpine dry tufts near rock line!
        const onDuneRim = y >= grassStart - 0.55 && y <= grassStart + 1.05;
        const onRockRim = y >= grassEnd - 1.25 && y <= grassEnd + 0.85;
        if (!onDuneRim && !onRockRim) return false;
        return sampleTerrainSlopeY(t, x, z) >= 0.76;
      }
      if (y < grassStart + 0.05 || y > grassEnd) return false;
      return sampleTerrainSlopeY(t, x, z) >= 0.80;
    },
  });
};
const vegetation = new VegetationLayer({
  scene,
  points: buildVegetationPoints(terrain),
  seed: vegetationSeed,
  sunDirection: worldSunDirection,
  windDirection: worldWind.direction,
  windSpeed: worldWind.speed,
  onMesh: (mesh) => {
    mesh.castShadow = false;
    mesh.receiveShadow = false;
  },
}).init();
const rebuildVegetation = (nextSeed) => {
  if (typeof nextSeed === 'number') {
    vegetationSeed = Math.round(nextSeed);
    vegetation.seed = vegetationSeed;
  }
  vegetation.setPoints(buildVegetationPoints(terrain, vegetationSeed));
};
let vegetationRebuildTimer = null;
const scheduleVegetationRebuild = () => {
  clearTimeout(vegetationRebuildTimer);
  vegetationRebuildTimer = setTimeout(() => rebuildVegetation(), 80);
};
const emitTerrainHeightmapChange = terrain.emitHeightmapChange.bind(terrain);
terrain.emitHeightmapChange = (...args) => {
  const result = emitTerrainHeightmapChange(...args);
  scheduleVegetationRebuild();
  return result;
};
const setTerrainTextureHeights = terrain.setTextureHeights.bind(terrain);
terrain.setTextureHeights = (...args) => {
  const result = setTerrainTextureHeights(...args);
  scheduleVegetationRebuild();
  return result;
};

// ---- avatar -----------------------------------------------------------
window.__bootProgress?.(0.56, 'Avatar');
const avatar = await new Avatar().load(AVATAR_MODELS); // ~1.8 m, unscaled
avatar.group.rotation.y = -Math.PI / 2; // face +Z, the controller's forward
avatar.group.traverse((o) => {
  if (o.isMesh) {
    o.castShadow = false;
    o.receiveShadow = false;
  }
});
scene.add(avatar.group);
avatar.setBlinking(true);

// Directional sunlight: matches the procedural sky sun for direct lighting.
// Shadows are disabled globally for performance on problematic Windows GPUs.
const sunLight = new THREE.DirectionalLight(0xfff3d6, 2.4);
sunLight.name = 'SunDirectionalLight';
sunLight.castShadow = false;
const sunTarget = new THREE.Object3D();
sunTarget.name = 'SunDirectionalTarget';
scene.add(sunTarget);
sunLight.target = sunTarget;
scene.add(sunLight);
const sunWarmColor = new THREE.Color(0xffb36f);
const sunDayColor = new THREE.Color(0xfff3d6);
const moonSilverColor = new THREE.Color(0x9ab8e8);
const moonHarvestColor = new THREE.Color(0xf2a868);
const moonDirScratch = new THREE.Vector3();

const envMaterials = [];
const bindPBREnvironment = (root) => {
  if (!scene.environment) return;
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m?.isMeshStandardMaterial || envMaterials.includes(m)) continue;
      m.envMap = scene.environment;
      envMaterials.push(m);
    }
  });
};
bindPBREnvironment(terrain.group);
bindPBREnvironment(avatar.group);

// State-of-the-art AAA 3D volumetric cloud layer (fly-through & ground-view!).
const clouds = new CloudSkyLayer({
  scene,
  camera,
  sky,
  windDirection: worldWind.directionDeg,
  windSpeed: worldWind.speed,
  altitude: 85,
  coverage: 0.58,
  cloudType: 0.58,
  cirrus: 0.38,
  drawDistance: 680,
  sharpness: 0.42,
});
clouds.init();
const precipitation = new Precipitation({
  scene,
  camera,
  sky,
  type: 'none',
  textures: {
    rain: `${SKY_TEXTURE_BASE}/raindrop.png`,
    snow: `${SKY_TEXTURE_BASE}/snowflake.png`,
    hail: `${SKY_TEXTURE_BASE}/hailstone.png`,
  },
}).init();

let syncEnvironmentLighting = () => {};
let syncWorldWind = () => {};
// Headless sky/atmosphere state controller (zero DOM — driven purely via WebMCP & WorldIO).
const initialSunDir = sky.material.uniforms.sunPosition.value;
const skyState = {
  sky,
  u: sky.material.uniforms,
  elevation: THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(initialSunDir.y, -1, 1))),
  azimuth: THREE.MathUtils.radToDeg(Math.atan2(initialSunDir.x, initialSunDir.z)),
  envIntensityMin: 0.65,
  envIntensityMax: 1.10,
  _updateSun() {
    const phi = THREE.MathUtils.degToRad(90 - this.elevation);
    const theta = THREE.MathUtils.degToRad(this.azimuth);
    this.u.sunPosition.value.setFromSphericalCoords(1, phi, theta);
    syncEnvironmentLighting();
  },
};

// ---- player controller (walk/run/jump/fly + terrain grounding) --------
window.__bootProgress?.(0.76, 'World & physics');
const player = new PlayerController({ avatar, terrain, camera, controls });
await player.start();
if (!document.body.classList.contains('world-entered')) {
  player.setInputEnabled(false);
  controls.enabled = false;
}
installMobileControls(player);

// ---- WebXR (immersive VR) ---------------------------------------------
// WebGPURenderer's XR manager handles stereo rendering, controller poses,
// and session lifecycle. While presenting we place the camera inside a rig
// that follows the player capsule, feed controller sticks through the same
// locomotion physics, and render the scene directly instead of the mono
// post-processing pipeline.
const xrMenuButton = document.getElementById('menu-enter-xr');
const xrRig = new THREE.Group();
xrRig.name = 'xr-rig';
scene.add(xrRig);
renderer.xr.setReferenceSpaceType('local-floor');

const xrState = {
  active: false,
  frames: 0,
  rigYaw: 0,
  snapCooldown: 0,
  savedAvatarVisible: true,
  savedCameraParent: null,
  savedCameraPosition: new THREE.Vector3(),
  savedCameraQuaternion: new THREE.Quaternion(),
  prev: { toggleFly: false, exit: false },
};
const xrGaze = new THREE.Vector3();
const xrHeadPos = new THREE.Vector3();
const xrRigTarget = new THREE.Vector3();

const closeCornerMenu = () => {
  document.getElementById('corner-nav')?.classList.remove('open');
  document.getElementById('menu-btn')?.setAttribute('aria-expanded', 'false');
};

const xrControllers = [0, 1].map((index) => {
  const controller = renderer.xr.getController(index);
  controller.visible = false;
  controller.addEventListener('connected', (event) => {
    controller.visible = true;
    controller.userData.handedness = event.data?.handedness || '';
    controller.userData.inputSource = event.data || null;
  });
  controller.addEventListener('disconnected', () => {
    controller.visible = false;
    controller.userData.inputSource = null;
  });

  const pointer = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, -0.85),
    ]),
    new THREE.LineBasicMaterial({ color: 0x9fd8ff, transparent: true, opacity: 0.62 }),
  );
  pointer.name = 'xr-pointer';
  const tip = new THREE.Mesh(
    new THREE.SphereGeometry(0.014, 10, 10),
    new THREE.MeshBasicMaterial({ color: 0xeaf6ff }),
  );
  tip.name = 'xr-pointer-tip';
  tip.position.z = -0.85;
  controller.add(pointer, tip);

  // Controllers must live under the rig: their poses are relative to the
  // XR reference space, exactly like the camera's.
  xrRig.add(controller);
  return controller;
});

// ---- arc teleporter ---------------------------------------------------
const arcTeleporter = createArcTeleporter({ scene, camera, terrain, player });
for (const controller of xrControllers) {
  controller.addEventListener('selectstart', () => {
    if (!xrState.active) return;
    arcTeleporter.begin(controller);
  });
  controller.addEventListener('selectend', () => {
    if (!xrState.active) return;
    const teleported = arcTeleporter.end();
    if (teleported) {
      const gamepad = controller.userData.inputSource?.gamepad;
      try {
        const pulse = gamepad?.hapticActuators?.[0]?.pulse?.(0.65, 70);
        pulse?.catch?.(() => { /* haptics are optional */ });
      } catch { /* haptics are optional */ }
    }
  });
  controller.addEventListener('disconnected', () => arcTeleporter.cancel());
}

const xrHeadWorld = (target) => {
  if (xrState.active) camera.getWorldPosition(target);
  else target.copy(camera.position);
  return target;
};

const syncXRRig = () => {
  if (!xrState.active) return;
  const t = player.body?.translation();
  if (t) xrRigTarget.set(t.x, t.y - (player.feetOffset || 0), t.z);
  else xrRigTarget.copy(avatar.group.position);
  xrRig.position.copy(xrRigTarget);
  xrRig.rotation.set(0, xrState.rigYaw, 0);
};

const readXRInput = (dt) => {
  if (!xrState.active) return;
  xrState.frames += 1;
  xrState.snapCooldown = Math.max(0, xrState.snapCooldown - dt);

  let leftStick = null;
  let rightStick = null;
  let jump = false;
  let run = false;
  let toggleFly = false;
  let exit = false;

  const session = renderer.xr.getSession();
  if (session) {
    for (const source of session.inputSources) {
      const gp = source.gamepad;
      if (!gp) continue;
      const ax = gp.axes || [];
      const dz = (v) => (Math.abs(v) < 0.16 ? 0 : v);
      // xr-standard reserves axes[0..1] for a touchpad and axes[2..3] for
      // the thumbstick; touchpad-only controllers fall back to [0..1].
      const stick = ax.length >= 4
        ? { x: dz(ax[2] ?? 0), y: dz(ax[3] ?? 0) }
        : { x: dz(ax[0] ?? 0), y: dz(ax[1] ?? 0) };
      if (source.handedness === 'left') leftStick = stick;
      else if (source.handedness === 'right') rightStick = stick;
      else if (!leftStick) leftStick = stick;

      const pressed = (i) => {
        const b = gp.buttons?.[i];
        return Boolean(b) && (b.pressed === true || (b.value ?? 0) > 0.55);
      };
      if (pressed(1)) run = true;                 // grip = run
      if (pressed(3)) toggleFly = true;           // thumbstick press = fly
      if (pressed(4)) jump = true;                // A/X = jump (hold to fly)
      if (pressed(5)) exit = true;                // B/Y = leave VR
    }
  }
  // Single-controller fallback: the remaining stick still drives movement.
  if (!leftStick && rightStick) leftStick = rightStick;

  const prev = xrState.prev;
  player.setXRInput({
    move: leftStick ? THREE.MathUtils.clamp(-leftStick.y, -1, 1) : 0,
    turn: leftStick ? leftStick.x : 0,
    run,
    jump,
    crouch: false,
    toggleFly: toggleFly && !prev.toggleFly,
    up: rightStick ? rightStick.y < -0.3 : false,
    down: rightStick ? rightStick.y > 0.3 : false,
  });

  // Gaze-relative locomotion: the avatar faces wherever the headset looks.
  if (xrState.frames > 1) {
    camera.getWorldDirection(xrGaze);
    xrGaze.y = 0;
    if (xrGaze.lengthSq() > 1e-5) {
      player.yaw = Math.atan2(-xrGaze.z, xrGaze.x);
    }
  }

  // Smooth turn on the left stick, 30-degree snap turn on the right.
  if (leftStick && Math.abs(leftStick.x) > 0.02) {
    xrState.rigYaw -= leftStick.x * 1.9 * dt;
  }
  if (rightStick && Math.abs(rightStick.x) > 0.72 && xrState.snapCooldown === 0) {
    xrState.rigYaw -= Math.sign(rightStick.x) * (Math.PI / 6);
    xrState.snapCooldown = 0.28;
  }

  const exitPressed = exit && !prev.exit;
  prev.toggleFly = toggleFly;
  prev.exit = exit;
  if (exitPressed) endXRSession();
};

const onXRSessionStart = () => {
  xrState.active = true;
  xrState.frames = 0;
  xrState.snapCooldown = 0;
  xrState.rigYaw = player.yaw;
  xrState.prev = { toggleFly: false, exit: false };
  xrState.savedAvatarVisible = avatar.group.visible;
  xrState.savedCameraParent = camera.parent;
  xrState.savedCameraPosition.copy(camera.position);
  xrState.savedCameraQuaternion.copy(camera.quaternion);

  avatar.group.visible = false;
  syncXRRig();
  xrRig.add(camera);
  player.setXRActive(true);
  document.body.classList.add('xr-active');
  if (xrMenuButton) xrMenuButton.textContent = 'Exit WebXR';
  closeCornerMenu();
  console.log('[Global Space] WebXR session started.');
};

const onXRSessionEnd = () => {
  if (!xrState.active) return;
  xrState.active = false;
  arcTeleporter.cancel();
  xrState.rigYaw = 0;
  xrRig.rotation.set(0, 0, 0);
  xrRig.remove(camera);
  if (xrState.savedCameraParent) xrState.savedCameraParent.add(camera);
  camera.position.copy(xrState.savedCameraPosition);
  camera.quaternion.copy(xrState.savedCameraQuaternion);
  camera.updateMatrixWorld(true);
  avatar.group.visible = xrState.savedAvatarVisible;
  for (const controller of xrControllers) controller.visible = false;
  player.setXRActive(false);
  document.body.classList.remove('xr-active');
  if (xrMenuButton) xrMenuButton.textContent = 'Enter WebXR';
  console.log('[Global Space] WebXR session ended.');
};

const endXRSession = () => {
  const session = renderer.xr.getSession();
  if (session) session.end().catch(() => { /* already ended */ });
};

const startXRSession = async () => {
  if (renderer.xr.isPresenting) { endXRSession(); return; }
  if (!navigator.xr) return;
  let session = null;
  try {
    session = await navigator.xr.requestSession('immersive-vr', {
      optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'],
    });
    session.addEventListener('end', onXRSessionEnd, { once: true });
    await renderer.xr.setSession(session);
    onXRSessionStart();
  } catch (error) {
    try { await session?.end(); } catch { /* already closed */ }
    console.warn('[Global Space] Could not start WebXR session.', error);
    if (xrMenuButton) xrMenuButton.textContent = 'Enter WebXR';
  }
};

if (xrMenuButton) {
  xrMenuButton.addEventListener('click', () => {
    if (renderer.xr.isPresenting) endXRSession();
    else startXRSession();
  });
  if (navigator.xr?.isSessionSupported) {
    navigator.xr.isSessionSupported('immersive-vr')
      .then((supported) => { xrMenuButton.hidden = !supported; })
      .catch(() => { xrMenuButton.hidden = true; });
  } else {
    xrMenuButton.hidden = true;
  }
}

// Standard world object registries (blocks, parametric primitives, and GLB models).
const blocks = new BlockSummoner({
  scene, player,
  onMesh: (mesh) => bindPBREnvironment(mesh),
});
const primitives = new PrimitiveBuilder({
  scene, player,
  onMesh: (mesh) => bindPBREnvironment(mesh),
});
const worldModels = new WorldModels({
  scene, player,
  onMesh: (obj) => bindPBREnvironment(obj),
});
const inventory = new InventoryManager({
  scene, terrain, player, avatar, worldModels,
});

// Default starter world objects: Science Platform + coastal Beach Palms loaded as standard
// editable/deletable/exportable GLB objects in WorldModels (zero hardcoded built-ins).
try {
  await worldModels.importModel({
    url: './models/atomic_science_platform.glb',
    name: 'Science Platform',
    position: [-3.3856, 30.9885, 0.5102],
    rotation: [0, 2.618, 0],
    collidable: true,
    remote: true,
  });
} catch (err) {
  console.warn('Default Science Platform object unavailable.', err);
}

try {
  const excl = [
    { x: avatar.group.position.x, z: avatar.group.position.z, radius: 7.5 },
    { x: camera.position.x, z: camera.position.z, radius: 6.5 },
  ];
  const box = new THREE.Box3();
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  for (const m of worldModels.items) {
    box.setFromObject(m.object);
    box.getCenter(center);
    box.getSize(size);
    const r = Math.max(4.0, Math.hypot(size.x, size.z) * 0.55);
    excl.push({ x: center.x, z: center.z, radius: r });
  }
  const palmSpecs = computeDefaultBeachPalmSpecs({
    terrain,
    seed: 707,
    targetCount: 44,
    excludeCircles: excl,
  });
  for (const spec of palmSpecs) {
    await worldModels.importModel({ ...spec, remote: true });
  }
} catch (err) {
  console.warn('Default Beach Palm objects unavailable.', err);
}

// Headless avatar shape controller (zero DOM — driven via WebMCP & WorldIO).
const avatarState = {
  sliderState: {},
  applyPreset(sex) {
    const preset = SEX_PRESETS[sex];
    if (!preset) return;
    this.sliderState = { ...preset };
    avatar.applyShape(this.sliderState);
    const soft = sex !== 'male';
    if (avatar.pecPhysics) avatar.pecPhysics.enabled = soft;
    if (avatar.glutePhysics) avatar.glutePhysics.enabled = soft;
  },
  setSliders(patch = {}) {
    for (const [id, val] of Object.entries(patch)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        this.sliderState[id] = THREE.MathUtils.clamp(val, -1.5, 1.5);
      }
    }
    avatar.applyShape(this.sliderState);
  },
  resetShape() {
    this.sliderState = {};
    for (const def of SLIDERS) this.sliderState[def.id] = 0;
    avatar.applyShape(this.sliderState);
  },
};
avatarState.applyPreset('female');

// Serverless WebRTC P2P multiplayer via compact connection strings + minimal top-right menu.
const cornerNavEl = document.getElementById('corner-nav');
const menuRtcStatusEl = document.getElementById('menu-rtc-status');
const menuRtcLabelEl = document.getElementById('menu-rtc-label');
const menuRtcCountEl = document.getElementById('menu-rtc-count');
const menuShareEl = document.getElementById('menu-share-world');
const menuJoinEl = document.getElementById('menu-join-world');
const menuDisconnectEl = document.getElementById('menu-rtc-disconnect');

const syncCornerRtc = (mode, count) => {
  const m = mode || 'offline';
  const n = Number(count) || 0;
  if (cornerNavEl) {
    cornerNavEl.dataset.rtc = m;
    cornerNavEl.classList.toggle('has-peers', n > 0);
  }
  if (menuRtcCountEl) menuRtcCountEl.textContent = n > 0 ? String(n) : '';
  const active = m !== 'offline';
  if (menuRtcStatusEl) {
    menuRtcStatusEl.hidden = !active;
    menuRtcStatusEl.dataset.state = m;
  }
  if (menuRtcLabelEl) {
    if (m === 'host') menuRtcLabelEl.textContent = `Hosting · ${n} peer${n === 1 ? '' : 's'}`;
    else if (m === 'guest') menuRtcLabelEl.textContent = `Connected · ${n} peer${n === 1 ? '' : 's'}`;
    else if (m === 'connecting') menuRtcLabelEl.textContent = 'Awaiting reply…';
    else menuRtcLabelEl.textContent = 'Offline';
  }
  if (menuShareEl) {
    menuShareEl.textContent = m === 'host' ? 'Invite Another' : 'Share World';
  }
  if (menuDisconnectEl) menuDisconnectEl.hidden = !active;
};

const multiplayer = new MultiplayerManager({
  scene,
  player,
  modelsUrl: AVATAR_MODELS,
  onMesh: (m) => bindPBREnvironment(m),
  getLocalShape: () => avatarState.sliderState,
  onStatus: syncCornerRtc,
  onObjectEvent: (ev) => worldModels.applyRemoteEvent(ev),
  getObjectsSnapshot: () => worldModels.exportState(),
  getAsset: (assetId) => worldModels.getAsset(assetId),
  onAssetReceived: (asset) => worldModels.registerAsset(asset),
});
// Peer-scoped IDs for all dynamically created objects + live WebRTC object sync
worldModels.setPeerPrefix(multiplayer.localId.slice(0, 6));
worldModels.onChange = (ev) => multiplayer.sendObjectEvent(ev);

menuShareEl?.addEventListener('click', () => {
  closeCornerMenu();
  multiplayer.open('host', { autoGenerate: true });
});
menuJoinEl?.addEventListener('click', () => {
  closeCornerMenu();
  multiplayer.open('join');
});
menuDisconnectEl?.addEventListener('click', () => {
  closeCornerMenu();
  multiplayer.disconnect();
});

// Detect shareable #invite=gs1:... URL so a friend clicking a link goes straight to Join!
let pendingUrlInvite = null;
{
  const hashMatch = window.location.hash.match(/invite=([^&]+)/);
  if (hashMatch) {
    try { pendingUrlInvite = decodeURIComponent(hashMatch[1]); } catch { pendingUrlInvite = hashMatch[1]; }
    try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch { /* ignore */ }
  }
}

const bootOperator = document.getElementById('boot-operator');
window.__finalizeBootName = () => {
  const agentName = resolveAgentName(bootOperator?.value);
  player.agentName = agentName;
  multiplayer.setLocalName(agentName);
  bootOperator?.blur?.();
  player.setInputEnabled(true);
  controls.enabled = true;
  if (pendingUrlInvite) {
    const inv = pendingUrlInvite;
    pendingUrlInvite = null;
    setTimeout(() => multiplayer.open('join', { prefillInvite: inv }), 450);
  }
};
const typed = bootOperator?.value.trim();
if (typed) {
  player.agentName = typed;
  multiplayer.setLocalName(typed);
}
bootOperator?.addEventListener('input', () => {
  const trimmed = bootOperator.value.trim();
  if (!trimmed) return;
  player.agentName = trimmed;
  multiplayer.setLocalName(trimmed);
});

const worldIO = new WorldIO({
  terrain, player, avatar, avatarEditor: avatarState, skyEditor: skyState, blocks, primitives, worldModels, renderer,
  multiplayer, scene, modelsUrl: AVATAR_MODELS, clouds,
  getAgentName: () => player.agentName,
});

// Automatically apply worlds pushed by a Dedicated Server (or host) without overwriting local avatar.
multiplayer.onWorldImport = async (worldData) => {
  const res = await worldIO.importWorldData(worldData, ['terrain', 'atmosphere', 'objects']);
  if (res.imported.includes('terrain')) {
    rebuildVegetation?.();
  }
  syncEnvironmentLighting?.();
  return res;
};

// ---- alt-click camera focus -------------------------------------------
// Alt + left-click sets the orbit pivot to the clicked world point (terrain
// or a block) and suspends the avatar-chase so you can orbit around it.
// Escape recenters the camera back on the avatar.
{
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.altKey) return;
    ndc.x = (e.clientX / innerWidth) * 2 - 1;
    ndc.y = -(e.clientY / innerHeight) * 2 + 1;
    ray.setFromCamera(ndc, camera);
    const targets = [avatar.group, ...blocks.meshes(), ...primitives.meshes(), ...worldModels.meshes()];
    if (terrain.group.visible) targets.unshift(terrain.terrainMesh);
    const hit = ray.intersectObjects(targets, true)[0];
    if (hit) player.setFocusPoint(hit.point);
  }, true);
}

// Escape recenters the camera behind the avatar.
addEventListener('keydown', (e) => {
  if (e.code !== 'Escape') return;
  const tag = e.target?.tagName || '';
  const activeTag = document.activeElement?.tagName || '';
  if (
    !player.inputEnabled
    || /INPUT|SELECT|TEXTAREA/.test(tag)
    || /INPUT|SELECT|TEXTAREA/.test(activeTag)
    || e.target?.isContentEditable
    || document.activeElement?.isContentEditable
  ) return;
  if (!player.clearFocus()) player.recenterBehind();
}, true);

// ---- loop -------------------------------------------------------------
addEventListener('resize', () => {
  if (renderer.xr.isPresenting) return; // XR framebuffer owns the viewport
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

const spaceFogColor = new THREE.Color(0x010206);
const spaceBlendFogColor = new THREE.Color();
let currentSpaceFactor = 0.0;
let worldSurfaceHiddenForSpace = false;
let savedVegVisibleBeforeSpace = true;

syncEnvironmentLighting = () => {
  worldSunDirection.copy(sky.material.uniforms.sunPosition.value).normalize();
  const elevationMix = THREE.MathUtils.clamp(
    (skyState.elevation - ELEVATION_MIN) / (ELEVATION_MAX - ELEVATION_MIN), 0, 1,
  );
  const intensity = THREE.MathUtils.lerp(skyState.envIntensityMin, skyState.envIntensityMax, elevationMix);
  scene.environmentIntensity = intensity;
  for (const m of envMaterials) m.envMapIntensity = intensity;

  const daylight = THREE.MathUtils.smoothstep(worldSunDirection.y, -0.04, 0.22);
  const moonDir = celestialBodies.getMoonDirection(moonDirScratch);
  const moonFullness = celestialBodies.getMoonFullness();
  const moonAbove = THREE.MathUtils.smoothstep(moonDir.y, -0.02, 0.14);
  const nightFactor = 1.0 - daylight;

  // Smoothly transition aerial perspective horizon fog color across day -> sunset -> twilight -> midnight.
  const sunY = worldSunDirection.y;
  const sunsetMix = THREE.MathUtils.smoothstep(sunY, -0.06, 0.05) * (1.0 - THREE.MathUtils.smoothstep(sunY, 0.06, 0.28));
  const twilightMix = THREE.MathUtils.smoothstep(sunY, -0.16, -0.04) * (1.0 - THREE.MathUtils.smoothstep(sunY, -0.02, 0.08));
  airFogColor.copy(nightHorizonColor)
    .lerp(twilightHorizonColor, twilightMix)
    .lerp(dayHorizonColor, daylight)
    .lerp(sunsetHorizonColor, sunsetMix * 0.85);

  // Keep IBL softly dimmed at night, and maintain crisp orbital starlight/sunlight IBL in outer space!
  const nightIbl = THREE.MathUtils.lerp(0.10, 0.26, moonFullness * moonAbove);
  const groundEnv = THREE.MathUtils.lerp(nightIbl, intensity, daylight);
  const orbitalEnv = Math.max(groundEnv, THREE.MathUtils.lerp(0.36, 0.72, daylight));
  const effectiveEnv = THREE.MathUtils.lerp(groundEnv, orbitalEnv, currentSpaceFactor);
  scene.environmentIntensity = effectiveEnv;
  for (const m of envMaterials) m.envMapIntensity = effectiveEnv;

  sunTarget.position.copy(avatar.group.position);
  sunTarget.updateMatrixWorld();
  if (daylight > 0.02 || currentSpaceFactor > 0.5) {
    sunLight.position.copy(sunTarget.position).addScaledVector(worldSunDirection, 320);
    const spaceSunPower = Math.max(daylight, currentSpaceFactor * 0.85);
    sunLight.intensity = 2.6 * spaceSunPower;
    sunLight.color.copy(sunWarmColor).lerp(sunDayColor, Math.max(THREE.MathUtils.smoothstep(worldSunDirection.y, 0.08, 0.55), currentSpaceFactor));
  } else {
    // Real moonlight casting silvery-amber directional illumination from the Moon!
    sunLight.position.copy(sunTarget.position).addScaledVector(moonDir, 320);
    sunLight.intensity = (0.14 + 0.58 * moonFullness) * moonAbove * nightFactor;
    const moonHorizon = 1.0 - THREE.MathUtils.smoothstep(moonDir.y, 0.02, 0.24);
    sunLight.color.copy(moonSilverColor).lerp(moonHarvestColor, moonHorizon);
  }
  sunLight.target.updateMatrixWorld();

  terrain.setSunDirection(worldSunDirection);
  terrain.setMoonLight(moonDir, 0.25 + 0.95 * moonFullness);
  vegetation.setSunDirection(worldSunDirection);
  vegetation.setMoonLight(moonDir, 0.25 + 0.95 * moonFullness);
  clouds.setSunDirection(worldSunDirection);
  clouds.setMoonLight(moonDir, moonFullness);
  // Feed the sky sun to the celestial dome for smooth twilight emergence.
  celestialBodies.setSkySun(worldSunDirection);
};
syncWorldWind = ({ directionDeg = worldWind.directionDeg, speed = worldWind.speed } = {}) => {
  worldWind.directionDeg = directionDeg;
  worldWind.speed = speed;
  const rad = THREE.MathUtils.degToRad(directionDeg);
  worldWind.direction.set(Math.cos(rad), Math.sin(rad)).normalize();
  terrain.setWindDirection(worldWind.direction);
  // SkyEditor cloud wind speed is 0..0.15 (default 0.08); map to 0..9.4 m/s ocean wind.
  terrain.setWindSpeed(worldWind.speed * 62.5);
  vegetation.setWindDirection(worldWind.direction);
  vegetation.setWindSpeed(worldWind.speed);
  clouds.setWindDirection(worldWind.direction);
  clouds.setWindSpeed(worldWind.speed);
  precipitation.setWindDirection(worldWind.direction);
  precipitation.setWindSpeed(worldWind.speed);
};
syncEnvironmentLighting();
syncWorldWind();

const SURFACE_SPACE_CUTOFF_Y = 145;
const _spaceObjPos = new THREE.Vector3();
const syncSpaceSurfaceObjects = (hideGround) => {
  for (const rec of worldModels.items) {
    rec.object.visible = Boolean(rec.visible) && (!hideGround || rec.object.position.y >= SURFACE_SPACE_CUTOFF_Y);
  }
  for (const b of blocks.blocks) {
    if (!hideGround) {
      b.mesh.visible = true;
    } else {
      b.mesh.getWorldPosition(_spaceObjPos);
      b.mesh.visible = _spaceObjPos.y >= SURFACE_SPACE_CUTOFF_Y;
    }
  }
  if (primitives?.groups) {
    for (const g of primitives.groups.values()) {
      g.group.visible = !hideGround || g.group.position.y >= SURFACE_SPACE_CUTOFF_Y;
    }
  }
  if (primitives?.items) {
    for (const p of primitives.items.values()) {
      if (p.parentId) continue;
      p.mesh.visible = !hideGround || p.mesh.position.y >= SURFACE_SPACE_CUTOFF_Y;
    }
  }
};

const timer = new THREE.Timer();
const fpsEl = document.getElementById('topbar-fps');
const uwShallowFog = new THREE.Color();
const uwDeepFog = new THREE.Color();
const uwTargetFog = new THREE.Color();
let fpsFrames = 0;
let fpsAccum = 0;
let firstFramePainted = false;
let webmcp = null;
renderer.setAnimationLoop((timestamp) => {
  timer.update(timestamp);
  const dt = timer.getDelta();
  const elapsed = timer.getElapsed();
  fpsFrames += 1;
  fpsAccum += dt;
  if (fpsAccum >= 0.5) {
    window.__fps = Math.round(fpsFrames / fpsAccum);
    if (fpsEl) fpsEl.textContent = String(window.__fps);
    fpsFrames = 0;
    fpsAccum = 0;
  }
  // ---- Seamless Troposphere -> Stratosphere -> Outer Space Orbital Transition ----
  // Fly above the clouds (~130m) and watch the blue sky deepen to pure space black,
  // 360° stars/Milky Way/planets emerge, and clouds + island dissolve cleanly beneath you
  // so you reach pure unobstructed outer space (~255m+) to build orbital space stations!
  const xrPresenting = renderer.xr.isPresenting;
  const cameraWorld = xrPresenting ? xrHeadWorld(xrHeadPos) : camera.position;
  const altY = Math.max(cameraWorld.y, avatar.group.position.y);
  currentSpaceFactor = THREE.MathUtils.smoothstep(altY, 130, 238);
  const cloudSpaceFade = 1.0 - THREE.MathUtils.smoothstep(altY, 142, 224);
  const surfaceMistT = THREE.MathUtils.smoothstep(altY, 148, 250);
  const hideSurface = altY >= 254;

  if (sky.material?.uniforms?.spaceFactor) {
    sky.material.uniforms.spaceFactor.value = currentSpaceFactor;
  }
  celestialBodies.setSpaceFactor?.(currentSpaceFactor);
  clouds.setSpaceFade?.(cloudSpaceFade);

  if (hideSurface !== worldSurfaceHiddenForSpace) {
    worldSurfaceHiddenForSpace = hideSurface;
    if (hideSurface) {
      savedVegVisibleBeforeSpace = vegetation.group.visible;
      terrain.group.visible = false;
      if (terrain.oceanSkirtMesh) terrain.oceanSkirtMesh.visible = false;
      vegetation.group.visible = false;
    } else {
      terrain.group.visible = true;
      if (terrain.oceanSkirtMesh) terrain.oceanSkirtMesh.visible = terrain.waterEnabled;
      vegetation.group.visible = savedVegVisibleBeforeSpace;
    }
    syncSpaceSurfaceObjects(hideSurface);
  } else if (hideSurface) {
    // Also hide any newly synced/spawned ground-level objects while remaining in orbit
    syncSpaceSurfaceObjects(true);
  }

  if (!hideSurface) {
    terrain.update(elapsed); // animate the water
    vegetation.update(elapsed);
  }
  syncEnvironmentLighting();
  avatar.update(dt);                 // pose, physics, blink, look-at
  if (!hideSurface) vegetation.setInteractor(avatar.group.position); // real-time grass parting around avatar!
  if (xrPresenting) readXRInput(dt); // sticks -> locomotion, gaze yaw, snap turn
  player.update(dt);                 // movement, grounding, chase camera
  if (xrPresenting) {
    syncXRRig();                     // capsule -> XR camera rig
    arcTeleporter.update(dt, elapsed);
  }
  multiplayer.update(dt);            // broadcast local pose to peers
  multiplayer.tickRemotes(dt);       // interpolate remote avatars
  worldIO.tickAgents(dt);            // imported agent avatars
  primitives.update(dt);             // WebMCP primitive spin/bob animations
  worldModels.update(dt);            // GLB world object ambient animations
  webmcp?.update?.(dt);              // speech bubbles, speaking lip-sync, & live emotes
  sky.position.copy(cameraWorld);    // keep the skydome centered on the camera
  celestialBodies.update(elapsed);
  if (cloudSpaceFade > 0.003) clouds.update(dt);
  if (altY < 145) precipitation.update(dt);
  if (!xrPresenting) updateDepthOfField(dt, player.flying || currentSpaceFactor > 0.2);

  // Dynamic underwater immersion: sample live ocean wave surface above camera
  // and smoothly engage deep aquatic Beer-Lambert fog + sunlight shafts.
  const camWaterY = terrain.waterEnabled ? terrain.getWaterSurfaceHeight(cameraWorld.x, cameraWorld.z) : -9999;
  const submergeDepth = terrain.waterEnabled ? Math.max(0, camWaterY - cameraWorld.y) : 0;
  const uwBlend = THREE.MathUtils.smoothstep(submergeDepth, 0.0, 0.22);
  const uwDay = THREE.MathUtils.smoothstep(worldSunDirection.y, -0.06, 0.24);
  uUnderwater.value = uwBlend;
  uUnderwaterDepth.value = submergeDepth;
  uUnderwaterDaylight.value = uwDay;

  if (uwBlend > 0.001) {
    const dark = terrain.waterDarkness ?? 0.42;
    const depthT = THREE.MathUtils.clamp(submergeDepth / 14.0, 0, 1);
    uwShallowFog.setRGB(
      THREE.MathUtils.lerp(0.03, 0.05, dark),
      THREE.MathUtils.lerp(0.32, 0.16, dark),
      THREE.MathUtils.lerp(0.42, 0.19, dark),
    );
    uwDeepFog.setRGB(
      THREE.MathUtils.lerp(0.006, 0.015, dark),
      THREE.MathUtils.lerp(0.085, 0.055, dark),
      THREE.MathUtils.lerp(0.16, 0.065, dark),
    );
    uwTargetFog.copy(uwShallowFog).lerp(uwDeepFog, depthT).multiplyScalar(THREE.MathUtils.lerp(0.14, 1.0, uwDay));
    beerFogColor.value.copy(airFogColor).lerp(uwTargetFog, uwBlend);
    beerFogDensity.value = THREE.MathUtils.lerp(AIR_FOG_DENSITY, 0.044 + dark * 0.045, uwBlend);
    scene.background.copy(beerFogColor.value);
  } else if (currentSpaceFactor > 0.001) {
    // Smoothly darken fog into deep space black so the island, ocean & ground objects dissolve
    // invisibly from 148m -> 254m; in orbit keep a subtle deep-space far fade so distant objects
    // softly fade into black instead of popping (sky dome & stars ignore scene fog).
    spaceBlendFogColor.copy(airFogColor).lerp(spaceFogColor, currentSpaceFactor);
    beerFogColor.value.copy(spaceBlendFogColor);
    if (hideSurface) {
      beerFogDensity.value = 0.0024;
    } else {
      beerFogDensity.value = THREE.MathUtils.lerp(AIR_FOG_DENSITY, 0.038, surfaceMistT * surfaceMistT);
    }
    scene.background.copy(spaceBlendFogColor);
  } else {
    beerFogColor.value.copy(airFogColor);
    beerFogDensity.value = AIR_FOG_DENSITY;
    scene.background.copy(airFogColor);
  }

  if (xrPresenting) {
    // Post-processing renders a single mono view, so while presenting we
    // draw the scene directly for correct per-eye stereo.
    renderer.render(scene, camera);
  } else {
    postProcessing.render();
  }
  if (!firstFramePainted) {
    firstFramePainted = true;
    window.__bootReady?.();
  }
});

window.__bootProgress?.(0.94, 'Entering world');

webmcp = await installGlobalSpaceWebMCP({
  scene,
  terrain,
  vegetation,
  rebuildVegetation,
  player,
  avatar,
  avatarState,
  blocks,
  primitives,
  worldModels,
  inventory,
  multiplayer,
  bindPBREnvironment,
  camera,
  controls,
  skyState,
  celestialBodies,
  clouds,
  precipitation,
  renderer,
  dofPass,
  setDofEnabled: (on) => cameraState.setState({ dofEnabled: Boolean(on) }),
  cameraState,
  worldIO,
  syncWorldWind,
  worldWind,
  getSpaceFactor: () => currentSpaceFactor,
});

window.__dbg = { player, avatar, avatarState, blocks, primitives, worldModels, inventory, multiplayer, skyState, cameraState, worldIO, camera, controls, terrain, vegetation, clouds, precipitation, celestialBodies, sunLight, sunTarget, renderer, dofPass, beerFogDensity, worldWind, worldSunDirection, webmcp, xr: { state: xrState, rig: xrRig, teleporter: arcTeleporter, start: startXRSession, end: endXRSession } }; // TEMP debug handle
