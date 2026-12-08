// global-space-celestial — AAA WebGPU / WebGL2 TSL Celestial Layer.
//
// Combines one-time CPU-baked procedural astronomical atlases (512x256 lunar
// maria/craters/Tycho-rays/relief-normals + 512x128 galactic Milky Way with
// Great Rift dust lanes & H-II nebulae) with real GPU If() early-outs,
// Lommel-Seeliger + opposition-surge lunar photometry, 3D ray-plane Saturn
// rings with planet shadow, atmospheric twinkling stars with lunar occultation,
// magnitude-gated twilight emergence, shooting stars, and optional aurora.
//
// Preserves the full CelestialBodies public API (settings, setVisible, setSun,
// setSkySun, setMoonPhase, setMoon, setPlanets, setStars, update, dispose)
// while adding setMilkyWay, setMeteors, setAurora, getMoonDirection, and
// getMoonFullness.

import * as THREE from 'three/webgpu';
import {
  Fn,
  uniform, uniformArray, texture,
  vec2, vec3, vec4, float,
  abs, max, min, mix, clamp, smoothstep, saturate,
  dot, cross, normalize, length, pow, exp, log, sin, cos, sqrt, atan, asin,
  floor, fract, oneMinus,
  If, Discard,
  positionLocal,
  instancedBufferAttribute,
  uv,
} from 'three/tsl';
import { createLunarAtlasTexture, createMilkyWayAtlasTexture } from './celestialAtlases.js';

const DEFAULT_RADIUS = 430;
const TWO_PI = Math.PI * 2;

// Galactic coordinate frame (orients the Sagittarius Galactic Core dramatically
// across the southern/eastern night sky).
const GAL_NORTH_VEC = new THREE.Vector3(0.22, 0.44, 0.87).normalize();
const GAL_UP_REF = new THREE.Vector3(0, 1, 0);
const GAL_RIGHT_VEC = new THREE.Vector3().crossVectors(GAL_UP_REF, GAL_NORTH_VEC).normalize();
const GAL_FWD_VEC = new THREE.Vector3().crossVectors(GAL_NORTH_VEC, GAL_RIGHT_VEC).normalize();

function directionFromAngles(elevationDeg, azimuthDeg) {
  const elevation = THREE.MathUtils.degToRad(elevationDeg);
  const azimuth = THREE.MathUtils.degToRad(azimuthDeg);
  const cosEl = Math.cos(elevation);
  return new THREE.Vector3(
    cosEl * Math.cos(azimuth),
    Math.sin(elevation),
    cosEl * Math.sin(azimuth),
  ).normalize();
}

// Build a sun direction that produces a given lunar phase as seen on the sky.
// phase: 0 = new moon, 0.25 = first quarter, 0.5 = full, 0.75 = last quarter, 1 = new again.
function sunDirFromPhase(moonDir, phase) {
  const angle = phase * TWO_PI;
  const up = Math.abs(moonDir.y) > 0.92 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  const east = new THREE.Vector3().crossVectors(up, moonDir).normalize();
  return moonDir.clone().multiplyScalar(Math.cos(angle))
    .addScaledVector(east, Math.sin(angle))
    .normalize();
}

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Generate an astronomically structured star catalog:
// ~58% isotropic celestial sphere + ~42% clustered along the Galactic Plane so
// the Milky Way sparkles with dense resolved star clouds.
function generateStarCatalog(seed, count, radius) {
  const rng = mulberry32(seed);
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const brights = new Float32Array(count);
  const temps = new Float32Array(count);
  const phases = new Float32Array(count);

  const tmp = new THREE.Vector3();
  const galCount = Math.floor(count * 0.42);

  for (let i = 0; i < count; i += 1) {
    if (i < galCount) {
      // Cluster near Galactic equator (Gaussian latitude spread, denser toward core).
      const lon = (rng() - 0.5) * TWO_PI;
      const g1 = Math.max(rng(), 1e-6);
      const g2 = rng();
      const gauss = Math.sqrt(-2 * Math.log(g1)) * Math.cos(TWO_PI * g2);
      const lat = THREE.MathUtils.clamp(gauss * 0.135, -1.2, 1.2);
      const cl = Math.cos(lat);
      tmp.set(0, 0, 0)
        .addScaledVector(GAL_FWD_VEC, cl * Math.cos(lon))
        .addScaledVector(GAL_RIGHT_VEC, cl * Math.sin(lon))
        .addScaledVector(GAL_NORTH_VEC, Math.sin(lat))
        .normalize();
    } else {
      const theta = rng() * TWO_PI;
      const z = rng() * 2 - 1;
      const r = Math.sqrt(Math.max(0, 1 - z * z));
      tmp.set(r * Math.cos(theta), z, r * Math.sin(theta));
    }

    positions[i * 3] = tmp.x * radius;
    positions[i * 3 + 1] = tmp.y * radius;
    positions[i * 3 + 2] = tmp.z * radius;

    // Realistic astronomical power-law magnitude distribution: rare brilliant
    // 1st-magnitude beacons, abundant delicate faint stars.
    const mag = Math.pow(rng(), 5.2);
    const isGalacticFaint = i < galCount && mag < 0.12;
    sizes[i] = isGalacticFaint ? (0.42 + mag * 0.95) : (0.52 + mag * 1.45);
    brights[i] = isGalacticFaint ? (0.24 + mag * 0.65) : (0.30 + mag * 1.05);
    // O/B/A/F/G/K/M stellar temperature distribution (slightly skewed toward warm/white).
    temps[i] = Math.pow(rng(), 0.85);
    phases[i] = rng() * 64.0;
  }

  return { positions, sizes, brights, temps, phases };
}

// ===========================================================================
// TSL Celestial Building Blocks (Pure WebGPU & WebGL2 Compatible)
// ===========================================================================

const angularDist = /*@__PURE__*/ Fn(([a, b]) => sqrt(max(0.0, float(2.0).sub(float(2.0).mul(dot(a, b))))));

// Premultiplied source-over compositing (far-to-near).
const composite = /*@__PURE__*/ Fn(([dst, src]) => {
  const a = clamp(src.w, 0.0, 1.0);
  const rgb = src.rgb.add(dst.rgb.mul(oneMinus(a)));
  const aw = a.add(dst.w.mul(oneMinus(a)));
  return vec4(rgb, aw);
});

