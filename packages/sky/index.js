/**
 * global-space-sky - Three.js WebGPU/TSL sky, sun helpers, and fast 2.5D sky-volume clouds.
 *
 * Peer dependency: the host app must resolve `three` and `three/addons/`.
 */

import * as THREE from 'three/webgpu';
import {
  Fn, uniform, texture, texture3D, instancedBufferAttribute,
  vec2, vec3, vec4, float, int,
  abs, max, min, mix, clamp as nodeClamp, smoothstep as nodeSmoothstep, dot, normalize, length, pow, exp, sin, cos, sqrt, fract, oneMinus,
  If, Loop, Break, Discard, positionLocal, positionWorld, positionView, cameraPosition, uv, screenCoordinate,
} from 'three/tsl';
import { getCloudVolumes } from './cloudVolumes.js';

export const DEFAULT_SKY_SCALE = 450;
export const DEFAULT_TURBIDITY = 8;
export const DEFAULT_RAYLEIGH = 2.2;
export const DEFAULT_MIE_COEFFICIENT = 0.005;
export const DEFAULT_MIE_DIRECTIONAL_G = 0.8;
export const DEFAULT_EXPOSURE = 0.6;
export const DEFAULT_SUN_POSITION = [0.45, 0.86, 0.24];
export const DEFAULT_ENV_INTENSITY_MIN = 1.0;
export const DEFAULT_ENV_INTENSITY_MAX = 2.0;
export const DEFAULT_SUN_BALL_DISTANCE = DEFAULT_SKY_SCALE * 0.92;
export const DEFAULT_SUN_BALL_RADIUS = 12;
export const DEFAULT_SUN_BALL_COLOR = 0xfff7df;
export const DEFAULT_SUN_BALL_HORIZON_COLOR = 0xff6a24;
export const ELEVATION_MIN = -20;
export const ELEVATION_MAX = 90;

const FADE_MS = 280;


const CLOUD_DEFAULTS = {
  enabled: true,
  renderMode: 'volume',
  altitude: 85,
  opacity: 0.96,
  tile: 6,
  drawDistance: 680,
  cloudColor: new THREE.Color(0xf8fbff),
  autoTint: true,
  coverage: 0.58,
  noiseScale: 0.012,
  detailStrength: 0.45,
  holes: 0.52,
  cloudType: 0.58,
  cloudBanks: 0.72,
  sharpness: 0.42,
  wispiness: 0.48,
  darkness: 0,
  cirrus: 0.38,
};

export const DEFAULT_CLOUD_SETTINGS = Object.freeze({
  enabled: CLOUD_DEFAULTS.enabled,
  renderMode: CLOUD_DEFAULTS.renderMode,
  altitude: CLOUD_DEFAULTS.altitude,
  opacity: CLOUD_DEFAULTS.opacity,
  tile: CLOUD_DEFAULTS.tile,
  drawDistance: CLOUD_DEFAULTS.drawDistance,
  cloudColor: CLOUD_DEFAULTS.cloudColor.getHex(),
  autoTint: CLOUD_DEFAULTS.autoTint,
  coverage: CLOUD_DEFAULTS.coverage,
  noiseScale: CLOUD_DEFAULTS.noiseScale,
  detailStrength: CLOUD_DEFAULTS.detailStrength,
  holes: CLOUD_DEFAULTS.holes,
  cloudType: CLOUD_DEFAULTS.cloudType,
  cloudBanks: CLOUD_DEFAULTS.cloudBanks,
  sharpness: CLOUD_DEFAULTS.sharpness,
  wispiness: CLOUD_DEFAULTS.wispiness,
  darkness: CLOUD_DEFAULTS.darkness,
  cirrus: CLOUD_DEFAULTS.cirrus,
});

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function floorMod(n, m) {
  return ((n % m) + m) % m;
}

function vectorFrom(value, fallback = DEFAULT_SUN_POSITION) {
  if (value?.isVector3) return value.clone();
  if (Array.isArray(value)) return new THREE.Vector3(value[0], value[1], value[2]);
  if (value && Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z)) {
    return new THREE.Vector3(value.x, value.y, value.z);
  }
  return new THREE.Vector3(fallback[0], fallback[1], fallback[2]);
}

function colorFrom(value, fallback) {
  if (value?.isColor) return value.clone();
  return new THREE.Color(value ?? fallback);
}

function normalizeCloudParams(options = {}) {
  return {
    ...CLOUD_DEFAULTS,
    ...options,
    cloudColor: colorFrom(options.cloudColor, CLOUD_DEFAULTS.cloudColor),
  };
}

function uniformProxy(node) {
  return {
    get value() { return node.value; },
    set value(next) {
      if (node.value?.copy && next?.isColor) node.value.copy(next);
      else if (node.value?.copy && next?.isVector2) node.value.copy(next);
      else if (node.value?.copy && next?.isVector3) node.value.copy(next);
      else node.value = next;
    },
  };
}

function assignUniform(material, name, node) {
  if (!material.userData.uniforms) material.userData.uniforms = {};
  material.uniforms = material.userData.uniforms;
  material.userData.uniforms[name] = uniformProxy(node);
  return node;
}

function createSolidTexture(r = 255, g = 255, b = 255, a = 255) {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
// --- AAA State-of-the-Art Volumetric Cloud Engine (WebGPU / WebGL2 TSL) ---
//
// Features:
//   - 3 one-time CPU-baked volumes from ./cloudVolumes.js (64^3 Perlin-Worley
//     shape volume, 32^3 high-frequency curl/Worley erosion detail volume,
//     256x256 seamless macro weather/type/cirrus/moisture atlas)
//   - Exact 3D curved-Earth ray-slab intersection supporting ALL camera heights:
//     looking UP from the ground, flying RIGHT THROUGH dense cumulus canyons
//     with smooth near-lens vapor immersion, AND cruising ABOVE a sunlit sea
//     of billowing cloud tops looking down over the island & ocean!
//   - Adaptive empty-space skipping (2x coarse stride in clear air -> fine
//     detail marching inside cloud puffs + early transmittance exit)
//   - Oz/Wrenninge 3-octave energy-conserving multiple scattering + Dual-Lobe
//     Henyey-Greenstein silver linings + Nubis Beer-Powder crisp rims
//   - Full diurnal lighting: crisp sunlit ivory daytime, fiery gold/violet-rose
//     sunsets, AND real moonlight silver-lining illumination synced to the Moon!
//   - Energy-conserving Hillaire analytical step integration (zero step-popping!)
//   - High-altitude wind-combed cirrus ice layer & directional horizon mist fade.

const CLOUD_MAX_STEPS = 72;
const CLOUD_EARTH_CURVATURE_INV = 1.0 / 34000.0;

function tslRemap(val, oldMin, oldMax, newMin, newMax) {
  return newMin.add(val.sub(oldMin).div(max(oldMax.sub(oldMin), 0.0001)).mul(newMax.sub(newMin)));
}

// Low-discrepancy Jimenez IGN jitter ONLY for ray start offset (deterministic
// light march prevents any corduroy hatching while IGN eliminates white-noise edge speckles!).
function cloudHashJitter() {
  return fract(float(52.9829189).mul(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715)))));
}

// Sculpted vertical cloud density profile driven by spatially varying cloud type:
//   0.0 = flat stratocumulus sheet, 0.5 = plump cumulus humilis,
//   1.0 = towering cumulus congestus / cumulonimbus domes.
function cloudHeightProfile(h, localType) {
  const flatBase = nodeSmoothstep(0.0, 0.13, h);
  const topHeight = mix(float(0.46), float(1.0), localType);
  const roundedCrown = oneMinus(nodeSmoothstep(topHeight.mul(0.46), topHeight, h));
  // Slight anvil broadening near towering tops for dramatic cumulonimbus crowns.
  const anvilFlare = nodeSmoothstep(0.68, 0.92, h).mul(localType).mul(0.18);
  return nodeClamp(flatBase.mul(roundedCrown).add(anvilFlare.mul(roundedCrown)), 0.0, 1.0);
}

// Coarse base cloud density (2 fetches: 2D weather + 3D 64^3 shape volume).
// Shared between adaptive empty-space skipping and the primary view march.
function sampleCloudBase(u, p, camXZ, shapeTex, weatherTex) {
  const dXZ = p.xz.sub(camXZ);
  const horizDist2 = dot(dXZ, dXZ);
  // Subtle planetary curvature drops distant clouds smoothly toward the horizon.
  const effY = p.y.add(horizDist2.mul(CLOUD_EARTH_CURVATURE_INV));
  const h = nodeClamp(effY.sub(u.uAltitude).div(u.uThickness), 0.0, 1.0);

  // Macro weather map (R = banks coverage, G = cloud type, B = cirrus, A = moisture).
  const weatherUV = p.xz.sub(u.uWindOffset.xz).mul(u.uWeatherScale);
  const weather = texture(weatherTex, weatherUV);
  const wCov = weather.r;
  const wType = weather.g;
  const wMoist = weather.a;

  const localType = nodeClamp(mix(wType, u.uCloudType, 0.45), 0.0, 1.0);
  const hProfile = cloudHeightProfile(h, localType);

  // Effective coverage blends uniform coverage with distinct macro cumulus islands
  // separated by crisp blue-sky canyons (not a flat overcast blanket!).
  const macroBanks = nodeSmoothstep(0.18, 0.86, wCov);
  const bankCov = mix(u.uCoverage.mul(0.88), macroBanks.mul(u.uCoverage).mul(1.38), u.uCloudBanks);
  const dimensional = nodeClamp(hProfile.mul(bankCov), 0.0, 1.0);

  // Altitude wind shear leans cloud tops gracefully downwind.
  const shearXZ = u.uWindDir.mul(h.mul(u.uThickness).mul(0.24));
  const pCloud = vec3(
    p.x.sub(u.uWindOffset.x).add(shearXZ.x),
    effY.sub(u.uAltitude),
    p.z.sub(u.uWindOffset.z).add(shearXZ.y),
  );

  const baseDensity = float(0.0).toVar();
  If(dimensional.greaterThan(0.015), () => {
    const shapeSample = texture3D(shapeTex, pCloud.mul(u.uShapeScale));
    const lowFreqFbm = shapeSample.g.mul(0.625).add(shapeSample.b.mul(0.25)).add(shapeSample.a.mul(0.125));
    // Nubis shape dilation: puffy billowing domes carved by 3 Worley octaves.
    const baseShape = nodeClamp(
      tslRemap(shapeSample.r, oneMinus(lowFreqFbm).mul(-0.32), float(1.0), float(0.0), float(1.0)),
      0.0,
      1.0,
    );
    // Smooth, velvety density ramp at cloud skins eliminates hard raymarch terrace slices!
    const threshold = oneMinus(dimensional);
    const raw = nodeClamp(baseShape.sub(threshold).div(max(dimensional, 0.22)), 0.0, 1.0);
    const shaped = pow(raw, mix(float(1.25), float(0.82), u.uSharpness));
    baseDensity.assign(shaped.mul(nodeSmoothstep(0.01, 0.40, dimensional)));
  });

  return { baseDensity, h, pCloud, localType, wMoist, bankCov };
}

// Fast 1-fetch light-march density tap (reuses weather bankCov/localType along short sun/moon ray).
function sampleCloudLightTap(u, p, camXZ, shapeTex, bankCov, localType) {
  const dXZ = p.xz.sub(camXZ);
  const effY = p.y.add(dot(dXZ, dXZ).mul(CLOUD_EARTH_CURVATURE_INV));
  const h = nodeClamp(effY.sub(u.uAltitude).div(u.uThickness), 0.0, 1.0);
  const hProfile = cloudHeightProfile(h, localType);
  const dimensional = nodeClamp(hProfile.mul(bankCov), 0.0, 1.0);

  const density = float(0.0).toVar();
  If(dimensional.greaterThan(0.02), () => {
    const shearXZ = u.uWindDir.mul(h.mul(u.uThickness).mul(0.24));
    const pCloud = vec3(
      p.x.sub(u.uWindOffset.x).add(shearXZ.x),
      effY.sub(u.uAltitude),
      p.z.sub(u.uWindOffset.z).add(shearXZ.y),
    );
    const shapeSample = texture3D(shapeTex, pCloud.mul(u.uShapeScale));
    const lowFreqFbm = shapeSample.g.mul(0.625).add(shapeSample.b.mul(0.25)).add(shapeSample.a.mul(0.125));
    const baseShape = nodeClamp(
      tslRemap(shapeSample.r, oneMinus(lowFreqFbm).mul(-0.32), float(1.0), float(0.0), float(1.0)),
      0.0,
      1.0,
    );
    const raw = nodeClamp(baseShape.sub(oneMinus(dimensional)).div(max(dimensional, 0.22)), 0.0, 1.0);
    density.assign(raw.mul(nodeSmoothstep(0.01, 0.40, dimensional)));
  });
  return density;
}