// ---- 1. Milky Way (1 Hardware-Filtered Atlas Fetch + GPU Early-Out!) ------
const renderMilkyWay = /*@__PURE__*/ Fn(([dir, uSkySunDir, uMoonDir, uSunDir, uMilkyWayIntensity, uMilkyWayMap, uSpaceFactor]) => {
  const out = vec4(0.0).toVar();
  // Smooth astronomical twilight emergence, OR gentle cosmic prominence in outer space!
  const skyNight = smoothstep(float(-0.02), float(-0.17), uSkySunDir.y);
  const effIntensity = uMilkyWayIntensity.mul(mix(float(1.0), float(1.15), uSpaceFactor));
  const nightVis = max(skyNight, uSpaceFactor).mul(effIntensity);
  const galNorth = vec3(GAL_NORTH_VEC.x, GAL_NORTH_VEC.y, GAL_NORTH_VEC.z);
  const galRight = vec3(GAL_RIGHT_VEC.x, GAL_RIGHT_VEC.y, GAL_RIGHT_VEC.z);
  const galFwd = vec3(GAL_FWD_VEC.x, GAL_FWD_VEC.y, GAL_FWD_VEC.z);
  const galLat = dot(dir, galNorth);

  const visibleHemisphere = dir.y.greaterThan(-0.04).or(uSpaceFactor.greaterThan(0.01));
  If(nightVis.greaterThan(0.002).and(visibleHemisphere).and(abs(galLat).lessThan(0.46)), () => {
    const horizon = mix(smoothstep(-0.03, 0.22, dir.y), float(1.0), uSpaceFactor);
    const lon = atan(dot(dir, galRight), dot(dir, galFwd));
    const uCoord = lon.div(TWO_PI).add(0.5);
    const vCoord = clamp(galLat.div(0.90).add(0.5), 0.0, 1.0);

    const mw = texture(uMilkyWayMap, vec2(uCoord, vCoord));
    const starCloud = mw.r;
    const dustRift = mw.g;
    const nebula = mw.b;
    const fineDust = mw.a;

    // Warm golden-ivory Sagittarius core fading to sapphire-indigo outer spiral arms.
    const coreProx = pow(max(0.0, dot(dir, galFwd).mul(0.5).add(0.5)), 2.2);
    const armCol = mix(vec3(0.38, 0.50, 0.86), vec3(0.95, 0.84, 0.68), coreProx);
    const nebCol = mix(vec3(0.86, 0.34, 0.58), vec3(0.32, 0.72, 0.88), smoothstep(0.3, 0.85, coreProx));

    // Great Rift dark absorbing dust lanes carve dramatic dark veins down the spine.
    const riftCarve = float(1.0).sub(dustRift.mul(0.84));
    const cloudLum = starCloud.mul(riftCarve).add(fineDust.mul(0.28).mul(riftCarve));
    let col = armCol.mul(cloudLum).add(nebCol.mul(nebula).mul(riftCarve).mul(0.34));

    // Subtle real-world moonlight sky-washout (zero atmospheric washout in space!).
    const moonFullness = max(0.0, dot(normalize(uMoonDir).negate(), normalize(uSunDir)));
    const moonElevVis = smoothstep(0.0, 0.35, normalize(uMoonDir).y);
    const moonWash = float(1.0).sub(moonFullness.mul(moonElevVis).mul(0.35).mul(oneMinus(uSpaceFactor)));

    // Smooth Gaussian latitude edge envelope ensures ZERO visible galactic band cutoff!
    const latEnvelope = smoothstep(0.45, 0.18, abs(galLat));
    col = col.mul(horizon).mul(latEnvelope).mul(nightVis).mul(moonWash).mul(0.24);
    const alpha = clamp(length(col).mul(2.0), 0.0, 1.0);
    out.assign(vec4(col, alpha));
  });

  return out;
});

// ---- 2. Telescope-Grade Moon (1 Atlas Fetch + Lommel-Seeliger + Early-Out!) -
const renderMoon = /*@__PURE__*/ Fn(([dir, uMoonDir, uSunDir, uSkySunDir, uMoonSize, uMoonGlow, uMoonHorizonBoost, uMoonMap, uSpaceFactor]) => {
  const out = vec4(0.0).toVar();
  const mDir = normalize(uMoonDir);
  const elev = clamp(mDir.y, 0.0, 1.0);
  const horizonFactor = pow(oneMinus(elev), 1.35).mul(oneMinus(uSpaceFactor));
  const sizeScale = float(1.0).add(uMoonHorizonBoost.mul(0.48).mul(horizonFactor));
  const angularSize = uMoonSize.mul(0.00125).mul(sizeScale);
  const maxR = angularSize.mul(5.2);
  const dist = angularDist(dir, mDir);

  // GPU Early-Out: 99%+ of sky dome pixels skip all Moon shading!
  const moonInSky = dir.y.greaterThan(-0.08).or(uSpaceFactor.greaterThan(0.01));
  If(dist.lessThan(maxR).and(moonInSky), () => {
    const sunDir = normalize(uSunDir);
    const up = abs(mDir.y).greaterThan(0.92).select(vec3(0.0, 0.0, 1.0), vec3(0.0, 1.0, 0.0));
    const right = normalize(cross(up, mDir));
    const top = normalize(cross(mDir, right));

    const disc = smoothstep(angularSize, angularSize.mul(0.968), dist);
    const horizonFade = mix(smoothstep(-0.025, 0.018, dir.y), float(1.0), uSpaceFactor);
    const daylight = smoothstep(-0.05, 0.22, uSkySunDir.y).mul(oneMinus(uSpaceFactor));
    const nightVis = oneMinus(daylight);
    const fullness = saturate(dot(mDir.negate(), sunDir).mul(0.5).add(0.5));

    // Atmospheric Rayleigh horizon extinction (vanishes in orbital vacuum!).
    const airMass = float(1.0).div(max(elev, 0.045));
    const ext = clamp(float(0.19).mul(log(airMass)), 0.0, 0.82).mul(oneMinus(uSpaceFactor));
    const atmoTint = vec3(
      float(1.0).add(ext.mul(0.32)),
      float(1.0).sub(ext.mul(0.24)),
      float(1.0).sub(ext.mul(0.68)),
    );

    const discCol = vec3(0.0).toVar();
    If(disc.greaterThan(0.0005), () => {
      const p = vec2(dot(dir, right), dot(dir, top)).div(angularSize);
      const d2 = dot(p, p);
      const zLocal = sqrt(max(0.0, oneMinus(d2)));
      const nLocal = normalize(vec3(p.x, p.y, zLocal));

      // Exact equirectangular lookup into baked 512x256 Lunar Atlas (0 seams on front disc!).
      const mU = atan(nLocal.x, nLocal.z).div(TWO_PI).add(0.5);
      const mV = float(0.5).sub(asin(clamp(nLocal.y, -1.0, 1.0)).div(Math.PI));
      const mSample = texture(uMoonMap, vec2(mU, mV));

      const regolithAlb = mSample.r;
      const slopeU = mSample.g.mul(2.0).sub(1.0).mul(0.46);
      const slopeV = mSample.b.mul(2.0).sub(1.0).mul(0.46);
      const craterAO = mSample.a;

      // Exact world-space normal on the moon sphere + baked crater/mountain relief!
      const worldN = normalize(right.mul(p.x).add(top.mul(p.y)).sub(mDir.mul(zLocal)));
      const reliefN = normalize(worldN.add(right.mul(slopeU)).add(top.mul(slopeV)));

      // Lommel-Seeliger lunar regolith photometry + Hapke opposition surge!
      // Gives the real Moon its crisp bright flat disc out to the sunlit limb
      // AND dramatic micro-crater relief shadows right along the phase terminator.
      const geomLit = dot(worldN, sunDir);
      const reliefLit = dot(reliefN, sunDir);
      const mu0 = max(reliefLit, 0.0);
      const mu = max(zLocal, 0.06);
      const lommel = mu0.div(mu.add(mu0).add(0.06));
      const oppSurge = float(1.0).add(pow(fullness, 6.0).mul(0.24));
      const terminator = smoothstep(-0.035, 0.075, geomLit);

      // Blend dusty Lommel-Seeliger with crisp terminator crater grazing relief.
      const scatter = mix(lommel.mul(1.85), mu0.mul(1.25), smoothstep(0.35, 0.0, geomLit));
      const litStrength = scatter.mul(terminator).mul(oppSurge);

      // Warm creamy-silver regolith tone (subtle mineral variation between maria & highlands).
      const mareTint = vec3(0.78, 0.80, 0.84);
      const highTint = vec3(1.02, 0.99, 0.94);
      const surfaceTint = mix(mareTint, highTint, smoothstep(0.30, 0.72, regolithAlb));
      const baseAlbedo = surfaceTint.mul(regolithAlb).mul(mix(0.78, 1.0, craterAO));

      // Subtle atmospheric softening in daylight; crisp contrast at night.
      const dayAtten = mix(1.28, 0.56, daylight);
      let moonRgb = baseAlbedo.mul(litStrength).mul(dayAtten);

      // Delicate blue-grey Earthshine on the unlit dark crescent (night/twilight only —
      // vanishes in daytime so blue sky shows naturally through the unlit lunar half!).
      const earthshineStrength = nightVis.mul(float(1.0).sub(fullness.mul(0.65))).mul(0.055);
      const earthshine = vec3(0.42, 0.54, 0.78).mul(regolithAlb).mul(oneMinus(terminator)).mul(earthshineStrength);
      moonRgb = moonRgb.add(earthshine);

      // Subtle limb softening right at the very edge (anti-aliasing + micro-regolith edge).
      const limbSoft = pow(max(zLocal, 0.0), 0.16);
      discCol.assign(moonRgb.mul(atmoTint).mul(limbSoft).mul(disc));
    });

    // Multi-lobe atmospheric lunar aureole + faint icy corona ring (scales with fullness & night).
    const glowScale = uMoonGlow.mul(mix(0.18, 1.0, fullness)).mul(mix(0.06, 1.0, nightVis));
    const aureoleR = angularSize.mul(2.15);
    const aureole = exp(dist.mul(dist).negate().div(aureoleR.mul(aureoleR))).mul(0.55);
    const broadR = angularSize.mul(4.2);
    const broadGlow = exp(dist.mul(dist).negate().div(broadR.mul(broadR))).mul(0.16);
    const coronaRing = exp(pow(dist.sub(angularSize.mul(3.1)).div(angularSize.mul(0.68)), 2.0).negate()).mul(0.065);

    const haloIntensity = aureole.add(broadGlow).add(coronaRing).mul(glowScale).mul(oneMinus(disc.mul(0.85)));
    const haloColor = mix(vec3(0.60, 0.72, 0.94), vec3(0.92, 0.56, 0.30), ext);

    const finalRgb = discCol.add(haloColor.mul(haloIntensity)).mul(horizonFade);
    const alpha = max(disc, haloIntensity.mul(0.55)).mul(horizonFade);
    out.assign(vec4(finalRgb, alpha));
  });

  return out;
});