// Full fine-detail cloud density with high-frequency 32^3 curl-Worley edge erosion
// (only runs inside non-empty cloud voxels — keeps close-up fly-throughs razor-crisp!).
function sampleCloudFine(u, baseInfo, dist, detailTex) {
  const fine = float(0.0).toVar();
  If(baseInfo.baseDensity.greaterThan(0.002), () => {
    // Slow convective upward boil inside cumulus towers.
    const boil = vec3(0.0, u.uTime.mul(-0.014), 0.0);
    const detCoord = baseInfo.pCloud.mul(u.uDetailScale).add(boil);
    const det = texture3D(detailTex, detCoord);
    const detailFbm = det.r.mul(0.625).add(det.g.mul(0.25)).add(det.b.mul(0.125));
    // Curl-like wispy turbulence shift near lower skirts, crisp cauliflower tops above.
    const heightBlend = nodeClamp(baseInfo.h.mul(3.2), 0.0, 1.0);
    const detailMod = mix(detailFbm, oneMinus(detailFbm), heightBlend);
    const wispBoost = mix(float(0.88), float(1.16), det.a);

    // Erode delicately at far horizon distances so clouds never shimmer; carve
    // crisp cauliflower puffs along boundaries while keeping interior cores solid.
    const distAtten = oneMinus(nodeSmoothstep(280.0, 680.0, dist).mul(0.65));
    const edgeFocus = oneMinus(nodeSmoothstep(0.28, 0.85, baseInfo.baseDensity).mul(0.72));
    const erodeAmt = mix(0.22, 0.52, u.uHoles)
      .mul(edgeFocus)
      .mul(distAtten)
      .mul(mix(0.84, 1.18, u.uWispiness));

    const eroded = nodeClamp(
      tslRemap(baseInfo.baseDensity, oneMinus(detailMod).mul(erodeAmt), float(1.0), float(0.0), float(1.0)),
      0.0,
      1.0,
    );
    const moistureBoost = mix(0.88, 1.38, baseInfo.wMoist);
    fine.assign(nodeClamp(eroded.mul(wispBoost).mul(moistureBoost), 0.0, 1.0));
  });
  return fine;
}

function createSkyVolumeCloudMaterial(color, opacity, coverage, darkness, detailStrength, holes, cloudType, cloudBanks, sharpness, wispiness) {
  const material = new THREE.MeshBasicNodeMaterial();
  material.transparent = true;
  material.depthWrite = false;
  material.depthTest = true;
  material.side = THREE.BackSide;
  material.toneMapped = false;
  material.fog = false;

  const u = {
    uColor: assignUniform(material, 'uColor', uniform(color.clone())),
    uOpacity: assignUniform(material, 'uOpacity', uniform(opacity)),
    uCoverage: assignUniform(material, 'uCoverage', uniform(coverage)),
    uDetailStrength: assignUniform(material, 'uDetailStrength', uniform(detailStrength)),
    uHoles: assignUniform(material, 'uHoles', uniform(holes)),
    uCloudType: assignUniform(material, 'uCloudType', uniform(cloudType)),
    uCloudBanks: assignUniform(material, 'uCloudBanks', uniform(cloudBanks)),
    uSharpness: assignUniform(material, 'uSharpness', uniform(sharpness)),
    uWispiness: assignUniform(material, 'uWispiness', uniform(wispiness)),
    uScale: assignUniform(material, 'uScale', uniform(0.0024)),
    uShapeScale: assignUniform(material, 'uShapeScale', uniform(0.0046)),
    uDetailScale: assignUniform(material, 'uDetailScale', uniform(0.022)),
    uWeatherScale: assignUniform(material, 'uWeatherScale', uniform(0.00072)),
    uTime: assignUniform(material, 'uTime', uniform(0)),
    uSunDirection: assignUniform(material, 'uSunDirection', uniform(new THREE.Vector3(...DEFAULT_SUN_POSITION).normalize())),
    uLightDir: assignUniform(material, 'uLightDir', uniform(new THREE.Vector3(...DEFAULT_SUN_POSITION).normalize())),
    uSunColor: assignUniform(material, 'uSunColor', uniform(new THREE.Color(0xfff4de))),
    uLightColor: assignUniform(material, 'uLightColor', uniform(new THREE.Color(0xfff4de))),
    uShadowColor: assignUniform(material, 'uShadowColor', uniform(new THREE.Color(0x6b8cb8))),
    uSkyTopColor: assignUniform(material, 'uSkyTopColor', uniform(new THREE.Color(0x7fb4ea))),
    uSkyBotColor: assignUniform(material, 'uSkyBotColor', uniform(new THREE.Color(0x526d8c))),
    uFogColor: assignUniform(material, 'uFogColor', uniform(new THREE.Color(0xaac4dc))),
    uHorizonSunColor: assignUniform(material, 'uHorizonSunColor', uniform(new THREE.Color(0xffe0b8))),
    uDarkness: assignUniform(material, 'uDarkness', uniform(darkness)),
    uNightFactor: assignUniform(material, 'uNightFactor', uniform(0)),
    uSunsetFactor: assignUniform(material, 'uSunsetFactor', uniform(0)),
    uWindOffset: assignUniform(material, 'uWindOffset', uniform(new THREE.Vector3())),
    uWindDir: assignUniform(material, 'uWindDir', uniform(new THREE.Vector2(0.98, 0.2).normalize())),
    uCirrus: assignUniform(material, 'uCirrus', uniform(CLOUD_DEFAULTS.cirrus)),
    uRadius: assignUniform(material, 'uRadius', uniform(CLOUD_DEFAULTS.drawDistance)),
    uMaxDist: assignUniform(material, 'uMaxDist', uniform(960)),
    uThickness: assignUniform(material, 'uThickness', uniform(92)),
    uAltitude: assignUniform(material, 'uAltitude', uniform(CLOUD_DEFAULTS.altitude)),
  };

  const { shapeTex, detailTex, weatherTex } = getCloudVolumes();

  material.fragmentNode = Fn(() => {
    const cam = cameraPosition;
    const viewDir = normalize(positionWorld.sub(cam));
    const camXZ = cam.xz;
    const lightDir = normalize(u.uLightDir);
    const sunDir = normalize(u.uSunDirection);

    const yBot = u.uAltitude;
    const yTop = u.uAltitude.add(u.uThickness);
    const maxDist = u.uMaxDist;

    // Exact 3D Ray-Slab Intersection: handles camera BELOW, INSIDE, AND ABOVE the clouds!
    const safeY = viewDir.y.greaterThanEqual(0.0).select(max(viewDir.y, 0.00025), min(viewDir.y, -0.00025));
    const tBot = yBot.sub(cam.y).div(safeY);
    const tTop = yTop.sub(cam.y).div(safeY);
    const tPlaneNear = min(tBot, tTop);
    const tPlaneFar = max(tBot, tTop);

    const tStart = max(tPlaneNear, float(0.35));
    const tEnd = min(tPlaneFar, maxDist);
    const marchLen = max(tEnd.sub(tStart), float(0.0));

    // Normalized Dual-Lobe Henyey-Greenstein phase (isotropic g=0 -> 1.0):
    // preserves full radiant sunlight across the entire sky while igniting
    // dazzling silver linings when looking toward the Sun or Moon!
    const cosTheta = dot(viewDir, lightDir);
    const hgPhase = (g) => {
      const g2 = g.mul(g);
      return float(1.0).sub(g2).div(pow(max(float(1.0).add(g2).sub(g.mul(cosTheta).mul(2.0)), 0.005), 1.5));
    };
    const dualHG = (g) => mix(hgPhase(g.negate().mul(0.38)), hgPhase(g), 0.72);

    // Precompute 3-octave Oz/Wrenninge phase weights once per pixel!
    // Clamp tight forward lobe so silver linings glow silkily without blowing out.
    const ph0 = min(dualHG(float(0.68)), float(3.4)).mul(0.78);
    const ph1 = min(dualHG(float(0.32)), float(2.2)).mul(0.68);
    const ph2 = dualHG(float(0.10)).mul(0.62);
    const forwardMask = nodeSmoothstep(-0.2, 0.85, cosTheta);

    // Precompute orthogonal basis around lightDir for soft cone-spread light taps.
    const lUp = abs(lightDir.y).greaterThan(0.92).select(vec3(1.0, 0.0, 0.0), vec3(0.0, 1.0, 0.0));
    const lRight = normalize(vec3(
      lUp.y.mul(lightDir.z).sub(lUp.z.mul(lightDir.y)),
      lUp.z.mul(lightDir.x).sub(lUp.x.mul(lightDir.z)),
      lUp.x.mul(lightDir.y).sub(lUp.y.mul(lightDir.x)),
    ));
    const lOrtho = normalize(vec3(
      lightDir.y.mul(lRight.z).sub(lightDir.z.mul(lRight.y)),
      lightDir.z.mul(lRight.x).sub(lightDir.x.mul(lRight.z)),
      lightDir.x.mul(lRight.y).sub(lightDir.y.mul(lRight.x)),
    ));

    const transmittance = float(1.0).toVar();
    const lightEnergy = vec3(0.0).toVar();
    const weightedDist = float(0.0).toVar();
    const weightSum = float(0.0).toVar();

    const jitter = cloudHashJitter();
    // Velvety-yet-solid cumulus extinction: smooth enough at cloud skins to
    // prevent terrace slicing, dense enough for rich sculpted 3D silhouettes.
    const sigmaScale = float(0.095).mul(mix(float(0.85), float(1.25), u.uOpacity));
    const lightSpan = u.uThickness.mul(0.56);

    // --- 1. Volumetric Cumulus Raymarch (Branch-Free Continuous Adaptive Stepping!) ---
    If(marchLen.greaterThan(0.5), () => {
      // Smooth, continuous step progression eliminates BOTH terrace slicing AND
      // thin-silhouette speckle divergence across adjacent pixels!
      const baseStep = nodeClamp(marchLen.div(float(CLOUD_MAX_STEPS * 1.02)), float(1.75), float(8.0));
      const curStep = baseStep.toVar();
      const t = tStart.add(baseStep.mul(jitter)).toVar();

      Loop({ start: int(0), end: int(CLOUD_MAX_STEPS), type: 'int', name: 'i' }, () => {
        If(t.greaterThan(tEnd).or(transmittance.lessThan(0.012)), () => { Break(); });

        const p = cam.add(viewDir.mul(t));
        const baseInfo = sampleCloudBase(u, p, camXZ, shapeTex, weatherTex);

        // Continuous adaptive stride: 1.55x in empty air, smoothly tightening to
        // 1.0x as density rises — zero divergent backtrack jumps or silhouette speckles!
        const strideMul = mix(float(1.55), float(1.0), nodeSmoothstep(0.0, 0.06, baseInfo.baseDensity));
        const stepDist = curStep.mul(strideMul);

        If(baseInfo.baseDensity.greaterThan(0.002), () => {
          const fineD = sampleCloudFine(u, baseInfo, t, detailTex);
          // Smooth near-camera immersion fade (0.5m..8.5m) + far horizon edge fade.
          const nearFade = nodeSmoothstep(0.5, 8.5, t);
          const farFade = oneMinus(nodeSmoothstep(maxDist.mul(0.56), maxDist.mul(0.98), t));
          const d = fineD.mul(nearFade).mul(farFade);

          If(d.greaterThan(0.002), () => {
            // 4-tap deterministic cone-spread light march (zero diagonal pinstripes!).
            const s1 = lightSpan.mul(0.07);
            const s2 = lightSpan.mul(0.19);
            const s3 = lightSpan.mul(0.44);
            const s4 = lightSpan.mul(0.94);

            const l1 = sampleCloudLightTap(u, p.add(lightDir.mul(s1)).add(lRight.mul(s1.mul(0.16))), camXZ, shapeTex, baseInfo.bankCov, baseInfo.localType);
            const l2 = sampleCloudLightTap(u, p.add(lightDir.mul(s2)).add(lOrtho.mul(s2.mul(0.20))), camXZ, shapeTex, baseInfo.bankCov, baseInfo.localType);
            const l3 = sampleCloudLightTap(u, p.add(lightDir.mul(s3)).sub(lRight.mul(s3.mul(0.24))), camXZ, shapeTex, baseInfo.bankCov, baseInfo.localType);
            const l4 = sampleCloudLightTap(u, p.add(lightDir.mul(s4)).sub(lOrtho.mul(s4.mul(0.26))), camXZ, shapeTex, baseInfo.bankCov, baseInfo.localType);

            const optDepth = l1.mul(0.30).add(l2.mul(0.58)).add(l3.mul(0.96)).add(l4.mul(1.42))
              .mul(float(2.15).add(u.uDarkness.mul(1.65)));

            // Oz/Wrenninge 3-octave energy-conserving multiple scattering!
            const ms0 = exp(optDepth.negate()).mul(ph0);
            const ms1 = exp(optDepth.mul(-0.42)).mul(ph1).mul(0.56);
            const ms2 = exp(optDepth.mul(-0.14)).mul(ph2).mul(0.34);
            const multiScatter = ms0.add(ms1).add(ms2);

            // Beer-Powder sugar effect: crisp luminous cauliflower rims + velvety sculpted folds!
            const powder = float(1.0).sub(exp(d.mul(-7.2)).mul(0.55));
            const powderMod = mix(float(1.0), powder, mix(0.68, 0.16, forwardMask));

            // Vertical self-shadowing: sunlit cumulus crowns blaze brightly while dense bases stay cool & sculpted.
            const heightLight = mix(0.46, 1.24, pow(baseInfo.h, 0.62));
            const directTerm = u.uLightColor.mul(multiScatter).mul(powderMod).mul(heightLight);

            // Physical sky-dome & coastal ground-bounce ambient with Nubis interior AO.
            const interiorAO = oneMinus(nodeClamp(baseInfo.baseDensity.mul(0.52), 0.0, 0.52));
            const ambientCol = mix(u.uSkyBotColor, u.uSkyTopColor, pow(baseInfo.h, 0.60));
            const ambientTerm = ambientCol.mul(interiorAO).mul(mix(0.48, 0.96, baseInfo.h));

            const stepRadiance = u.uColor.mul(directTerm.add(ambientTerm));

            // Exact Hillaire analytical step integration: energy-conserving & zero step-popping!
            const sigma = d.mul(sigmaScale);
            const stepT = exp(sigma.mul(stepDist).negate());
            const stepContrib = transmittance.mul(oneMinus(stepT));
            lightEnergy.addAssign(stepRadiance.mul(stepContrib));
            weightedDist.addAssign(t.mul(stepContrib));
            weightSum.addAssign(stepContrib);
            transmittance.mulAssign(stepT);
          });
        });

        t.addAssign(stepDist);
        curStep.mulAssign(1.020);
      });
    });

    // --- 2. High-Altitude Wind-Combed Cirrus Ice Layer (2.5D behind cumulus) ---
    const cirrusAlt = yTop.add(150.0);
    const cirrusMask = u.uCirrus.mul(nodeSmoothstep(0.025, 0.14, viewDir.y));
    If(cirrusMask.greaterThan(0.002).and(cam.y.lessThan(cirrusAlt)).and(transmittance.greaterThan(0.02)), () => {
      const tCir = cirrusAlt.sub(cam.y).div(max(viewDir.y, 0.04));
      const pCir = cam.add(viewDir.mul(tCir));
      const cirUV = pCir.xz.sub(u.uWindOffset.xz.mul(1.75)).mul(u.uWeatherScale.mul(0.75));
      const wCirA = texture(weatherTex, cirUV).b;
      const wCirB = texture(weatherTex, cirUV.mul(vec2(2.3, 1.35)).add(vec2(0.31, 0.17))).b;
      const streaks = nodeSmoothstep(0.16, 0.78, wCirA.mul(0.68).add(wCirB.mul(0.32)));
      const cirFade = oneMinus(nodeSmoothstep(450.0, 2600.0, tCir));
      const cirAlpha = streaks.mul(cirrusMask).mul(cirFade).mul(0.58);

      // Ice crystals scatter forward warmly at sunset and shimmer softly in moonlight!
      const cirPhase = float(0.45).add(pow(max(cosTheta, 0.0), 4.0).mul(0.95));
      const cirCol = u.uLightColor.mul(cirPhase).add(u.uSkyTopColor.mul(0.55));
      lightEnergy.addAssign(transmittance.mul(cirCol).mul(cirAlpha));
      weightedDist.addAssign(min(tCir, maxDist).mul(transmittance).mul(cirAlpha));
      weightSum.addAssign(transmittance.mul(cirAlpha));
      transmittance.mulAssign(oneMinus(cirAlpha));
    });

    const alpha = nodeClamp(oneMinus(transmittance).mul(u.uOpacity), 0.0, 1.0);
    If(alpha.lessThan(0.003), () => { Discard(); });

    // Un-premultiply radiance for clean aerial perspective & filmic tone curve, then output straight alpha.
    let col = lightEnergy.div(max(oneMinus(transmittance), 0.001));

    // Storm / overcast darkness mood control.
    col = mix(col, col.mul(vec3(0.32, 0.37, 0.48)), u.uDarkness.mul(0.82));

    // Directional atmospheric aerial perspective matching the physical sky horizon!
    const avgDist = weightedDist.div(max(weightSum, 0.0001));
    const sunAlign = pow(max(dot(viewDir, sunDir), 0.0), 3.0);
    const horizonMistCol = mix(u.uFogColor, u.uHorizonSunColor, sunAlign.mul(mix(0.35, 0.92, u.uSunsetFactor)));
    const aerialBlend = nodeSmoothstep(maxDist.mul(0.34), maxDist.mul(0.96), avgDist).mul(0.76);
    col = mix(col, horizonMistCol, aerialBlend);

    // Soft filmic shoulder matched to packages/sky's tone curve (creamy highlights, zero blown-out white clipping).
    col = oneMinus(exp(col.mul(-1.18)));

    // Subtle dither prevents 8-bit banding in sunset/twilight gradients.
    col = col.add(vec3(jitter.sub(0.5).mul(1.0 / 180.0)));
    col = nodeClamp(col, vec3(0.0), vec3(1.5));

    return vec4(col, alpha);
  })();

  return material;
}

export class CloudSkyLayer {
  constructor({ scene, camera, sky = null, ...options } = {}) {
    this.scene = scene;
    this.camera = camera;
    this.sky = sky;
    this.params = normalizeCloudParams(options);
    this._mesh = null;
    this._material = null;
    this._autoTintColor = new THREE.Color();
    this._sunColor = new THREE.Color(0xfff4de);
    this._shadowColor = new THREE.Color(0x6b8cb8);
    this._skyTopColor = new THREE.Color(0x7fb4ea);
    this._skyBotColor = new THREE.Color(0x526d8c);
    this._horizonColor = new THREE.Color(0xaac4dc);
    this._horizonSunColor = new THREE.Color(0xffe0b8);
    this._moonDir = new THREE.Vector3(-0.35, 0.45, -0.82).normalize();
    this._moonFullness = 0.72;
    this._moonColor = new THREE.Color(0xa8c4f0);
    this._windX = 0.98;
    this._windZ = 0.2;
    this._windSpeed = 0.04;
    this._windOffset = new THREE.Vector3();
    this._time = 0;
    this._spaceFade = 1;
    this._ready = false;
  }

  /** Smoothly fade volumetric clouds out as the camera climbs into outer space (1 = full, 0 = gone). */
  setSpaceFade(fade = 1) {
    const next = clamp(Number(fade) || 0, 0, 1);
    if (Math.abs(next - this._spaceFade) < 1e-4) return this;
    this._spaceFade = next;
    if (this._material) {
      this._material.uniforms.uOpacity.value = this.params.opacity * this._spaceFade;
    }
    this._syncVisibility();
    return this;
  }

  setWindDirection(direction) {
    const vec = Array.isArray(direction) ? direction : [Number(direction?.x) || 0, Number(direction?.y) || 0];
    const len = Math.hypot(vec[0], vec[1]) || 1;
    this._windX = vec[0] / len;
    this._windZ = vec[1] / len;
    if (this._material) {
      this._material.uniforms.uWindDir.value.set(this._windX, this._windZ);
    }
    return this;
  }

  setWindSpeed(speed) {
    this._windSpeed = Math.max(0, speed);
    return this;
  }

  /** Sync nocturnal cloud illumination & lunar silver-lining to the real celestial Moon. */
  setMoonLight(direction, fullness = 0.72) {
    if (direction) this._moonDir.copy(vectorFrom(direction)).normalize();
    this._moonFullness = clamp(Number(fullness) || 0, 0, 1);
    return this;
  }

  init() {
    if (!this.scene || !this.camera) throw new Error('global-space-sky: CloudSkyLayer requires `scene` and `camera`');
    if (this._ready) return this;
    this._material = createSkyVolumeCloudMaterial(
      this.params.cloudColor,
      this.params.opacity,
      this.params.coverage,
      this.params.darkness,
      this.params.detailStrength,
      this.params.holes,
      this.params.cloudType,
      this.params.cloudBanks,
      this.params.sharpness,
      this.params.wispiness,
    );
    // Unit proxy sphere scaled dynamically based on camera height vs cloud deck
    // (zero geometry reallocations when changing drawDistance or flying through clouds!).
    const geo = new THREE.SphereGeometry(1, 32, 16);
    this._mesh = new THREE.Mesh(geo, this._material);
    this._mesh.name = 'global-space-volumetric-clouds';
    this._mesh.position.copy(this.camera.position);
    this._mesh.scale.setScalar(540);
    this._mesh.frustumCulled = false;
    this._mesh.renderOrder = 2;
    this.scene.add(this._mesh);
    this._ready = true;
    this.applyAtmosphereSettings({});
    return this;
  }

  _syncVisibility() {
    if (this._mesh) this._mesh.visible = this.params.enabled && this._ready && this._spaceFade > 0.003;
  }

  _syncProxyPlacement() {
    if (!this._mesh || !this.camera) return;
    const camY = this.camera.position.y;
    const yBot = this.params.altitude;
    this._mesh.position.copy(this.camera.position);
    if (camY >= yBot - 2.0) {
      // Flying INSIDE or ABOVE the cloud deck: bring the BackSide proxy sphere
      // behind the player's avatar (~6m) yet IN FRONT OF the distant island & ocean
      // below, and render AFTER ocean water (renderOrder 4) so clouds sit cleanly
      // in front of the sea & terrain below!
      const clearance = clamp((camY - 40.0) * 0.42, 14.0, 44.0);
      this._mesh.scale.setScalar(clearance);
      this._mesh.renderOrder = 6;
    } else {
      // On the ground / below cloud base: large sky sphere behind terrain/mountains
      // so hills, cliffs, trees, and avatar occlude distant clouds with MSAA precision.
      this._mesh.scale.setScalar(540);
      this._mesh.renderOrder = 2;
    }
  }

  _syncSunLighting() {
    if (!this._material) return;
    const sun = this.sky?.material?.uniforms?.sunPosition?.value ?? new THREE.Vector3(...DEFAULT_SUN_POSITION).normalize();
    const sunY = clamp(sun.y, -0.35, 1.0);

    // Smooth atmospheric lighting regimes: Day -> Golden Hour / Sunset -> Twilight -> Moonlit Night.
    const day = smoothstep(-0.04, 0.24, sunY);
    const sunset = smoothstep(-0.08, 0.04, sunY) * (1.0 - smoothstep(0.06, 0.34, sunY));
    const twilight = smoothstep(-0.18, -0.04, sunY) * (1.0 - smoothstep(-0.02, 0.10, sunY));
    const night = 1.0 - smoothstep(-0.12, 0.03, sunY);

    // Direct solar radiance: luminous snowy-white cumulus tops at noon -> blazing gold/coral at sunset!
    const sunNoon = new THREE.Color(2.25, 2.18, 2.05);
    const sunGold = new THREE.Color(2.55, 0.98, 0.38);
    const sunDeepSunset = new THREE.Color(1.95, 0.46, 0.18);
    this._sunColor.copy(sunDeepSunset)
      .lerp(sunGold, smoothstep(-0.05, 0.08, sunY))
      .lerp(sunNoon, smoothstep(0.08, 0.38, sunY))
      .multiplyScalar(smoothstep(-0.08, 0.04, sunY));

    // Real nocturnal moonlight (delicate silvery sapphire overhead -> warm harvest amber near horizon).
    const moonAbove = smoothstep(-0.03, 0.14, this._moonDir.y);
    const moonHorizon = 1.0 - smoothstep(0.02, 0.26, this._moonDir.y);
    this._moonColor.setRGB(0.28, 0.38, 0.58)
      .lerp(new THREE.Color(0.62, 0.38, 0.20), moonHorizon)
      .multiplyScalar((0.18 + 0.58 * this._moonFullness) * moonAbove);

    // Sky-dome top ambient & coastal ground-bounce bottom ambient (bright airy daytime shadows!).
    const dayTop = new THREE.Color(0.54, 0.76, 1.06);
    const sunsetTop = new THREE.Color(0.52, 0.32, 0.58);
    const twilightTop = new THREE.Color(0.11, 0.16, 0.34);
    const nightTop = new THREE.Color(0.018, 0.030, 0.072);
    this._skyTopColor.copy(nightTop)
      .lerp(twilightTop, twilight)
      .lerp(dayTop, day)
      .lerp(sunsetTop, sunset * 0.88);

    const dayBot = new THREE.Color(0.32, 0.46, 0.66);
    const sunsetBot = new THREE.Color(0.54, 0.26, 0.32);
    const twilightBot = new THREE.Color(0.06, 0.08, 0.18);
    const nightBot = new THREE.Color(0.008, 0.015, 0.038);
    this._skyBotColor.copy(nightBot)
      .lerp(twilightBot, twilight)
      .lerp(dayBot, day)
      .lerp(sunsetBot, sunset * 0.88);

    // Directional horizon aerial-perspective colors matched to packages/sky!
    const dayHoriz = new THREE.Color(0.76, 0.86, 0.94);
    const sunsetHoriz = new THREE.Color(0.82, 0.48, 0.38);
    const nightHoriz = new THREE.Color(0.022, 0.036, 0.075);
    this._horizonColor.copy(nightHoriz)
      .lerp(dayHoriz, day)
      .lerp(sunsetHoriz, sunset * 0.82);

    const dayHorizSun = new THREE.Color(0.98, 0.94, 0.86);
    const sunsetHorizSun = new THREE.Color(1.38, 0.56, 0.24);
    const nightHorizSun = new THREE.Color(0.06, 0.09, 0.18);
    this._horizonSunColor.copy(nightHorizSun)
      .lerp(dayHorizSun, day)
      .lerp(sunsetHorizSun, sunset * 0.95);

    const u = this._material.uniforms;
    u.uSunDirection.value.copy(sun).normalize();
    u.uSunColor.value.copy(this._sunColor);
    u.uSkyTopColor.value.copy(this._skyTopColor);
    u.uSkyBotColor.value.copy(this._skyBotColor);
    u.uShadowColor.value.copy(this._skyBotColor);
    u.uFogColor.value.copy(this._horizonColor);
    u.uHorizonSunColor.value.copy(this._horizonSunColor);
    u.uNightFactor.value = night;
    u.uSunsetFactor.value = sunset;

    // Seamless switch of primary light-march source from Sun (day/sunset) to Moon (night)!
    if (night < 0.65) {
      u.uLightDir.value.copy(sun).normalize();
      u.uLightColor.value.copy(this._sunColor);
    } else {
      u.uLightDir.value.copy(this._moonDir).normalize();
      u.uLightColor.value.copy(this._moonColor);
    }
  }