// ---- 3. Iconic Planets + 3D Ray-Plane Saturn Rings (GPU Early-Out!) -------
const renderPlanet = /*@__PURE__*/ Fn(([
  dir, index, uPlanetsVisible, uPlanetScale, uPlanetGlow,
  uPlanetDir, uPlanetSize, uPlanetGlowBase, uPlanetColorA, uPlanetColorB,
  uPlanetBands, uSunDir, uSkySunDir, uTime, uSpaceFactor,
]) => {
  const out = vec4(0.0).toVar();
  const pDir = normalize(uPlanetDir.element(index));
  // Boost planet presence slightly in outer space so Saturn's rings & Jupiter look dramatic!
  const effScale = uPlanetScale.mul(float(1.0).add(uSpaceFactor.mul(1.15)));
  const angularSize = uPlanetSize.element(index).mul(effScale).mul(0.00072);
  const isSaturn = float(index).greaterThan(2.5);
  const boundMult = isSaturn.select(float(4.5), float(3.8));
  const dist = angularDist(dir, pDir);
  // Planets emerge gracefully during twilight, OR shine brightly in outer space!
  const planetVis = max(smoothstep(float(0.06), float(-0.08), uSkySunDir.y), uSpaceFactor).mul(uPlanetsVisible);

  // GPU Early-Out: 99.6% of sky dome pixels skip all planet & ring math!
  const planetInSky = dir.y.greaterThan(-0.04).or(uSpaceFactor.greaterThan(0.01));
  If(planetVis.greaterThan(0.002).and(dist.lessThan(angularSize.mul(boundMult))).and(planetInSky), () => {
    const up = abs(pDir.y).greaterThan(0.92).select(vec3(0.0, 0.0, 1.0), vec3(0.0, 1.0, 0.0));
    const right = normalize(cross(up, pDir));
    const top = normalize(cross(pDir, right));
    const lp = vec2(dot(dir, right), dot(dir, top)).div(angularSize);
    const dd = dot(lp, lp);
    const disc = smoothstep(angularSize, angularSize.mul(0.92), dist);
    const sunDir = normalize(uSunDir);
    const horizonFade = mix(smoothstep(-0.03, 0.08, dir.y), float(1.0), uSpaceFactor);

    // Light direction in planet local tangent frame for consistent phase & ring shadows.
    const lightLocal = normalize(vec3(dot(sunDir, right), dot(sunDir, top), max(dot(sunDir, pDir.negate()), -0.65)));

    const bodyCol = vec3(0.0).toVar();
    If(disc.greaterThan(0.001), () => {
      const zS = sqrt(max(0.0, oneMinus(dd)));
      const nLocal = normalize(vec3(lp.x, lp.y, zS));
      const worldN = normalize(right.mul(lp.x).add(top.mul(lp.y)).sub(pDir.mul(zS)));
      const lit = dot(worldN, sunDir);
      const day = smoothstep(-0.10, 0.16, lit);
      const lambert = max(0.0, lit);
      const limb = pow(max(zS, 0.0), 0.38);
      const fres = pow(oneMinus(max(zS, 0.0)), 3.0);

      // Cheap pure-trig planetary bands / desert / storm markings (zero 3D simplex cost!).
      const lat = nLocal.y;
      const lon = atan(nLocal.x, zS).add(uTime.mul(0.012));
      const swirl = sin(lat.mul(14.0).add(sin(lon.mul(3.0).add(lat.mul(6.0))).mul(0.35))).mul(0.5).add(0.5);
      const fineBand = sin(lat.mul(28.0).sub(cos(lon.mul(5.0)).mul(0.22))).mul(0.5).add(0.5);

      // Rocky worlds (Mars / Venus): mottled continents + polar ice cap on Mars.
      const mottle = sin(lon.mul(3.4).add(lat.mul(4.1))).mul(cos(lon.mul(2.1).sub(lat.mul(5.3)))).mul(0.5).add(0.5);
      const polarCap = smoothstep(0.76, 0.88, abs(lat)).mul(float(index).lessThan(0.5).select(float(1.0), float(0.0)));
      const rocky = mix(
        mix(uPlanetColorB.element(index), uPlanetColorA.element(index), smoothstep(0.25, 0.78, mottle)),
        vec3(0.95, 0.94, 0.92),
        polarCap.mul(0.85),
      );

      // Gas giants (Jupiter / Saturn): zonal cloud belts + Great Red Spot on Jupiter!
      let gas = mix(uPlanetColorB.element(index), uPlanetColorA.element(index), float(0.36).add(swirl.mul(0.46)).add(fineBand.mul(0.18)));
      const isJupiter = float(index).greaterThan(1.5).and(float(index).lessThan(2.5));
      const spotDist = length(vec2(lp.x.sub(0.22).mul(0.65), lp.y.add(0.24).mul(1.35)));
      const redSpot = smoothstep(0.20, 0.06, spotDist).mul(isJupiter.select(float(1.0), float(0.0)));
      gas = mix(gas, vec3(0.82, 0.34, 0.18), redSpot.mul(0.78));

      const surf = mix(rocky, gas, uPlanetBands.element(index));
      const shaded = surf.mul(float(0.06).add(day.mul(1.38).mul(float(0.45).add(lambert.mul(0.55))))).mul(limb);
      const atmoRim = uPlanetColorA.element(index).mul(fres).mul(day).mul(0.52);
      bodyCol.assign(shaded.add(atmoRim).mul(disc));
    });

    // --- 3D Ray-Plane Tilted Saturn Rings (Cassini Division + Planet Shadow!) ---
    const ringCol = vec3(0.0).toVar();
    const ringAlpha = float(0.0).toVar();
    const ringInFront = float(0.0).toVar();
    If(isSaturn, () => {
      // Tilted ring plane normal in Saturn's local frame (26.7 deg tilt + roll).
      const ringN = normalize(vec3(0.18, 0.90, 0.39));
      // Orthographic camera ray in local Saturn space: origin=(lp.x, lp.y, 0), rayDir=(0, 0, -1).
      // Intersect plane dot(P, ringN) = 0 -> zHit = -(lp.x * ringN.x + lp.y * ringN.y) / ringN.z.
      const zHit = lp.x.mul(ringN.x).add(lp.y.mul(ringN.y)).negate().div(ringN.z);
      const hitP = vec3(lp.x, lp.y, zHit);
      const rRing = length(hitP);

      const inRings = rRing.greaterThan(1.26).and(rRing.lessThan(2.38));
      If(inRings, () => {
        // Icy ring radial density: faint C-ring, bright B-ring, crisp Cassini Division, A-ring.
        const innerFade = smoothstep(1.26, 1.38, rRing);
        const outerFade = oneMinus(smoothstep(2.26, 2.38, rRing));
        const bRing = smoothstep(1.48, 1.56, rRing).mul(oneMinus(smoothstep(1.88, 1.93, rRing)));
        const cassiniGap = float(1.0).sub(smoothstep(1.91, 1.95, rRing).mul(oneMinus(smoothstep(2.01, 2.05, rRing))).mul(0.92));
        const fineRinglets = sin(rRing.mul(52.0)).mul(0.12).add(sin(rRing.mul(118.0)).mul(0.06)).add(0.82);

        const density = innerFade.mul(outerFade).mul(float(0.32).add(bRing.mul(0.62))).mul(cassiniGap).mul(fineRinglets);

        // Cast Saturn's spherical shadow onto the back half of the rings.
        const projOnLight = dot(hitP, lightLocal);
        const perpDist = length(hitP.sub(lightLocal.mul(projOnLight)));
        const inShadow = projOnLight.lessThan(0.0).select(smoothstep(0.92, 1.05, perpDist), float(1.0));

        const ringBase = mix(vec3(0.76, 0.68, 0.56), vec3(0.96, 0.90, 0.76), bRing);
        ringCol.assign(ringBase.mul(float(0.12).add(inShadow.mul(0.98))));
        ringAlpha.assign(clamp(density.mul(0.88), 0.0, 0.92));
        ringInFront.assign(zHit.greaterThan(0.0).select(float(1.0), float(0.0)));
      });
    });

    // Composite back-rings -> planet sphere -> front-rings!
    const backRings = ringCol.mul(ringAlpha).mul(oneMinus(ringInFront)).mul(oneMinus(disc));
    const frontMask = ringAlpha.mul(ringInFront);
    let combined = mix(bodyCol.add(backRings), ringCol, frontMask);

    // Soft planetary starlight halo (visible at naked-eye scales).
    const glowR = angularSize.mul(3.2);
    const glow = exp(dist.mul(dist).negate().div(glowR.mul(glowR))).mul(uPlanetGlowBase.element(index)).mul(uPlanetGlow);
    combined = combined.add(uPlanetColorA.element(index).mul(glow).mul(0.72));

    const alpha = max(max(disc, ringAlpha), glow.mul(0.55)).mul(horizonFade).mul(planetVis);
    out.assign(vec4(combined.mul(horizonFade).mul(planetVis), alpha));
  });

  return out;
});

// ---- 4. Occasional Shooting Stars (Meteors) — Zero Extra Draw Calls! ------
const renderMeteors = /*@__PURE__*/ Fn(([dir, uTime, uSkySunDir, uMeteorsEnabled, uSpaceFactor]) => {
  const out = vec4(0.0).toVar();
  const nightVis = max(smoothstep(float(-0.04), float(-0.15), uSkySunDir.y), uSpaceFactor).mul(uMeteorsEnabled);

  If(nightVis.greaterThan(0.01).and(dir.y.greaterThan(0.06)), () => {
    const cycleLen = float(9.5);
    const cycleId = floor(uTime.div(cycleLen));
    const phase = fract(uTime.div(cycleLen));
    // Active window: 0.75s bright streak per 9.5s cycle.
    const activeDur = float(0.085);

    If(phase.lessThan(activeDur), () => {
      const tNorm = phase.div(activeDur); // 0..1 progress along streak
      // Deterministic pseudo-random start direction and tangent heading per cycle.
      const h1 = fract(sin(cycleId.mul(127.1).add(31.7)).mul(43758.5453));
      const h2 = fract(sin(cycleId.mul(269.5).add(183.3)).mul(43758.5453));
      const h3 = fract(sin(cycleId.mul(419.2).add(71.9)).mul(43758.5453));

      const az = h1.mul(TWO_PI);
      const el = float(0.28).add(h2.mul(0.85));
      const startDir = normalize(vec3(cos(el).mul(cos(az)), sin(el), cos(el).mul(sin(az))));
      const upRef = vec3(0.0, 1.0, 0.0);
      const east = normalize(cross(upRef, startDir));
      const north = normalize(cross(startDir, east));
      const heading = h3.mul(TWO_PI);
      const velDir = normalize(east.mul(cos(heading)).add(north.mul(sin(heading))).sub(upRef.mul(0.35)));

      const arcLen = float(0.24);
      const headDir = normalize(startDir.add(velDir.mul(tNorm.mul(arcLen))));
      const distToHead = angularDist(dir, headDir);

      If(distToHead.lessThan(0.11), () => {
        // Project dir onto meteor trail segment behind headDir.
        const rel = dir.sub(headDir);
        const along = dot(rel, velDir.negate()); // distance behind head (> 0 along tail)
        const perp = length(rel.sub(velDir.negate().mul(along)));
        const tailLen = float(0.075);

        const inTail = smoothstep(0.0, 0.004, along).mul(oneMinus(smoothstep(0.0, tailLen, along)));
        const lineWidth = mix(float(0.0014), float(0.0003), clamp(along.div(tailLen), 0.0, 1.0));
        const beam = exp(perp.mul(perp).negate().div(lineWidth.mul(lineWidth)));
        const headGlow = exp(distToHead.mul(distToHead).negate().div(0.000018)).mul(1.8);

        const lifeEnv = smoothstep(0.0, 0.14, tNorm).mul(oneMinus(smoothstep(0.65, 1.0, tNorm)));
        const tailGrad = mix(vec3(0.82, 0.95, 1.0), vec3(1.0, 0.68, 0.35), clamp(along.div(tailLen), 0.0, 1.0));
        const col = tailGrad.mul(beam.mul(inTail).mul(1.6).add(headGlow)).mul(lifeEnv).mul(nightVis);
        out.assign(vec4(col, clamp(length(col), 0.0, 1.0)));
      });
    });
  });

  return out;
});

// ---- 5. Optional Aurora Borealis Curtains (Zero Cost When Intensity == 0!) --
const renderAurora = /*@__PURE__*/ Fn(([dir, uTime, uSkySunDir, uAuroraIntensity, uSpaceFactor]) => {
  const out = vec4(0.0).toVar();
  // Aurora is an upper-atmosphere phenomenon — fade it out completely before entering orbit.
  const atmoVis = oneMinus(smoothstep(float(0.15), float(0.85), uSpaceFactor));
  const nightVis = smoothstep(float(-0.04), float(-0.16), uSkySunDir.y).mul(uAuroraIntensity).mul(atmoVis);

  If(nightVis.greaterThan(0.002).and(dir.y.greaterThan(0.03)).and(dir.y.lessThan(0.80)), () => {
    // Organic shimmering Icelandic Aurora Borealis curtains: vertically draped
    // ribbons sweeping across azimuth with gentle wave folds & emerald-to-violet fade!
    const az = atan(dir.z, dir.x);
    const t = uTime.mul(0.24);
    const fold1 = sin(az.mul(2.6).add(t.mul(0.8)).add(sin(az.mul(1.3).sub(t.mul(0.45))).mul(1.6)));
    const fold2 = sin(az.mul(5.2).sub(t.mul(1.1)).add(cos(az.mul(2.1).add(t.mul(0.6))).mul(1.2)));
    // Vertical curtain base undulates gently with azimuth
    const baseEl = float(0.16).add(fold1.mul(0.065)).add(fold2.mul(0.032));
    const hAboveBase = dir.y.sub(baseEl);
    // Sharp luminous lower edge + soft towering vertical curtain glow upward
    const curtainMask = smoothstep(-0.02, 0.055, hAboveBase).mul(exp(max(hAboveBase, 0.0).mul(-4.8)));
    // Vertical magnetic-field shimmer rays rippling along the curtain
    const vertRays = sin(az.mul(22.0).add(fold1.mul(4.5)).add(t.mul(1.8))).mul(0.28)
      .add(sin(az.mul(39.0).sub(t.mul(2.4))).mul(0.16))
      .add(0.62);
    const ribbonEnv = smoothstep(-0.35, 0.65, fold1.mul(0.65).add(fold2.mul(0.35)));
    const colGrad = mix(vec3(0.06, 0.96, 0.56), vec3(0.56, 0.16, 0.92), smoothstep(0.04, 0.34, hAboveBase));
    const col = colGrad.mul(curtainMask).mul(vertRays).mul(ribbonEnv).mul(nightVis).mul(0.85);
    out.assign(vec4(col, clamp(length(col), 0.0, 1.0)));
  });

  return out;
});

// ===========================================================================
// CelestialBodies — Public API (100% Backward Compatible + New Extensions)
// ===========================================================================
export class CelestialBodies {
  constructor({ scene, camera, renderer, radius = DEFAULT_RADIUS } = {}) {
    this.scene = scene;
    this.camera = camera;
    this.renderer = renderer;
    this.radius = radius;
    this.group = new THREE.Group();
    this.group.name = 'celestial-bodies';
    this._moonDirCache = new THREE.Vector3();
    this.settings = {
      visible: true,
      sunElevation: 30,
      sunAzimuth: 28,
      moonPhase: 0.62,
      moonElevation: 34,
      moonAzimuth: -62,
      moonSize: 18,
      moonGlow: 0.26,
      moonHorizonBoost: 1,
      planetsVisible: true,
      planetScale: 1,
      planetGlow: 1,
      starsVisible: true,
      starOpacity: 0.92,
      starSize: 1,
      milkyWayIntensity: 1.0,
      meteorsEnabled: true,
      auroraIntensity: 0.0,
    };
  }