  setSunDirection(direction) {
    if (!this.sky) return this;
    const d = vectorFrom(direction).normalize();
    this.sky.material.uniforms.sunPosition.value.copy(d);
    this._syncSunLighting();
    return this;
  }

  getAtmosphereSettings() {
    const p = this.params;
    return {
      cloudsEnabled: p.enabled,
      cloudRenderMode: 'volume',
      cloudOpacity: p.opacity,
      cloudAltitude: p.altitude,
      cloudTile: p.tile,
      cloudDrawDistance: p.drawDistance,
      cloudColor: p.cloudColor.getHex(),
      cloudAutoTint: p.autoTint,
      cloudCoverage: p.coverage,
      cloudNoiseScale: p.noiseScale,
      cloudDetailStrength: p.detailStrength,
      cloudHoles: p.holes,
      cloudType: p.cloudType,
      cloudBanks: p.cloudBanks,
      cloudSharpness: p.sharpness,
      cloudWispiness: p.wispiness,
      cloudDarkness: p.darkness,
      cloudCirrus: p.cirrus,
    };
  }

  applyAtmosphereSettings(data = {}) {
    const p = this.params;
    if (data.cloudsEnabled != null) p.enabled = !!data.cloudsEnabled;
    if (data.cloudOpacity != null) p.opacity = data.cloudOpacity;
    if (data.cloudAltitude != null) p.altitude = data.cloudAltitude;
    if (data.cloudTile != null) p.tile = data.cloudTile;
    if (data.cloudDrawDistance != null) p.drawDistance = data.cloudDrawDistance;
    if (data.cloudColor != null) p.cloudColor.set(data.cloudColor);
    if (data.cloudAutoTint != null) p.autoTint = !!data.cloudAutoTint;
    if (data.cloudCoverage != null) p.coverage = data.cloudCoverage;
    if (data.cloudNoiseScale != null) p.noiseScale = data.cloudNoiseScale;
    if (data.cloudDetailStrength != null) p.detailStrength = data.cloudDetailStrength;
    if (data.cloudHoles != null) p.holes = data.cloudHoles;
    if (data.cloudType != null) p.cloudType = data.cloudType;
    if (data.cloudBanks != null) p.cloudBanks = data.cloudBanks;
    if (data.cloudSharpness != null) p.sharpness = data.cloudSharpness;
    if (data.cloudWispiness != null) p.wispiness = data.cloudWispiness;
    if (data.cloudDarkness != null) p.darkness = data.cloudDarkness;
    if (data.cloudCirrus != null) p.cirrus = clamp(data.cloudCirrus, 0, 1);
    if (this._material) {
      const u = this._material.uniforms;
      const tileScale = Math.max(0.3, p.tile / 6.0);
      const thickness = clamp(p.drawDistance * 0.145, 58, 128);
      u.uOpacity.value = p.opacity * this._spaceFade;
      u.uCoverage.value = p.coverage;
      u.uScale.value = Math.max(0.0005, p.noiseScale * tileScale * 0.45);
      u.uShapeScale.value = 0.0072 * tileScale;
      u.uDetailScale.value = 0.032 * tileScale;
      u.uWeatherScale.value = 0.0012 * tileScale;
      u.uDetailStrength.value = p.detailStrength;
      u.uHoles.value = p.holes;
      u.uCloudType.value = p.cloudType;
      u.uCloudBanks.value = p.cloudBanks;
      u.uSharpness.value = p.sharpness;
      u.uWispiness.value = p.wispiness;
      u.uRadius.value = p.drawDistance;
      u.uMaxDist.value = Math.max(760, p.drawDistance * 1.45);
      u.uAltitude.value = p.altitude;
      u.uThickness.value = thickness;
      u.uDarkness.value = p.darkness;
      u.uCirrus.value = p.cirrus;
      u.uColor.value.copy(p.cloudColor);
      u.uWindDir.value.set(this._windX, this._windZ);
    }
    this._syncProxyPlacement();
    this._syncVisibility();
    this._syncSunLighting();
    return this;
  }

  update(dt) {
    if (!this._ready || !this.params.enabled) return;
    const stepDt = Math.min(dt || 0, 0.1);
    this._time += stepDt;
    this._syncProxyPlacement();
    const u = this._material.uniforms;
    // Clouds drift gracefully with world wind.
    const windMag = this._windSpeed * 32.0 * 0.5;
    this._windOffset.x += this._windX * windMag * stepDt;
    this._windOffset.z += this._windZ * windMag * stepDt;
    u.uWindOffset.value.copy(this._windOffset);
    u.uTime.value = this._time;
    this._syncSunLighting();

    if (this.sky && this.params.autoTint) {
      // Keep base albedo pure crisp white so physical Sun/Moon/Sky lighting drives
      // every hue (ivory noon, fiery tangerine/violet sunset, silver-blue moonlit night).
      u.uColor.value.setRGB(1.0, 1.0, 1.0);
    }
  }

  dispose() {
    if (this._mesh) {
      this.scene?.remove(this._mesh);
      this._mesh.geometry.dispose();
    }
    this._material?.dispose();
    this._mesh = null;
    this._material = null;
    this._ready = false;
  }
}

export function sunDirectionFromAngles(elevation, azimuth) {
  const phi = THREE.MathUtils.degToRad(90 - elevation);
  const theta = THREE.MathUtils.degToRad(azimuth);
  return new THREE.Vector3().setFromSphericalCoords(1, phi, theta).normalize();
}

export function getSunAnglesFromDirection(direction) {
  const d = vectorFrom(direction).normalize();
  return {
    elevation: THREE.MathUtils.radToDeg(Math.asin(clamp(d.y, -1, 1))),
    azimuth: THREE.MathUtils.radToDeg(Math.atan2(d.x, d.z)),
  };
}

export function createAtmosphereSky({
  scale = DEFAULT_SKY_SCALE,
  turbidity = DEFAULT_TURBIDITY,
  rayleigh = DEFAULT_RAYLEIGH,
  mieCoefficient = DEFAULT_MIE_COEFFICIENT,
  mieDirectionalG = DEFAULT_MIE_DIRECTIONAL_G,
  sunPosition = DEFAULT_SUN_POSITION,
} = {}) {
  const geometry = new THREE.SphereGeometry(1, 64, 32);
  const material = new THREE.MeshBasicNodeMaterial();
  material.side = THREE.BackSide;
  material.depthWrite = false;
  material.toneMapped = false;

  const u = {
    turbidity: assignUniform(material, 'turbidity', uniform(turbidity)),
    rayleigh: assignUniform(material, 'rayleigh', uniform(rayleigh)),
    mieCoefficient: assignUniform(material, 'mieCoefficient', uniform(mieCoefficient)),
    mieDirectionalG: assignUniform(material, 'mieDirectionalG', uniform(mieDirectionalG)),
    sunPosition: assignUniform(material, 'sunPosition', uniform(vectorFrom(sunPosition).normalize())),
    up: assignUniform(material, 'up', uniform(new THREE.Vector3(0, 1, 0))),
    spaceFactor: assignUniform(material, 'spaceFactor', uniform(0.0)),
  };

  material.fragmentNode = Fn(() => {
    // Fresh single-scattering sky model inspired by O'Neil/Hillaire, with
    // Earth-like constants cross-checked against Bruneton. Units are kilometers.
    // The sky mesh follows the camera, so positionLocal is the view direction.
    const viewDir = normalize(positionLocal);
    const sunDir = normalize(u.sunPosition);
    const sunY = sunDir.y;
    const day = nodeSmoothstep(-0.10, 0.18, sunY);
    const twilight = oneMinus(nodeSmoothstep(0.05, 0.45, max(sunY, 0.0))).mul(nodeSmoothstep(-0.22, 0.08, sunY));

    // Gently clamp rays below the mathematical horizon so atmospheric horizon
    // haze flows seamlessly across y = 0 where the ocean skirt feathers out
    // (eliminating any dark-blue step/seam right along the horizon line).
    const scatterDir = normalize(vec3(viewDir.x, max(viewDir.y, 0.0035), viewDir.z));

    const planetRadius = float(6360.0);
    const atmosphereRadius = float(6460.0);
    const cameraHeight = float(1.8 / 1000.0); // 1.8m eye height
    const origin = vec3(0.0, planetRadius.add(cameraHeight), 0.0);

    const bOuter = dot(origin, scatterDir);
    const cOuter = dot(origin, origin).sub(atmosphereRadius.mul(atmosphereRadius));
    const hOuter = max(bOuter.mul(bOuter).sub(cOuter), 0.0);
    const tMax = bOuter.negate().add(sqrt(hOuter));

    const viewSamples = float(12.0);
    const lightSamples = float(4.0);
    const segmentLength = tMax.div(viewSamples);
    const betaRayleigh = vec3(5.802, 13.558, 33.100).mul(0.001).mul(u.rayleigh);
    const betaMie = vec3(3.996).mul(0.001).mul(u.mieCoefficient.mul(180.0)).mul(nodeClamp(u.turbidity.div(8.0), 0.25, 2.5));
    // Ozone absorption (Chappuis band, peaks in green): deepens the zenith blue
    // and pushes twilight toward saturated orange/red. Pure absorption term.
    const betaOzone = vec3(0.650, 1.881, 0.085).mul(0.0013);
    const scaleRayleigh = float(8.0);
    const scaleMie = float(1.2);
    // Tent-shaped ozone layer centered at 25km, ~15km half-width.
    const ozoneDensity = (h) => max(oneMinus(abs(h.sub(25.0)).div(15.0)), 0.0);

    const opticalDepthR = float(0.0).toVar();
    const opticalDepthM = float(0.0).toVar();
    const opticalDepthO = float(0.0).toVar();
    const sumR = vec3(0.0).toVar();
    const sumM = vec3(0.0).toVar();
    const t = float(0.0).toVar();

    Loop({ start: int(0), end: int(12), type: 'int', name: 'i' }, () => {
      const sampleT = t.add(segmentLength.mul(0.5));
      const p = origin.add(scatterDir.mul(sampleT));
      const height = max(length(p).sub(planetRadius), 0.0);
      const densityR = exp(height.div(scaleRayleigh).negate());
      const densityM = exp(height.div(scaleMie).negate());
      opticalDepthR.addAssign(densityR.mul(segmentLength));
      opticalDepthM.addAssign(densityM.mul(segmentLength));
      opticalDepthO.addAssign(ozoneDensity(height).mul(segmentLength));

      const bLight = dot(p, sunDir);
      const cLight = dot(p, p).sub(atmosphereRadius.mul(atmosphereRadius));
      const hLight = max(bLight.mul(bLight).sub(cLight), 0.0);
      const lightLength = bLight.negate().add(sqrt(hLight)).div(lightSamples);
      const lightDepthR = float(0.0).toVar();
      const lightDepthM = float(0.0).toVar();
      const lightDepthO = float(0.0).toVar();
      const lt = float(0.0).toVar();
      Loop({ start: int(0), end: int(4), type: 'int', name: 'j' }, () => {
        const lp = p.add(sunDir.mul(lt.add(lightLength.mul(0.5))));
        const lh = max(length(lp).sub(planetRadius), 0.0);
        lightDepthR.addAssign(exp(lh.div(scaleRayleigh).negate()).mul(lightLength));
        lightDepthM.addAssign(exp(lh.div(scaleMie).negate()).mul(lightLength));
        lightDepthO.addAssign(ozoneDensity(lh).mul(lightLength));
        lt.addAssign(lightLength);
      });

      const tau = betaRayleigh.mul(opticalDepthR.add(lightDepthR))
        .add(betaMie.mul(opticalDepthM.add(lightDepthM)))
        .add(betaOzone.mul(opticalDepthO.add(lightDepthO)));
      const attenuation = exp(tau.negate());
      sumR.addAssign(attenuation.mul(densityR).mul(segmentLength));
      sumM.addAssign(attenuation.mul(densityM).mul(segmentLength));
      t.addAssign(segmentLength);
    });

    const mu = dot(scatterDir, sunDir);
    const mu2 = mu.mul(mu);
    const rayleighPhase = float(3.0 / (16.0 * Math.PI)).mul(float(1.0).add(mu2));
    const g = nodeClamp(u.mieDirectionalG, 0.0, 0.95);
    const g2 = g.mul(g);
    const miePhase = float(3.0 / (8.0 * Math.PI))
      .mul(float(1.0).sub(g2))
      .mul(float(1.0).add(mu2))
      .div(float(2.0).add(g2))
      .div(pow(float(1.0).add(g2).sub(g.mul(mu).mul(2.0)), 1.5));

    const sunIntensity = mix(8.0, 18.0, day).mul(nodeSmoothstep(-0.18, 0.05, sunY));
    let scatter = sumR.mul(betaRayleigh).mul(rayleighPhase).add(sumM.mul(betaMie).mul(miePhase)).mul(sunIntensity);

    // A small multiple-scattering-inspired ambient lift keeps the anti-solar sky
    // from going unnaturally black without needing LUTs.
    const zenithT = nodeClamp(max(viewDir.y, 0.0), 0.0, 1.0);
    const horizon = nodeClamp(viewDir.y.mul(0.5).add(0.5), 0.0, 1.0);
    const ambientSky = mix(vec3(0.016, 0.028, 0.062), vec3(0.10, 0.24, 0.55).mul(u.rayleigh.mul(0.35)), day)
      .mul(pow(horizon, 0.35))
      .mul(float(0.15).add(day.mul(0.35)));
    scatter = scatter.add(ambientSky);

    // Sunset warm extinction and a compact solar disc/glow (only above horizon).
    const aboveHoriz = nodeSmoothstep(-0.015, 0.01, viewDir.y);
    const sunDot = max(dot(viewDir, sunDir), 0.0);
    const sunDisc = pow(sunDot, 14000.0).mul(day).mul(6.0).mul(aboveHoriz);
    const sunGlow = pow(sunDot, mix(80.0, 24.0, nodeClamp(u.turbidity.div(12.0), 0.0, 1.0))).mul(nodeSmoothstep(-0.08, 0.35, sunY)).mul(0.08);
    const warm = mix(vec3(1.0, 0.38, 0.16), vec3(1.0, 0.92, 0.72), day);
    scatter = scatter.add(warm.mul(sunDisc.add(sunGlow)));

    const twilightTint = mix(vec3(0.90, 0.28, 0.18), vec3(0.22, 0.16, 0.42), zenithT);
    scatter = mix(scatter, scatter.add(twilightTint.mul(0.22)), twilight);

    // Astronomically authentic night dome: subtle luminous airglow at the horizon
    // deepening into velvety dark sapphire-midnight at the zenith so the Milky Way
    // and pinpoint stars shine with crisp observatory contrast.
    const night = mix(vec3(0.018, 0.030, 0.062), vec3(0.004, 0.007, 0.018), pow(zenithT, 0.55));
    let col = mix(night, scatter, nodeSmoothstep(-0.18, 0.02, sunY));
    col = oneMinus(exp(col.mul(-1.15)));

    // Below the horizon line, gently deepen from the exact horizon atmosphere into
    // soft distant sea-haze tones so the feathering ocean skirt melts invisibly.
    const belowHoriz = nodeSmoothstep(-0.005, -0.22, viewDir.y);
    const deepSeaMist = mix(vec3(0.012, 0.022, 0.048), mix(vec3(0.26, 0.46, 0.64), vec3(0.42, 0.26, 0.22), twilight), day);
    col = mix(col, mix(col, deepSeaMist, 0.58), belowHoriz);

    // Orbital Outer Space transition: thin out the blue Rayleigh/Mie atmosphere into
    // deep velvet space black while preserving a crisp, radiant orbital Sun & corona!
    const spaceT = nodeClamp(u.spaceFactor, 0.0, 1.0);
    const spaceBg = vec3(0.0010, 0.0016, 0.0034);
    const spaceSunDisc = pow(sunDot, 10500.0).mul(5.5);
    const spaceSunCorona = pow(sunDot, 220.0).mul(0.26).add(pow(sunDot, 24.0).mul(0.035));
    const spaceSunCol = vec3(1.0, 0.97, 0.90).mul(spaceSunDisc.add(spaceSunCorona));
    // Subtle blue atmospheric limb glow on the downward horizon while crossing the Karman line
    const limbArc = exp(abs(viewDir.y.add(0.18)).mul(-7.5)).mul(spaceT.mul(oneMinus(spaceT)).mul(4.0)).mul(day);
    const spaceCol = spaceBg.add(spaceSunCol).add(vec3(0.14, 0.36, 0.82).mul(limbArc.mul(0.55)));
    col = mix(col, spaceCol, spaceT);

    // Tiny stable dither breaks up gradient banding in the smooth sky.
    const dither = fract(sin(dot(viewDir.xy.add(viewDir.z), vec2(12.9898, 78.233))).mul(43758.5453));
    col = col.add(vec3(dither.sub(0.5).mul(1.0 / 160.0)));

    col = nodeClamp(col, vec3(0.0), vec3(8.0));
    return vec4(col, 1.0);
  })();

  const sky = new THREE.Mesh(geometry, material);
  sky.name = 'global-space-sky-atmosphere-tsl';
  sky.scale.setScalar(scale);
  return sky;
}

export function setSkySun(sky, { elevation, azimuth, light = null, lightDistance = 220 } = {}) {
  const direction = sunDirectionFromAngles(elevation, azimuth);
  sky.material.uniforms.sunPosition.value.copy(direction);
  if (light) light.position.copy(direction).multiplyScalar(lightDistance);
  return direction;
}

// The sun quad extends this many disc radii past the disc so the corona has
// room to fall off without a visible clipping square.
const SUN_GLOW_EXTENT = 5;

export function createSunBall({
  distance = DEFAULT_SUN_BALL_DISTANCE,
  radius = DEFAULT_SUN_BALL_RADIUS,
  color = DEFAULT_SUN_BALL_COLOR,
  horizonColor = DEFAULT_SUN_BALL_HORIZON_COLOR,
  segments = 32, // kept for API compatibility; the disc is now shader-drawn
} = {}) {
  // Camera-facing quad with a shaded solar disc: limb-darkened HDR core, soft
  // rim, and a two-lobe additive corona (tight aureole + broad halo). Reads as
  // a glowing star instead of a flat matte ball.
  const size = radius * 2 * SUN_GLOW_EXTENT;
  const geometry = new THREE.PlaneGeometry(size, size);
  const material = new THREE.MeshBasicNodeMaterial();
  material.transparent = true;
  material.blending = THREE.AdditiveBlending;
  material.toneMapped = false;
  material.fog = false;
  material.depthWrite = false;
  // Keep depth testing on so terrain/objects can occlude the sun ball.
  material.depthTest = true;

  const u = {
    uColor: assignUniform(material, 'uColor', uniform(new THREE.Color(color))),
    uGlowColor: assignUniform(material, 'uGlowColor', uniform(new THREE.Color(color))),
    uOpacity: assignUniform(material, 'uOpacity', uniform(1)),
    uGlow: assignUniform(material, 'uGlow', uniform(1)),
  };

  material.fragmentNode = Fn(() => {
    const q = uv().sub(0.5).mul(2.0); // [-1, 1] across the quad
    const r = length(q);
    // Radial distance in disc radii: 1.0 is the limb, SUN_GLOW_EXTENT the quad edge.
    const rr = r.mul(SUN_GLOW_EXTENT);

    // Solar limb darkening: hot white center falling to the tinted rim.
    const rd = nodeClamp(rr, 0.0, 1.0);
    const limb = sqrt(max(oneMinus(rd.mul(rd)), 0.0));
    const discShape = oneMinus(nodeSmoothstep(0.94, 1.03, rr));
    const discColor = mix(u.uColor, vec3(1.0), limb.mul(0.55));
    const disc = discColor.mul(float(0.6).add(limb.mul(0.4))).mul(discShape).mul(2.4);

    // Corona: tight aureole hugging the limb plus a broad soft halo, faded out
    // well before the quad edge so the billboard never shows a hard border.
    const aureole = exp(max(rr.sub(1.0), 0.0).mul(-1.7));
    const halo = pow(max(oneMinus(r), 0.0), 2.6).mul(0.55);
    const edgeFade = oneMinus(nodeSmoothstep(0.78, 1.0, r));
    const glow = u.uGlowColor.mul(aureole.mul(0.6).add(halo)).mul(u.uGlow).mul(edgeFade);

    const col = disc.add(glow.mul(oneMinus(discShape.mul(0.85))));
    return vec4(col.mul(u.uOpacity), 1.0);
  })();

  const sunBall = new THREE.Mesh(geometry, material);
  sunBall.name = 'global-space-sky-sun-ball';
  // Draw after the sky dome; otherwise the sky shader overpaints the mesh.
  sunBall.renderOrder = 998;
  sunBall.userData.distance = distance;
  sunBall.userData.radius = radius;
  sunBall.userData.highColor = new THREE.Color(color);
  sunBall.userData.horizonColor = new THREE.Color(horizonColor);
  return sunBall;
}

export function syncSunBall(sunBall, camera, direction, distance = sunBall?.userData?.distance ?? DEFAULT_SUN_BALL_DISTANCE) {
  if (!sunBall || !camera) return null;
  const d = vectorFrom(direction).normalize();
  const sunY = d.y;
  sunBall.position.copy(camera.position).add(d.multiplyScalar(distance));
  sunBall.visible = sunY > -0.08;
  // Billboard the glow quad at the camera.
  sunBall.quaternion.copy(camera.quaternion);

  const material = sunBall.material;
  const day = smoothstep(-0.08, 0.12, sunY);
  const horizonWarmth = 1 - smoothstep(0.02, 0.55, Math.max(0, sunY));
  const highColor = sunBall.userData.highColor ?? new THREE.Color(DEFAULT_SUN_BALL_COLOR);
  const horizonColor = sunBall.userData.horizonColor ?? new THREE.Color(DEFAULT_SUN_BALL_HORIZON_COLOR);
  const opacity = clamp(day * (0.45 + 0.55 * smoothstep(-0.02, 0.22, sunY)), 0, 1);
  if (material?.uniforms?.uColor) {
    const un = material.uniforms;
    un.uColor.value.copy(highColor).lerp(horizonColor, horizonWarmth * 0.95);
    un.uGlowColor.value.copy(highColor).lerp(horizonColor, Math.min(1, horizonWarmth * 1.2));
    un.uOpacity.value = opacity;
    // The corona swells and warms as the sun approaches the horizon.
    un.uGlow.value = 0.85 + horizonWarmth * 0.75;
  } else if (material) {
    // Custom/legacy meshes with a plain color material.
    material.color.copy(highColor).lerp(horizonColor, horizonWarmth * 0.95);
    material.opacity = opacity;
    material.needsUpdate = true;
  }

  const radius = sunBall.userData.radius ?? DEFAULT_SUN_BALL_RADIUS;
  const sizeScale = sunBall.userData.sizeScale ?? 1;
  const horizonScale = 1 + (1 - smoothstep(0.0, 0.35, Math.max(0, sunY))) * 0.18;
  // Atmospheric refraction visibly flattens the disc right at the horizon.
  const squash = 1 - (1 - smoothstep(0.0, 0.14, Math.max(0, sunY))) * 0.22;
  const s = horizonScale * (radius / DEFAULT_SUN_BALL_RADIUS) * sizeScale;
  sunBall.scale.set(s, s * squash, s);
  return sunBall;
}