  init() {
    this.moonAtlas = createLunarAtlasTexture(512, 256);
    this.milkyWayAtlas = createMilkyWayAtlasTexture(512, 128);
    this.material = createCelestialMaterial(this.settings, this.moonAtlas, this.milkyWayAtlas);
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(this.radius, 96, 48), this.material);
    this.dome.name = 'shader-celestial-dome';
    this.dome.renderOrder = -6;
    this.group.add(this.dome);
    this._buildStarField();
    this._syncMoonOccultation();
    this.scene.add(this.group);
    return this;
  }

  _buildStarField() {
    const count = 15000;
    const cat = generateStarCatalog(1337, count, this.radius);

    const quad = new THREE.BufferGeometry();
    quad.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      -0.5, -0.5, 0.0,  0.5, -0.5, 0.0,  0.5, 0.5, 0.0,
      -0.5, -0.5, 0.0,  0.5, 0.5, 0.0,  -0.5, 0.5, 0.0,
    ]), 3));
    quad.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([
      0.0, 0.0, 1.0, 0.0, 1.0, 1.0,
      0.0, 0.0, 1.0, 1.0, 0.0, 1.0,
    ]), 2));

    const iPositionAttr = new THREE.InstancedBufferAttribute(cat.positions, 3);
    const iSizeAttr = new THREE.InstancedBufferAttribute(cat.sizes, 1);
    const iBrightAttr = new THREE.InstancedBufferAttribute(cat.brights, 1);
    const iTempAttr = new THREE.InstancedBufferAttribute(cat.temps, 1);
    const iPhaseAttr = new THREE.InstancedBufferAttribute(cat.phases, 1);

    quad.setAttribute('iPosition', iPositionAttr);
    quad.setAttribute('iSize', iSizeAttr);
    quad.setAttribute('iBright', iBrightAttr);
    quad.setAttribute('iTemp', iTempAttr);
    quad.setAttribute('iPhase', iPhaseAttr);
    quad.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), this.radius);

    this.starMaterial = createStarMaterial(this.settings, this.renderer, {
      iPosition: iPositionAttr,
      iSize: iSizeAttr,
      iBright: iBrightAttr,
      iTemp: iTempAttr,
      iPhase: iPhaseAttr,
    });
    this.stars = new THREE.InstancedMesh(quad, this.starMaterial, count);
    this.stars.name = 'celestial-stars';
    this.stars.frustumCulled = false;
    this.stars.renderOrder = -7;

    const identity = new THREE.Matrix4();
    for (let i = 0; i < count; i += 1) this.stars.setMatrixAt(i, identity);
    this.stars.instanceMatrix.needsUpdate = true;
    this.group.add(this.stars);
  }

  _syncMoonOccultation() {
    if (!this.starMaterial) return;
    const moonDir = directionFromAngles(this.settings.moonElevation, this.settings.moonAzimuth);
    const elev = THREE.MathUtils.clamp(moonDir.y, 0, 1);
    const horizonFactor = Math.pow(1 - elev, 1.35);
    const sizeScale = 1 + (this.settings.moonHorizonBoost ?? 1) * 0.48 * horizonFactor;
    const angularSize = this.settings.moonSize * 0.00125 * sizeScale;
    const su = this.starMaterial.userData.uniforms;
    su.uMoonDir.value.copy(moonDir);
    su.uMoonAngularSize.value = angularSize;
  }

  getMoonDirection(target = this._moonDirCache) {
    return target.copy(directionFromAngles(this.settings.moonElevation, this.settings.moonAzimuth));
  }

  getMoonFullness() {
    // 0 = new moon, 1 = full moon
    return 0.5 - 0.5 * Math.cos((this.settings.moonPhase ?? 0.5) * TWO_PI);
  }

  setVisible(visible) {
    this.settings.visible = Boolean(visible);
    this.group.visible = this.settings.visible;
  }

  setSun(options = {}) {
    Object.assign(this.settings, options);
    if (!this.material) return;
    this.material.userData.uniforms.uSunDir.value.copy(directionFromAngles(this.settings.sunElevation, this.settings.sunAzimuth));
  }

  setSkySun(dir) {
    if (this.material) this.material.userData.uniforms.uSkySunDir.value.copy(dir).normalize();
    if (this.starMaterial) this.starMaterial.userData.uniforms.uSkySunDir.value.copy(dir).normalize();
  }

  setMoonPhase(phase) {
    this.settings.moonPhase = phase;
    if (!this.material) return;
    const moonDir = directionFromAngles(this.settings.moonElevation, this.settings.moonAzimuth);
    this.material.userData.uniforms.uSunDir.value.copy(sunDirFromPhase(moonDir, phase));
  }

  setMoon(options = {}) {
    const moved = options.moonElevation !== undefined || options.moonAzimuth !== undefined;
    Object.assign(this.settings, options);
    if (!this.material) return;
    const moonDir = directionFromAngles(this.settings.moonElevation, this.settings.moonAzimuth);
    const u = this.material.userData.uniforms;
    u.uMoonDir.value.copy(moonDir);
    u.uMoonSize.value = this.settings.moonSize;
    u.uMoonGlow.value = this.settings.moonGlow;
    u.uMoonHorizonBoost.value = this.settings.moonHorizonBoost;
    if (moved) u.uSunDir.value.copy(sunDirFromPhase(moonDir, this.settings.moonPhase ?? 0));
    this._syncMoonOccultation();
  }

  setPlanets(options = {}) {
    Object.assign(this.settings, options);
    if (!this.material) return;
    const u = this.material.userData.uniforms;
    u.uPlanetsVisible.value = this.settings.planetsVisible ? 1 : 0;
    u.uPlanetScale.value = this.settings.planetScale;
    u.uPlanetGlow.value = this.settings.planetGlow;
  }

  setStars(options = {}) {
    Object.assign(this.settings, options);
    if (this.starMaterial) {
      const u = this.starMaterial.userData.uniforms;
      u.uStarsVisible.value = this.settings.starsVisible ? 1 : 0;
      u.uStarOpacity.value = this.settings.starOpacity;
      u.uStarSize.value = this.settings.starSize;
    }
  }

  setMilkyWay(intensity) {
    this.settings.milkyWayIntensity = THREE.MathUtils.clamp(intensity, 0, 2.5);
    if (this.material) {
      this.material.userData.uniforms.uMilkyWayIntensity.value = this.settings.milkyWayIntensity;
    }
  }

  setMeteors(enabled) {
    this.settings.meteorsEnabled = Boolean(enabled);
    if (this.material) {
      this.material.userData.uniforms.uMeteorsEnabled.value = this.settings.meteorsEnabled ? 1 : 0;
    }
  }

  setAurora(intensity) {
    this.settings.auroraIntensity = THREE.MathUtils.clamp(intensity, 0, 2.0);
    if (this.material) {
      this.material.userData.uniforms.uAuroraIntensity.value = this.settings.auroraIntensity;
    }
  }

  /** Set orbital outer-space factor (0 = planetary surface, 1 = pure 360° outer space!). */
  setSpaceFactor(factor = 0) {
    const clamped = THREE.MathUtils.clamp(Number(factor) || 0, 0, 1);
    this.settings.spaceFactor = clamped;
    if (this.material) {
      this.material.userData.uniforms.uSpaceFactor.value = clamped;
    }
    if (this.starMaterial) {
      this.starMaterial.userData.uniforms.uSpaceFactor.value = clamped;
    }
  }

  update(time = 0) {
    if (this.camera) this.group.position.copy(this.camera.position);
    if (this.material) this.material.userData.uniforms.uTime.value = time;
    if (this.starMaterial) {
      this.starMaterial.userData.uniforms.uTime.value = time;
      if (this.renderer) {
        const pr = this.renderer.getPixelRatio();
        if (this.starMaterial.userData.uniforms.uPixelRatio.value !== pr) {
          this.starMaterial.userData.uniforms.uPixelRatio.value = pr;
        }
      }
    }
  }

  dispose() {
    this.scene?.remove(this.group);
    this.moonAtlas?.dispose?.();
    this.milkyWayAtlas?.dispose?.();
    this.group.traverse((obj) => {
      obj.geometry?.dispose?.();
      obj.material?.dispose?.();
    });
  }
}