export function syncEnvironmentIntensity({
  scene = null,
  materials = [],
  elevation,
  envIntensityMin = DEFAULT_ENV_INTENSITY_MIN,
  envIntensityMax = DEFAULT_ENV_INTENSITY_MAX,
} = {}) {
  const elevationMix = clamp((elevation - ELEVATION_MIN) / (ELEVATION_MAX - ELEVATION_MIN), 0, 1);
  const intensity = THREE.MathUtils.lerp(envIntensityMin, envIntensityMax, elevationMix);
  if (scene && 'environmentIntensity' in scene) scene.environmentIntensity = intensity;
  for (const material of materials) {
    if (material) material.envMapIntensity = intensity;
  }
  return intensity;
}

export function showPanel(panel, { display = 'flex' } = {}) {
  if (!panel) return;
  clearTimeout(panel._fadeTimer);
  clearTimeout(panel._fadeInTimer);
  if (panel._fadeRaf) cancelAnimationFrame(panel._fadeRaf);
  panel._fadeRaf = 0;
  panel.dataset.open = '1';
  panel.classList.remove('is-hiding');
  panel.classList.add('is-visible');
  panel.style.display = display;
  panel.style.transition = 'none';
  panel.style.opacity = '0';
  void panel.offsetHeight;
  panel.style.transition = `opacity ${FADE_MS}ms ease`;
  panel.style.opacity = '1';
  panel._fadeInTimer = setTimeout(() => {
    panel.style.transition = '';
    panel.style.opacity = '';
    panel._fadeInTimer = null;
  }, FADE_MS + 30);
}

export function hidePanel(panel) {
  if (!panel) return;
  if (panel._fadeRaf) cancelAnimationFrame(panel._fadeRaf);
  panel._fadeRaf = 0;
  clearTimeout(panel._fadeTimer);
  clearTimeout(panel._fadeInTimer);
  delete panel.dataset.open;
  if (panel.style.display === 'none') {
    panel.classList.remove('is-visible', 'is-hiding');
    panel.style.transition = '';
    panel.style.opacity = '';
    return;
  }
  panel.classList.remove('is-visible');
  panel.style.transition = `opacity ${FADE_MS}ms ease`;
  panel.style.opacity = '0';
  panel._fadeTimer = setTimeout(() => {
    panel.style.display = 'none';
    panel.style.transition = '';
    panel.style.opacity = '';
    panel.classList.remove('is-hiding');
    panel._fadeTimer = null;
  }, FADE_MS + 30);
}

export function isPanelOpen(panel) {
  return panel?.dataset.open === '1' || panel?.classList.contains('is-visible');
}

const PRECIP_DEFAULTS = {
  type: 'none',
  intensity: 0.7,
  speed: 1,
  size: 1,
  windDrift: 1,
};

const PRECIP_PROFILES = {
  rain: {
    color: 0xc4d6e4,
    size: 0.2,
    speed: 60,
    windDrift: 0.6,
    softness: 0.5,
    slant: 1,
    swirl: 0,
    streak: 1,
    // Rain is mostly transparent water: faint in flat light, strongly visible
    // when backlit by the sun (forward scatter).
    alpha: 0.55,
    backlight: 1.1,
    flutter: 0,
  },
  snow: {
    color: 0xffffff,
    size: 0.28,
    speed: 8,
    windDrift: 1.4,
    softness: 0.18,
    slant: 0.2,
    swirl: 1,
    streak: 0,
    alpha: 0.9,
    backlight: 0.45,
    flutter: 1,
  },
  hail: {
    color: 0xdce8f2,
    size: 0.16,
    speed: 40,
    windDrift: 0.3,
    softness: 0.08,
    slant: 0.1,
    swirl: 0,
    streak: 0.35,
    alpha: 0.8,
    backlight: 0.6,
    flutter: 0.15,
  },
};

const PRECIP_MAX = 6000;
const PRECIP_BOX = { w: 220, h: 140, d: 220 };

export class Precipitation {
  constructor({ scene, camera, sky = null, textures = {} } = {}) {
    if (!scene || !camera) throw new Error('global-space-sky: Precipitation requires `scene` and `camera`');
    this.scene = scene;
    this.camera = camera;
    this.sky = sky;
    this.params = { ...PRECIP_DEFAULTS };
    this._profile = null;
    this._group = new THREE.Group();
    this._group.visible = false;
    this.scene.add(this._group);

    this._pos = new Float32Array(PRECIP_MAX * 3);
    this._seed = new Float32Array(PRECIP_MAX);
    this._size = new Float32Array(PRECIP_MAX);
    this._active = 0;
    this._envelope = 0;
    this._target = 0;
    this._fadeStart = 0;
    this._fadeFrom = 0;
    this._fadeDur = 0;
    this._time = 0;
    this._windX = 0;
    this._windZ = 0;
    this._camRight = new THREE.Vector3();
    this._sunViewDir = new THREE.Vector3(0, 1, 0);
    this._textures = {};
    this._textureLoader = null;
    this._ready = false;

    if (textures && Object.keys(textures).length > 0) {
      this.setTextures(textures);
    }
  }

  init() {
    if (this._ready) return this;
    // WebGPU renders THREE.Points as 1px primitives, so sized particles must
    // be an instanced THREE.Sprite driven by per-instance attributes.
    this._posAttr = new THREE.InstancedBufferAttribute(this._pos, 3).setUsage(THREE.DynamicDrawUsage);
    this._seedAttr = new THREE.InstancedBufferAttribute(this._seed, 1).setUsage(THREE.DynamicDrawUsage);
    this._sizeAttr = new THREE.InstancedBufferAttribute(this._size, 1).setUsage(THREE.DynamicDrawUsage);

    this._defaultPrecipTexture = createSolidTexture(255, 255, 255, 255);
    this._pointMat = new THREE.PointsNodeMaterial();
    this._pointMat.transparent = true;
    this._pointMat.depthWrite = false;
    this._pointMat.sizeAttenuation = true;

    const u = {
      uTexture: assignUniform(this._pointMat, 'uTexture', texture(this._defaultPrecipTexture)),
      uTextureEnabled: assignUniform(this._pointMat, 'uTextureEnabled', uniform(0)),
      uColor: assignUniform(this._pointMat, 'uColor', uniform(new THREE.Color(0xffffff))),
      uSunColor: assignUniform(this._pointMat, 'uSunColor', uniform(new THREE.Color(0xfff0d2))),
      uSunFactor: assignUniform(this._pointMat, 'uSunFactor', uniform(0)),
      uSunDirView: assignUniform(this._pointMat, 'uSunDirView', uniform(new THREE.Vector3(0, 1, 0))),
      uDayFactor: assignUniform(this._pointMat, 'uDayFactor', uniform(1)),
      uBacklight: assignUniform(this._pointMat, 'uBacklight', uniform(0)),
      uFogColor: assignUniform(this._pointMat, 'uFogColor', uniform(new THREE.Color(0x9fb7d5))),
      uFogNear: assignUniform(this._pointMat, 'uFogNear', uniform(60)),
      uFogFar: assignUniform(this._pointMat, 'uFogFar', uniform(360)),
      uFogEnabled: assignUniform(this._pointMat, 'uFogEnabled', uniform(0)),
      uOpacity: assignUniform(this._pointMat, 'uOpacity', uniform(0)),
      uSizeScale: assignUniform(this._pointMat, 'uSizeScale', uniform(1)),
      uSoftness: assignUniform(this._pointMat, 'uSoftness', uniform(0.18)),
      uFadeNear: assignUniform(this._pointMat, 'uFadeNear', uniform(12)),
      uFadeFar: assignUniform(this._pointMat, 'uFadeFar', uniform(360)),
      uTime: assignUniform(this._pointMat, 'uTime', uniform(0)),
      uTwinkle: assignUniform(this._pointMat, 'uTwinkle', uniform(0)),
      uStreak: assignUniform(this._pointMat, 'uStreak', uniform(0)),
      uTilt: assignUniform(this._pointMat, 'uTilt', uniform(0)),
    };
    const aSeed = instancedBufferAttribute(this._seedAttr);
    const aSize = instancedBufferAttribute(this._sizeAttr);
    // Per-instance world position; the sprite object itself stays at origin.
    this._pointMat.positionNode = instancedBufferAttribute(this._posAttr);
    // Sprite center in view space — constant per instance, usable in fragment.
    const dist = length(positionView);
    // Fade far particles out, and fade very-near ones too — a drop crossing
    // right in front of the lens would otherwise fill the screen as a giant
    // readable billboard.
    const fade = oneMinus(nodeSmoothstep(u.uFadeNear, u.uFadeFar, dist)).mul(nodeSmoothstep(1.5, 5.0, dist));
    // World-space particle size; streaking particles get a larger sprite to
    // hold the elongated shape. rotationNode slants the whole quad toward the
    // screen-space fall direction (gravity plus projected wind drift).
    this._pointMat.sizeNode = aSize.mul(u.uSizeScale).mul(u.uStreak.mul(0.9).add(1.0));
    this._pointMat.rotationNode = u.uTilt;
    this._pointMat.fragmentNode = Fn(() => {
      const c = uv().sub(0.5);
      const streak = nodeClamp(u.uStreak, 0.0, 1.5);
      const streak01 = nodeClamp(streak, 0.0, 1.0);

      // Procedural shape: a capsule that reads as a round drop at streak=0 and
      // a thin motion-blurred rain streak at streak=1.
      const halfLen = streak.mul(0.34);
      const dCap = length(vec2(c.x, max(abs(c.y).sub(halfLen), 0.0)));
      const width = mix(float(0.5), float(0.10), streak01);
      const inner = max(width.sub(u.uSoftness.mul(mix(1.0, 0.3, streak01))), 0.005);
      const tipFade = mix(
        float(1.0),
        oneMinus(nodeSmoothstep(0.05, halfLen.add(width), abs(c.y))).mul(0.8).add(0.2),
        streak01,
      );
      const proceduralAlpha = nodeSmoothstep(width, inner, dCap).mul(tipFade);

      // Textured sprites get a horizontal squeeze so rain art elongates with
      // the streak (the quad rotation comes from rotationNode). Mask outside
      // the squeezed bounds so clamped edge texels never smear.
      const stretch = streak.mul(1.2).add(1.0);
      const tuv = vec2(c.x.mul(stretch), c.y).add(0.5);
      const inBounds = oneMinus(nodeSmoothstep(0.475, 0.5, max(abs(tuv.x.sub(0.5)), abs(tuv.y.sub(0.5)))));
      const tex = texture(u.uTexture, tuv);
      const shapeAlpha = u.uTextureEnabled.greaterThan(0.5).select(tex.a.mul(inBounds), proceduralAlpha);
      const texColor = u.uTextureEnabled.greaterThan(0.5).select(tex.rgb, vec3(1.0));
      If(shapeAlpha.lessThan(0.01), () => { Discard(); });
      const twinkle = oneMinus(u.uTwinkle).add(u.uTwinkle.mul(float(0.55).add(sin(u.uTime.mul(3.0).add(aSeed.mul(50.0))).mul(0.45))));

      // Multiplicative lighting model: particles are lit by a sky-tinted
      // ambient plus sunlight, so they dim at night and inherit scene mood
      // instead of glowing a fixed tint.
      const backlit = pow(max(dot(normalize(positionView), normalize(u.uSunDirView)), 0.0), 6.0).mul(u.uBacklight);
      const ambient = mix(vec3(0.9), u.uFogColor, 0.45);
      const sunLight = u.uSunColor.mul(u.uSunFactor.mul(0.5).add(backlit.mul(0.9)));
      let col = u.uColor.mul(texColor).mul(ambient.add(sunLight)).mul(u.uDayFactor);
      const ff = nodeSmoothstep(u.uFogNear, u.uFogFar, dist).mul(u.uFogEnabled);
      col = mix(col, u.uFogColor, ff.mul(0.7));
      // Per-particle brightness variation plus backlit visibility boost:
      // precipitation reads much stronger looking toward the sun.
      const sparkle = float(0.8).add(aSeed.mul(0.4));
      const alpha = shapeAlpha.mul(u.uOpacity).mul(fade).mul(twinkle).mul(sparkle)
        .mul(float(1.0).add(backlit.mul(0.5)))
        .mul(oneMinus(ff.mul(0.5)));
      return vec4(col, alpha);
    })();
    this._points = new THREE.Sprite(this._pointMat);
    this._points.count = 0;
    this._points.frustumCulled = false;
    // Draw after both clouds (renderOrder 2/6) and ocean (4) so near rain/snow
    // always composites over clouds and water even when flying high.
    this._points.renderOrder = 8;
    this._group.add(this._points);

    this._ready = true;
    return this;
  }

  setWindDirection(direction) {
    const vec = Array.isArray(direction) ? direction : [Number(direction?.x) || 0, Number(direction?.y) || 0];
    const len = Math.hypot(vec[0], vec[1]) || 1;
    this._windX = vec[0] / len;
    this._windZ = vec[1] / len;
    return this;
  }