// ===========================================================================
// Material Builders
// ===========================================================================

function createCelestialMaterial(settings, moonAtlas, milkyWayAtlas) {
  const uTime = uniform(0);
  const uSunDir = uniform(sunDirFromPhase(directionFromAngles(settings.moonElevation, settings.moonAzimuth), settings.moonPhase ?? 0.62));
  const uSkySunDir = uniform(new THREE.Vector3(0.45, 0.86, 0.24).normalize());
  const uMoonDir = uniform(directionFromAngles(settings.moonElevation, settings.moonAzimuth));
  const uMoonSize = uniform(settings.moonSize);
  const uMoonGlow = uniform(settings.moonGlow);
  const uMoonHorizonBoost = uniform(settings.moonHorizonBoost);
  const uMilkyWayIntensity = uniform(settings.milkyWayIntensity ?? 1.0);
  const uMeteorsEnabled = uniform(settings.meteorsEnabled ? 1 : 0);
  const uAuroraIntensity = uniform(settings.auroraIntensity ?? 0.0);
  const uPlanetsVisible = uniform(settings.planetsVisible ? 1 : 0);
  const uPlanetScale = uniform(settings.planetScale);
  const uPlanetGlow = uniform(settings.planetGlow);
  const uSpaceFactor = uniform(settings.spaceFactor ?? 0.0);

  // 0: Mars, 1: Venus, 2: Jupiter (with Great Red Spot), 3: Saturn (with 3D Rings!)
  const uPlanetDir = uniformArray([
    directionFromAngles(22, 34),
    directionFromAngles(28, 92),
    directionFromAngles(40, 134),
    directionFromAngles(28, -112),
  ], 'vec3');
  const uPlanetSize = uniformArray([3.2, 2.3, 5.2, 4.4]);
  const uPlanetGlowBase = uniformArray([0.36, 0.48, 0.34, 0.30]);
  const uPlanetColorA = uniformArray([
    new THREE.Color('#d26a3c'), // Mars terracotta
    new THREE.Color('#f4e2b8'), // Venus pearlescent
    new THREE.Color('#e2c89c'), // Jupiter cream zones
    new THREE.Color('#ead4a2'), // Saturn pale gold
  ], 'color');
  const uPlanetColorB = uniformArray([
    new THREE.Color('#5a2716'), // Mars dark basalt
    new THREE.Color('#a69268'), // Venus cloud shadows
    new THREE.Color('#965e3b'), // Jupiter rust belts
    new THREE.Color('#988052'), // Saturn tawny bands
  ], 'color');
  const uPlanetBands = uniformArray([0, 0, 1, 1]);

  const uMoonMap = texture(moonAtlas);
  const uMilkyWayMap = texture(milkyWayAtlas);
  const dir = positionLocal.normalize();

  // Far-to-near composite: Milky Way -> Aurora -> Meteors -> 4 Planets (incl. Saturn rings) -> Moon.
  const fragment = Fn(() => {
    let color = renderMilkyWay(dir, uSkySunDir, uMoonDir, uSunDir, uMilkyWayIntensity, uMilkyWayMap, uSpaceFactor);
    color = composite(color, renderAurora(dir, uTime, uSkySunDir, uAuroraIntensity, uSpaceFactor));
    color = composite(color, renderMeteors(dir, uTime, uSkySunDir, uMeteorsEnabled, uSpaceFactor));
    color = composite(color, renderPlanet(dir, 0, uPlanetsVisible, uPlanetScale, uPlanetGlow, uPlanetDir, uPlanetSize, uPlanetGlowBase, uPlanetColorA, uPlanetColorB, uPlanetBands, uSunDir, uSkySunDir, uTime, uSpaceFactor));
    color = composite(color, renderPlanet(dir, 1, uPlanetsVisible, uPlanetScale, uPlanetGlow, uPlanetDir, uPlanetSize, uPlanetGlowBase, uPlanetColorA, uPlanetColorB, uPlanetBands, uSunDir, uSkySunDir, uTime, uSpaceFactor));
    color = composite(color, renderPlanet(dir, 2, uPlanetsVisible, uPlanetScale, uPlanetGlow, uPlanetDir, uPlanetSize, uPlanetGlowBase, uPlanetColorA, uPlanetColorB, uPlanetBands, uSunDir, uSkySunDir, uTime, uSpaceFactor));
    color = composite(color, renderPlanet(dir, 3, uPlanetsVisible, uPlanetScale, uPlanetGlow, uPlanetDir, uPlanetSize, uPlanetGlowBase, uPlanetColorA, uPlanetColorB, uPlanetBands, uSunDir, uSkySunDir, uTime, uSpaceFactor));
    color = composite(color, renderMoon(dir, uMoonDir, uSunDir, uSkySunDir, uMoonSize, uMoonGlow, uMoonHorizonBoost, uMoonMap, uSpaceFactor));

    If(color.w.lessThanEqual(0.001), () => { Discard(); });
    return color;
  });

  const material = new THREE.MeshBasicNodeMaterial();
  material.transparent = true;
  material.depthWrite = false;
  material.depthTest = true;
  material.blending = THREE.AdditiveBlending;
  material.toneMapped = false;
  material.side = THREE.BackSide;
  material.fragmentNode = fragment();

  material.userData.uniforms = {
    uTime, uSunDir, uSkySunDir, uMoonDir, uMoonSize, uMoonGlow, uMoonHorizonBoost,
    uMilkyWayIntensity, uMeteorsEnabled, uAuroraIntensity, uSpaceFactor,
    uPlanetsVisible, uPlanetScale, uPlanetGlow,
    uPlanetDir, uPlanetSize, uPlanetGlowBase, uPlanetColorA, uPlanetColorB, uPlanetBands,
  };
  return material;
}