  setWindSpeed(speed) {
    this._windSpeed = Math.max(0, speed);
    return this;
  }

  setTextures(textures = {}) {
    if (!this._textureLoader) this._textureLoader = new THREE.TextureLoader();
    for (const [type, url] of Object.entries(textures)) {
      if (!url) continue;
      this._textureLoader.load(url, (tex) => {
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.premultiplyAlpha = false;
        this._textures[type] = tex;
      });
    }
    return this;
  }

  setPrecipitation(data = {}) {
    if (data.type != null) this.params.type = data.type;
    if (data.intensity != null) this.params.intensity = data.intensity;
    if (data.speed != null) this.params.speed = data.speed;
    if (data.size != null) this.params.size = data.size;
    if (data.windDrift != null) this.params.windDrift = data.windDrift;
    return this._applyType();
  }

  _applyType() {
    const wantType = this.params.type;
    const profile = wantType !== 'none' ? PRECIP_PROFILES[wantType] : null;
    if (profile) {
      this._profile = profile;
      const want = this.params.intensity;
      this._startFade(want, 2.4);
    } else {
      // Keep the last profile so particles continue falling and thinning out
      // during the fade; nulling it froze them mid-air until the timer hid
      // the whole group at once.
      this._startFade(0, 1.5);
    }
    return this;
  }

  _startFade(target, dur) {
    this._target = target;
    this._fadeFrom = this._envelope;
    this._fadeStart = this._time;
    this._fadeDur = dur;
  }

  _envelopeValue() {
    if (this._fadeDur <= 0) return this._target;
    const t = (this._time - this._fadeStart) / this._fadeDur;
    if (t >= 1) return this._target;
    const e = t * t * (3 - 2 * t);
    return this._fadeFrom + (this._target - this._fadeFrom) * e;
  }

  _spawn(i, atTop, cam) {
    const b = PRECIP_BOX;
    const depthBias = Math.pow(Math.random(), 1.5);
    this._pos[i * 3] = cam.x + (Math.random() - 0.5) * b.w;
    this._pos[i * 3 + 1] = atTop
      ? cam.y + b.h * 0.3 + Math.random() * b.h * 0.5
      : cam.y + (Math.random() - 0.25) * b.h;
    this._pos[i * 3 + 2] = cam.z + (Math.random() - 0.5) * b.d * (0.4 + depthBias);
    this._seed[i] = Math.random();
    this._size[i] = 0.4 + Math.random() * 1.3;
  }

  _syncLighting() {
    const fog = this.scene?.fog;
    const fogOn = fog ? 1 : 0;
    let sunFactor = 0;
    let sunColor = 0xfff0d2;
    let day = 1;
    if (this.sky) {
      const sun = this.sky.material.uniforms.sunPosition.value;
      const sunY = clamp(sun.y, -0.1, 1);
      sunFactor = Math.max(0, sunY) * 0.6;
      day = smoothstep(-0.06, 0.25, sunY);
      const warmth = 1 - smoothstep(0.12, 0.62, sunY);
      const c = new THREE.Color(0xffffff).lerp(new THREE.Color(0xffb36f), warmth * 0.55);
      sunColor = c.getHex();
      this._sunViewDir.copy(sun).normalize().transformDirection(this.camera.matrixWorldInverse);
    }
    const pu = this._pointMat.uniforms;
    pu.uSunColor.value.setHex(sunColor);
    pu.uSunFactor.value = sunFactor;
    pu.uSunDirView.value.copy(this._sunViewDir);
    pu.uDayFactor.value = 0.12 + 0.88 * day;
    pu.uFogEnabled.value = fogOn;
    if (fog) {
      pu.uFogColor.value.copy(fog.color);
      pu.uFogNear.value = fog.near;
      pu.uFogFar.value = fog.far;
    }
  }

  _simulate(dt) {
    const env = this._envelope;
    if (env <= 0.001 && this._target <= 0.001) {
      this._group.visible = false;
      return;
    }
    this._group.visible = true;
    const prof = this._profile;

    // Intensity can exceed 1 (editor slider goes to 3); never spawn past the
    // allocated instance buffers.
    const wantActive = Math.min(PRECIP_MAX, Math.floor(PRECIP_MAX * env));
    const cam = this.camera.position;
    while (this._active < wantActive) {
      this._spawn(this._active, true, cam);
      this._active += 1;
    }
    if (this._active > wantActive) this._active = wantActive;

    if (!prof) return;

    const b = PRECIP_BOX;
    const fallSpeed = prof.speed * this.params.speed;
    const driftMul = prof.windDrift * this.params.windDrift;
    const windSpeed = this._windSpeed || 0;
    const windMag = windSpeed * 30 * driftMul;
    const t = this._time;
    // Gusting: the wind breathes on two slow frequencies instead of pushing
    // with a constant force. Never reverses (factor stays in ~[0.4, 1.6]).
    const gust = 1 + Math.sin(t * 0.5) * 0.35 + Math.sin(t * 0.13 + 1.7) * 0.25;
    const wx = this._windX * windMag * gust;
    const wz = this._windZ * windMag * gust;
    const swirl = prof.swirl;
    const flutter = prof.flutter ?? 0;

    const pos = this._pos;
    const bx = b.w * 0.5;
    const by = b.h * 0.5;
    const bz = b.d * 0.5;

    for (let i = 0; i < this._active; i += 1) {
      const ix = i * 3;
      const iy = ix + 1;
      const iz = ix + 2;
      const seed = this._seed[i];

      let vx = wx;
      let vz = wz;
      if (swirl > 0) {
        // Two-frequency meander: a slow drift with a faster wobble on top
        // reads as fluttering flakes instead of synchronized pendulums.
        vx += (Math.sin(t * 1.3 + seed * 37) + 0.5 * Math.sin(t * 2.7 + seed * 61)) * swirl * 3.2;
        vz += (Math.cos(t * 1.1 + seed * 23) + 0.5 * Math.cos(t * 2.3 + seed * 47)) * swirl * 3.2;
      }
      let vy = fallSpeed * (0.8 + seed * 0.4);
      // Flutter: flakes momentarily hang and then drop, instead of descending
      // at a perfectly constant rate.
      if (flutter > 0) vy *= 1 + Math.sin(t * 1.9 + seed * 43) * 0.35 * flutter;
      pos[ix] += vx * dt;
      pos[iy] -= vy * dt;
      pos[iz] += vz * dt;

      const relx = pos[ix] - cam.x;
      const rely = pos[iy] - cam.y;
      const relz = pos[iz] - cam.z;
      if (rely < -by) {
        this._spawn(i, true, cam);
        continue;
      }
      if (relx > bx) pos[ix] = cam.x - bx + (relx - bx);
      else if (relx < -bx) pos[ix] = cam.x + bx + (relx + bx);
      if (relz > bz) pos[iz] = cam.z - bz + (relz - bz);
      else if (relz < -bz) pos[iz] = cam.z + bz + (relz + bz);
    }

    const sizeScale = prof.size * this.params.size;
    const tex = this._textures[this.params.type];
    const opacity = env * (prof.alpha ?? 1);
    this._pointMat.uniforms.uBacklight.value = prof.backlight ?? 0;
    // Screen-space slant: project the horizontal wind drift onto the camera's
    // right axis and tilt the sprite toward the resulting fall direction. The
    // drift is exaggerated (x4) so slanting rain reads at gentle wind speeds.
    this._camRight.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
    const screenDrift = (wx * this._camRight.x + wz * this._camRight.z) * 4;
    this._pointMat.uniforms.uTilt.value = Math.atan2(screenDrift, Math.max(fallSpeed, 0.001)) * prof.slant;
    // Faster fall stretches the streaks, like a longer motion-blur exposure.
    this._pointMat.uniforms.uStreak.value = prof.streak * clamp(0.5 + this.params.speed * 0.5, 0.5, 1.5);
    this._pointMat.uniforms.uColor.value.setHex(prof.color);
    this._pointMat.uniforms.uOpacity.value = opacity;
    this._pointMat.uniforms.uSizeScale.value = sizeScale;
    this._pointMat.uniforms.uSoftness.value = prof.softness;
    this._pointMat.uniforms.uTwinkle.value = this.params.type === 'snow' ? 0.5 : 0;
    this._pointMat.uniforms.uTime.value = t;
    if (tex) {
      this._pointMat.uniforms.uTexture.value = tex;
      this._pointMat.uniforms.uTextureEnabled.value = 1;
    } else {
      this._pointMat.uniforms.uTextureEnabled.value = 0;
    }
    // A zero instance count skips the draw during the fade-in ramp.
    this._points.count = this._active;
    this._points.visible = this._active > 0;
    this._posAttr.needsUpdate = true;
    this._seedAttr.needsUpdate = true;
    this._sizeAttr.needsUpdate = true;
  }

  update(dt) {
    if (!this._ready) return;
    this._time += dt;
    this._envelope = this._envelopeValue();
    this._syncLighting();
    this._simulate(dt);
  }

  dispose() {
    if (!this._ready) return;
    this.scene.remove(this._group);
    // Note: the sprite's quad geometry is shared by all THREE.Sprite instances
    // and must not be disposed here.
    this._pointMat.dispose();
    this._ready = false;
  }
}

export class GlobalSpaceSky {
  constructor({
    scene,
    camera,
    renderer = null,
    light = null,
    sky = null,
    clouds = true,
    cloudOptions = {},
    precipitation = false,
    precipitationOptions = {},
    sunBall = true,
    sunBallOptions = {},
    skyScale = DEFAULT_SKY_SCALE,
    atmosphere = {},
    envIntensityMin = DEFAULT_ENV_INTENSITY_MIN,
    envIntensityMax = DEFAULT_ENV_INTENSITY_MAX,
    environmentMaterials = [],
    onSunChange = null,
  } = {}) {
    if (!scene) throw new Error('global-space-sky: GlobalSpaceSky requires `scene`');
    if (!camera) throw new Error('global-space-sky: GlobalSpaceSky requires `camera`');

    this.scene = scene;
    this.camera = camera;
    this.renderer = renderer;
    this.light = light;
    this.lightDistance = light?.position.length() || 220;
    this.envIntensityMin = envIntensityMin;
    this.envIntensityMax = envIntensityMax;
    this.environmentMaterials = environmentMaterials;
    this.onSunChange = onSunChange;
    this.sky = sky ?? createAtmosphereSky({ scale: skyScale, ...atmosphere });
    this.scene.add(this.sky);
    this.sunBall = sunBall
      ? (sunBall?.isObject3D ? sunBall : createSunBall({ distance: skyScale * 0.92, ...sunBallOptions }))
      : null;
    if (this.sunBall) this.scene.add(this.sunBall);

    if (renderer && atmosphere.exposure != null) renderer.toneMappingExposure = atmosphere.exposure;

    const angles = getSunAnglesFromDirection(this.sky.material.uniforms.sunPosition.value);
    this.elevation = atmosphere.elevation ?? angles.elevation;
    this.azimuth = atmosphere.azimuth ?? angles.azimuth;
    setSkySun(this.sky, { elevation: this.elevation, azimuth: this.azimuth, light: this.light, lightDistance: this.lightDistance });
    this._syncSunBall();

    this.clouds = clouds
      ? new CloudSkyLayer({ scene, camera, sky: this.sky, ...cloudOptions }).init()
      : null;
    this.precipitation = precipitation
      ? new Precipitation({ scene, camera, sky: this.sky, ...precipitationOptions }).init()
      : null;
    if (this.precipitation && precipitationOptions.type) {
      this.precipitation.setPrecipitation({ type: precipitationOptions.type });
    }
    this.syncEnvironmentLighting();
  }

  _syncSunBall() {
    return syncSunBall(this.sunBall, this.camera, this.sky.material.uniforms.sunPosition.value);
  }

  setSun(elevation = this.elevation, azimuth = this.azimuth) {
    this.elevation = elevation;
    this.azimuth = azimuth;
    const direction = setSkySun(this.sky, {
      elevation,
      azimuth,
      light: this.light,
      lightDistance: this.lightDistance,
    });
    this._syncSunBall();
    this.syncEnvironmentLighting();
    this.onSunChange?.(direction);
    return this;
  }

  setSunDirection(direction) {
    const d = vectorFrom(direction).normalize();
    const angles = getSunAnglesFromDirection(d);
    return this.setSun(angles.elevation, angles.azimuth);
  }

  /** Visual sun disc size multiplier (1 = default). Corona scales with it. */
  setSunSize(scale) {
    if (this.sunBall) {
      this.sunBall.userData.sizeScale = Math.max(0.05, Number(scale) || 1);
      this._syncSunBall();
    }
    return this;
  }

  getSunSize() {
    return this.sunBall?.userData.sizeScale ?? 1;
  }