// Planck blackbody O/B/A/F/G/K/M stellar colors (0 = cool M-giant -> 1 = hot O/B sapphire).
function starColor(t) {
  const cM = vec3(1.00, 0.56, 0.34);
  const cK = vec3(1.00, 0.82, 0.58);
  const cG = vec3(1.00, 0.96, 0.88);
  const cA = vec3(0.92, 0.96, 1.00);
  const cB = vec3(0.68, 0.82, 1.00);
  const t1 = t.lessThan(0.25);
  const t2 = t.lessThan(0.50);
  const t3 = t.lessThan(0.75);
  return t1.select(
    mix(cM, cK, t.div(0.25)),
    t2.select(
      mix(cK, cG, t.sub(0.25).div(0.25)),
      t3.select(
        mix(cG, cA, t.sub(0.50).div(0.25)),
        mix(cA, cB, t.sub(0.75).div(0.25)),
      ),
    ),
  );
}

function createStarMaterial(settings, renderer, attrs) {
  const uTime = uniform(0);
  const uStarSize = uniform(settings.starSize);
  const uStarOpacity = uniform(settings.starOpacity);
  const uStarsVisible = uniform(settings.starsVisible ? 1 : 0);
  const uBasePixels = uniform(2.35);
  const uPixelRatio = uniform(renderer ? renderer.getPixelRatio() : (typeof window !== 'undefined' ? window.devicePixelRatio : 1));
  const uSkySunDir = uniform(new THREE.Vector3(0.45, 0.86, 0.24).normalize());
  const uMoonDir = uniform(directionFromAngles(settings.moonElevation, settings.moonAzimuth));
  const uMoonAngularSize = uniform(settings.moonSize * 0.00125);
  const uSpaceFactor = uniform(settings.spaceFactor ?? 0.0);

  const iPosition = instancedBufferAttribute(attrs.iPosition, 'vec3');
  const iSize = instancedBufferAttribute(attrs.iSize, 'float');
  const iBright = instancedBufferAttribute(attrs.iBright, 'float');
  const iTemp = instancedBufferAttribute(attrs.iTemp, 'float');
  const iPhase = instancedBufferAttribute(attrs.iPhase, 'float');

  const skyDir = normalize(iPosition);

  // Magnitude-gated astronomical twilight emergence: brightest 1st-magnitude
  // stars appear first at dusk while faint mag-6 stars appear in deep night!
  const brightNorm = clamp(iBright.sub(0.25).div(1.25), 0.0, 1.0);
  const emergeStart = mix(float(-0.04), float(0.035), brightNorm);
  const emergeEnd = mix(float(-0.18), float(-0.07), brightNorm);
  const twilightVis = max(smoothstep(emergeStart, emergeEnd, uSkySunDir.y), uSpaceFactor);

  // Exact lunar occultation: hide stars behind the Moon's disc!
  const behindMoon = angularDist(skyDir, normalize(uMoonDir)).lessThan(uMoonAngularSize.mul(0.99));
  const horizon = mix(smoothstep(-0.02, 0.16, skyDir.y), float(1.0), uSpaceFactor);
  const culled = uStarsVisible.lessThan(0.5)
    .or(twilightVis.lessThanEqual(0.002))
    .or(horizon.lessThanEqual(0.0))
    .or(behindMoon);

  // Brightest stars get a subtle sprite margin for delicate diffraction pinpoints (never oversized blobs).
  const isBeacon = smoothstep(0.85, 1.32, iBright);
  const dpiScale = clamp(uPixelRatio, 1.0, 1.35);
  const size = uBasePixels.mul(uStarSize).mul(iSize).mul(float(1.0).add(isBeacon.mul(0.32))).mul(dpiScale);

  const material = new THREE.PointsNodeMaterial();
  material.positionNode = iPosition;
  material.scaleNode = culled.select(float(0.0), size);
  material.sizeAttenuation = false;

  material.fragmentNode = Fn(() => {
    const c = uv().mul(2.0).sub(1.0);
    const r2 = dot(c, c);
    If(r2.greaterThan(1.0), () => { Discard(); });

    // Subtle atmospheric scintillation (gentle brightness shimmer, never large pulsing blobs).
    const airmass = clamp(float(1.0).div(max(skyDir.y, 0.12)), 1.0, 4.0);
    const twSpeed = float(1.4).add(airmass.mul(0.55));
    const twWave = sin(uTime.mul(twSpeed).add(iPhase))
      .mul(0.6)
      .add(sin(uTime.mul(twSpeed.mul(1.83)).add(iPhase.mul(2.3))).mul(0.4));
    const twAmp = clamp(float(0.04).add(airmass.mul(0.035)), 0.04, 0.18).mul(oneMinus(uSpaceFactor));
    const twinkle = float(1.0).add(twWave.mul(twAmp));

    // Crisp pinpoint Airy disc core + subtle micro-halo + delicate 4-point spikes on rare 1st-mag stars.
    const core = exp(r2.div(0.042).negate());
    const halo = exp(r2.div(0.22).negate()).mul(0.14);
    const spikeX = exp(abs(c.y).mul(22.0).negate()).mul(exp(abs(c.x).mul(4.5).negate()));
    const spikeY = exp(abs(c.x).mul(22.0).negate()).mul(exp(abs(c.y).mul(4.5).negate()));
    const spikes = spikeX.add(spikeY).mul(isBeacon).mul(0.28);

    const intensity = core.add(halo).add(spikes)
      .mul(iBright)
      .mul(twinkle)
      .mul(uStarOpacity)
      .mul(twilightVis)
      .mul(horizon);
    If(intensity.lessThanEqual(0.002), () => { Discard(); });

    // Subtle chromatic horizon scintillation flash (like Sirius near the horizon!).
    const baseCol = starColor(iTemp);
    const chromShift = smoothstep(1.8, 4.5, airmass).mul(twWave).mul(0.22);
    const col = vec3(
      baseCol.r.mul(float(1.0).add(chromShift)),
      baseCol.g,
      baseCol.b.mul(float(1.0).sub(chromShift)),
    ).mul(intensity);

    return vec4(col, clamp(intensity, 0.0, 1.0));
  })();

  material.transparent = true;
  material.depthTest = false;
  material.depthWrite = false;
  material.blending = THREE.AdditiveBlending;
  material.toneMapped = false;

  material.userData.uniforms = {
    uTime, uStarSize, uStarOpacity, uStarsVisible, uBasePixels, uPixelRatio, uSkySunDir, uMoonDir, uMoonAngularSize, uSpaceFactor,
  };
  return material;
}