  setWindDirection(direction) {
    this.precipitation?.setWindDirection(direction);
    this.clouds?.setWindDirection(direction);
    return this;
  }

  setWindSpeed(speed) {
    this.precipitation?.setWindSpeed(speed);
    this.clouds?.setWindSpeed(speed);
    return this;
  }

  setWind(directionOrAngle, speed) {
    let dir;
    if (Array.isArray(directionOrAngle)) {
      dir = directionOrAngle;
    } else if (directionOrAngle?.isVector2) {
      dir = [directionOrAngle.x, directionOrAngle.y];
    } else {
      const rad = THREE.MathUtils.degToRad(Number(directionOrAngle) || 0);
      dir = [Math.cos(rad), Math.sin(rad)];
    }
    this.setWindDirection(dir);
    if (speed != null) this.setWindSpeed(speed);
    return this;
  }

  setPrecipitation(data = {}) {
    this.precipitation?.setPrecipitation(data);
    return this;
  }

  setPrecipitationTextures(textures = {}) {
    this.precipitation?.setTextures(textures);
    return this;
  }

  setExposure(value) {
    if (this.renderer) this.renderer.toneMappingExposure = value;
    return this;
  }

  getExposure() {
    return this.renderer?.toneMappingExposure ?? null;
  }

  setAtmosphere(data = {}) {
    return this.applyAtmosphereSettings(data);
  }

  getAtmosphere() {
    return this.getAtmosphereSettings();
  }

  setClouds(data = {}) {
    const cloudData = {};
    for (const [key, val] of Object.entries(data)) {
      cloudData[`cloud${key[0].toUpperCase()}${key.slice(1)}`] = val;
    }
    return this.applyAtmosphereSettings(cloudData);
  }

  getClouds() {
    return this.clouds ? this.clouds.getAtmosphereSettings() : null;
  }

  getPrecipSettings() {
    return this.precipitation ? { ...this.precipitation.params } : null;
  }

  syncEnvironmentLighting(materials = this.environmentMaterials) {
    return syncEnvironmentIntensity({
      scene: this.scene,
      materials,
      elevation: this.elevation,
      envIntensityMin: this.envIntensityMin,
      envIntensityMax: this.envIntensityMax,
    });
  }

  addEnvironmentMaterial(material) {
    if (material && !this.environmentMaterials.includes(material)) this.environmentMaterials.push(material);
    return this;
  }

  getAtmosphereSettings() {
    const u = this.sky.material.uniforms;
    const out = {
      elevation: this.elevation,
      azimuth: this.azimuth,
      turbidity: u.turbidity.value,
      rayleigh: u.rayleigh.value,
      mieCoefficient: u.mieCoefficient.value,
      mieDirectionalG: u.mieDirectionalG.value,
      exposure: this.renderer?.toneMappingExposure,
      envIntensityMin: this.envIntensityMin,
      envIntensityMax: this.envIntensityMax,
      sunSize: this.getSunSize(),
    };
    if (this.clouds) Object.assign(out, this.clouds.getAtmosphereSettings());
    return out;
  }

  applyAtmosphereSettings(data = {}) {
    const u = this.sky.material.uniforms;
    if (data.turbidity != null) u.turbidity.value = data.turbidity;
    if (data.rayleigh != null) u.rayleigh.value = data.rayleigh;
    if (data.mieCoefficient != null) u.mieCoefficient.value = data.mieCoefficient;
    if (data.mieDirectionalG != null) u.mieDirectionalG.value = data.mieDirectionalG;
    if (data.exposure != null && this.renderer) this.renderer.toneMappingExposure = data.exposure;
    if (data.envIntensityMin != null) this.envIntensityMin = data.envIntensityMin;
    if (data.envIntensityMax != null) this.envIntensityMax = data.envIntensityMax;
    if (data.sunSize != null && this.sunBall) this.sunBall.userData.sizeScale = Math.max(0.05, Number(data.sunSize) || 1);
    if (data.elevation != null) this.elevation = data.elevation;
    if (data.azimuth != null) this.azimuth = data.azimuth;
    if (data.sunPosition != null) {
      u.sunPosition.value.copy(vectorFrom(data.sunPosition).normalize());
      const angles = getSunAnglesFromDirection(u.sunPosition.value);
      this.elevation = angles.elevation;
      this.azimuth = angles.azimuth;
    }
    setSkySun(this.sky, {
      elevation: this.elevation,
      azimuth: this.azimuth,
      light: this.light,
      lightDistance: this.lightDistance,
    });
    this._syncSunBall();
    this.clouds?.applyAtmosphereSettings(data);
    this.syncEnvironmentLighting();
    return this;
  }

  update(deltaTime) {
    this.sky.position.copy(this.camera.position);
    this._syncSunBall();
    this.clouds?.update(deltaTime);
    this.precipitation?.update(deltaTime);
    return this;
  }

  dispose() {
    this.clouds?.dispose();
    this.precipitation?.dispose();
    if (this.sunBall) {
      this.scene.remove(this.sunBall);
      this.sunBall.geometry?.dispose?.();
      this.sunBall.material?.dispose?.();
    }
    this.scene.remove(this.sky);
    this.sky.geometry?.dispose?.();
    this.sky.material?.dispose?.();
  }
}

export class SkyEditor {
  constructor({
    sky,
    light = null,
    renderer,
    clouds = null,
    sunBall = null,
    onSunChange = null,
    envIntensityMin = DEFAULT_ENV_INTENSITY_MIN,
    envIntensityMax = DEFAULT_ENV_INTENSITY_MAX,
  }) {
    this.sky = sky;
    this.u = sky.material.uniforms;
    this.light = light;
    this.renderer = renderer;
    this.clouds = clouds;
    this.sunBall = sunBall;
    this.onSunChange = onSunChange;
    this.envIntensityMin = envIntensityMin;
    this.envIntensityMax = envIntensityMax;
    this.active = false;

    const d = this.u.sunPosition.value;
    const angles = getSunAnglesFromDirection(d);
    this.elevation = angles.elevation;
    this.azimuth = angles.azimuth;
    this.lightDist = light?.position.length() || 220;

    this._build();
  }

  open() { this.active = true; showPanel(this.panel); }
  close() { this.active = false; hidePanel(this.panel); }

  _build() {
    this.panel = document.createElement('div');
    this.panel.className = 'sky-panel';
    this.panel.style.display = 'none';

    const title = document.createElement('div');
    title.className = 'sky-panel-title';
    title.textContent = 'Sky';
    this.panel.appendChild(title);

    this._section('Sun');
    this._slider('Elevation', -20, 90, 0.5, this.elevation, (v) => { this.elevation = v; this._updateSun(); });
    this._slider('Azimuth', -180, 180, 1, this.azimuth, (v) => { this.azimuth = v; this._updateSun(); });
    if (this.sunBall) {
      this._slider('Sun size', 0.25, 3, 0.05, this.sunBall.userData.sizeScale ?? 1, (v) => {
        this.sunBall.userData.sizeScale = v;
        this.onSunChange?.();
      });
    }

    this._section('Environment');
    this._slider('IBL min', 0, 2, 0.01, this.envIntensityMin, (v) => {
      this.envIntensityMin = v;
      if (this.envIntensityMin > this.envIntensityMax) this.envIntensityMax = this.envIntensityMin;
      this._envMaxSlider?.set(this.envIntensityMax);
      this.onSunChange?.();
    });
    this._envMinSlider = this._lastSlider;
    this._slider('IBL max', 0, 2, 0.01, this.envIntensityMax, (v) => {
      this.envIntensityMax = v;
      if (this.envIntensityMax < this.envIntensityMin) this.envIntensityMin = this.envIntensityMax;
      this._envMinSlider?.set(this.envIntensityMin);
      this.onSunChange?.();
    });
    this._envMaxSlider = this._lastSlider;

    this._section('Atmosphere');
    this._slider('Turbidity', 0, 20, 0.1, this.u.turbidity.value, (v) => { this.u.turbidity.value = v; });
    this._slider('Rayleigh', 0, 4, 0.05, this.u.rayleigh.value, (v) => { this.u.rayleigh.value = v; });
    this._slider('Haze (Mie)', 0, 0.1, 0.001, this.u.mieCoefficient.value, (v) => { this.u.mieCoefficient.value = v; });
    this._slider('Sun glow (Mie-G)', 0, 1, 0.01, this.u.mieDirectionalG.value, (v) => { this.u.mieDirectionalG.value = v; });
    if (this.renderer) {
      this._slider('Exposure', 0, 1, 0.01, this.renderer.toneMappingExposure, (v) => { this.renderer.toneMappingExposure = v; });
    }

    if (this.clouds) this._buildCloudSection();

    const done = document.createElement('button');
    done.className = 'sky-done';
    done.textContent = 'Done';
    done.addEventListener('click', () => this.close());
    this.panel.appendChild(done);

    document.body.appendChild(this.panel);
  }

  _buildCloudSection() {
    const c = this.clouds;
    const p = c.params;
    this._section('Clouds');
    this._checkbox('Enabled', p.enabled, (on) => c.applyAtmosphereSettings({ cloudsEnabled: on }));
    this._slider('Opacity', 0, 1, 0.01, p.opacity, (v) => c.applyAtmosphereSettings({ cloudOpacity: v }));
    this._slider('Altitude (m)', 55, 220, 1, p.altitude, (v) => c.applyAtmosphereSettings({ cloudAltitude: v }));
    this._slider('Draw distance (m)', 120, 900, 10, p.drawDistance, (v) => c.applyAtmosphereSettings({ cloudDrawDistance: v }));
    this._slider('Tiling', 3, 10, 0.5, p.tile, (v) => c.applyAtmosphereSettings({ cloudTile: v }));
    this._slider('Darkness', 0, 1, 0.01, p.darkness, (v) => c.applyAtmosphereSettings({ cloudDarkness: v }));

    this._section('Cloud shape');
    this._slider('Coverage', 0.2, 1.2, 0.01, p.coverage, (v) => c.applyAtmosphereSettings({ cloudCoverage: v }));
    this._slider('Cirrus', 0, 1, 0.01, p.cirrus, (v) => c.applyAtmosphereSettings({ cloudCirrus: v }));
    this._slider('Cloud Type', 0, 1, 0.01, p.cloudType, (v) => c.applyAtmosphereSettings({ cloudType: v }));
    this._slider('Holes', 0, 1, 0.01, p.holes, (v) => c.applyAtmosphereSettings({ cloudHoles: v }));

    this._section('Cloud color');
    this._checkbox('Tint from sun', p.autoTint, (on) => c.applyAtmosphereSettings({ cloudAutoTint: on }));
    this._color('Color', p.cloudColor.getHex(), (hex) => c.applyAtmosphereSettings({ cloudColor: hex, cloudAutoTint: false }));
  }

  _checkbox(label, checked, onChange) {
    const row = document.createElement('label');
    row.className = 'sky-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    const span = document.createElement('span');
    span.textContent = label;
    input.addEventListener('change', () => {
      row.classList.toggle('is-off', !input.checked);
      onChange(input.checked);
    });
    row.classList.toggle('is-off', !checked);
    row.append(input, span);
    this.panel.appendChild(row);
  }

  _section(text) {
    const el = document.createElement('div');
    el.className = 'sky-section';
    el.textContent = text;
    this.panel.appendChild(el);
  }

  _color(label, hex, onInput) {
    const row = document.createElement('label');
    row.className = 'sky-row';
    const head = document.createElement('div');
    head.className = 'sky-row-head';
    const cap = document.createElement('span');
    cap.textContent = label;
    const input = document.createElement('input');
    input.type = 'color';
    input.className = 'sky-color';
    input.value = `#${hex.toString(16).padStart(6, '0')}`;
    input.addEventListener('input', () => onInput(parseInt(input.value.slice(1), 16)));
    head.append(cap);
    row.append(head, input);
    this.panel.appendChild(row);
  }

  _slider(label, min, max, step, value, onInput) {
    const row = document.createElement('label');
    row.className = 'sky-row';
    const head = document.createElement('div');
    head.className = 'sky-row-head';
    const cap = document.createElement('span');
    const val = document.createElement('b');
    const fmt = (v) => (step < 1 ? Number(v).toFixed(step < 0.01 ? 3 : 2) : String(Math.round(v)));
    cap.textContent = label;
    val.textContent = fmt(value);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = step;
    input.value = value;
    input.addEventListener('input', () => {
      val.textContent = fmt(input.value);
      onInput(parseFloat(input.value));
    });
    head.append(cap, val);
    row.append(head, input);
    this.panel.appendChild(row);
    this._lastSlider = {
      set: (v) => {
        input.value = v;
        val.textContent = fmt(v);
      },
    };
  }

  _updateSun() {
    setSkySun(this.sky, {
      elevation: this.elevation,
      azimuth: this.azimuth,
      light: this.light,
      lightDistance: this.lightDist,
    });
    this.onSunChange?.();
  }
}
