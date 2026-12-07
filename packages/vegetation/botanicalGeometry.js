// First-principles procedural 3D botanical geometry builders for global-space-vegetation.
//
// Zero alpha-test sprite cards, zero transparent overdraw, zero mipmap shimmer:
// every species is real 3D geometry with:
//   - Organic curved blades, arched fern fronds, 3D cupped blossoms, sculpted
//     foliage canopies with spherical-baked soft normals, and tapered 3D trunks.
//   - Unified vertex attributes:
//       position   (vec3)
//       normal     (vec3) — botanically smoothed / upward-biased or canopy-spherical
//       color      (vec3) — linear vertex color (root-to-tip gradient + botanical accents)
//       aBotanical (vec4) — x: heightFrac [0..1] (root AO & quadratic wind bend)
//                           y: flutterMask [0..1] (high-freq tip/leaf flutter)
//                           z: sssWeight   [0..1] (backlit translucency strength)
//                           w: tintMask    [0..1] (1 = apply instance/meadow hue tint,
//                                                  0 = preserve pure petal/bark/berry color)

import * as THREE from 'three/webgpu';

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class MeshBuilder {
  constructor() {
    this.positions = [];
    this.normals = [];
    this.colors = [];
    this.botanical = [];
    this.indices = [];
  }

  addVertex(px, py, pz, nx, ny, nz, cr, cg, cb, bx, by, bz, bw) {
    const idx = this.positions.length / 3;
    this.positions.push(px, py, pz);
    const nLen = Math.hypot(nx, ny, nz) || 1;
    this.normals.push(nx / nLen, ny / nLen, nz / nLen);
    this.colors.push(cr, cg, cb);
    this.botanical.push(bx, by, bz, bw);
    return idx;
  }

  addTri(a, b, c) {
    this.indices.push(a, b, c);
  }

  addQuad(a, b, c, d) {
    this.indices.push(a, b, c, b, d, c);
  }

  build() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geo.setAttribute('aBotanical', new THREE.Float32BufferAttribute(this.botanical, 4));
    geo.setIndex(this.indices);
    geo.computeBoundingSphere();
    return geo;
  }
}

function hexToLinearRGB(hex) {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
}

function lerpRGB(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

/**
 * Append a curved, tapered 3D blade/frond strip with a subtle folded midrib crease.
 * Only 2–3 segments (5–7 triangles per blade) -> crisp 3D silhouette, ultra-fast!
 */
function appendArchingBlade(mb, {
  ox = 0,
  oy = 0,
  oz = 0,
  yaw = 0,
  tilt = 0.25,
  bend = 0.42,
  height = 0.55,
  baseWidth = 0.055,
  segments = 3,
  rootColor,
  tipColor,
  sss = 0.85,
  tintMask = 1.0,
  rootSink = -0.04,
}) {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  // Local forward (direction blade arches toward) & local right
  const fx = cosY;
  const fz = sinY;
  const rx = -sinY;
  const rz = cosY;

  let prevL = -1;
  let prevR = -1;

  for (let s = 0; s <= segments; s += 1) {
    const t = s / segments;
    const isTip = s === segments;
    // Smooth botanical arch: leans gently from base and curves gracefully toward tip
    const forward = (tilt * t + bend * t * t) * height;
    const y = oy + rootSink * (1 - t) + height * (t - 0.16 * bend * t * t * t);
    // Natural tapering profile: fuller leaf body with soft anti-aliased tip (avoids 0-width needle shimmer)
    const widthProfile = isTip ? 0 : Math.pow(1 - t * 0.88, 0.62) * (0.90 + 0.30 * Math.sin(t * Math.PI * 0.65));
    const halfW = baseWidth * 0.5 * widthProfile;

    // Tangent along blade to compute natural upward-biased botanical normal
    const dForward = (tilt + 2 * bend * t) * height;
    const dY = height * (1 - 0.48 * bend * t * t);
    // Outward normal perpendicular to tangent, biased upward for lush soft shading
    let nx = -fx * dY;
    let ny = dForward;
    let nz = -fz * dY;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx = nx / len * 0.55;
    ny = ny / len * 0.55 + 0.72;
    nz = nz / len * 0.55;

    const col = lerpRGB(rootColor, tipColor, Math.pow(t, 0.82));
    const flutter = t * t;
    const sssV = sss * (0.35 + 0.65 * t);

    const cx = ox + fx * forward;
    const cz = oz + fz * forward;

    if (isTip) {
      const tipIdx = mb.addVertex(cx, y, cz, nx, ny, nz, col[0], col[1], col[2], t, flutter, sssV, tintMask);
      if (prevL >= 0) mb.addTri(prevL, prevR, tipIdx);
    } else {
      // Subtle angled side normals give a realistic V-ribbed 3D grass blade highlight!
      const lx = cx - rx * halfW;
      const lz = cz - rz * halfW;
      const rxPos = cx + rx * halfW;
      const rzPos = cz + rz * halfW;

      const idxL = mb.addVertex(lx, y, lz, nx - rx * 0.28, ny, nz - rz * 0.28, col[0], col[1], col[2], t, flutter, sssV, tintMask);
      const idxR = mb.addVertex(rxPos, y, rzPos, nx + rx * 0.28, ny, nz + rz * 0.28, col[0], col[1], col[2], t, flutter, sssV, tintMask);
      if (prevL >= 0) mb.addQuad(prevL, prevR, idxL, idxR);
      prevL = idxL;
      prevR = idxR;
    }
  }
}

/**
 * Append a low-poly organic sculpted foliage puff (deformed octahedron/icosahedron)
 * with SPHERICAL CANOPY NORMALS relative to `canopyCenter` — the AAA foliage trick
 * that makes shrubs & tree crowns look soft, sunlit, and voluminous from every angle!
 */
function appendCanopyPuff(mb, {
  cx, cy, cz,
  rx, ry, rz,
  canopyCenter,
  baseHeight,
  totalHeight,
  leafColor,
  shadowColor,
  sss = 0.62,
  tintMask = 1.0,
  seed = 1,
}) {
  const rng = mulberry32(seed);
  // 12-vertex icosahedron (20 faces) — ultra-crisp, zero harsh cube corners, super lightweight!
  const phi = (1 + Math.sqrt(5)) * 0.5;
  const rawVerts = [
    [-1, phi, 0], [1, phi, 0], [-1, -phi, 0], [1, -phi, 0],
    [0, -1, phi], [0, 1, phi], [0, -1, -phi], [0, 1, -phi],
    [phi, 0, -1], [phi, 0, 1], [-phi, 0, -1], [-phi, 0, 1],
  ];
  const faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  const baseIdx = mb.positions.length / 3;
  for (let i = 0; i < rawVerts.length; i += 1) {
    const v = rawVerts[i];
    const inv = 1 / Math.hypot(v[0], v[1], v[2]);
    // Organic botanical lumpiness so puffs read as leafy clusters, not geometric spheres
    const jitter = 0.84 + rng() * 0.32;
    const vx = v[0] * inv * jitter;
    const vy = v[1] * inv * jitter;
    const vz = v[2] * inv * jitter;

    const px = cx + vx * rx;
    const py = cy + vy * ry;
    const pz = cz + vz * rz;

    // Baked spherical canopy normal radiating smoothly from whole crown center!
    const snx = px - canopyCenter[0];
    const sny = (py - canopyCenter[1]) * 1.15 + 0.22;
    const snz = pz - canopyCenter[2];

    const hFrac = Math.max(0, Math.min(1, (py - baseHeight) / Math.max(0.1, totalHeight)));
    // Radial AO: inner/bottom vertices darken richly, outer sunlit crown tips brighten
    const radOut = Math.min(1, Math.hypot(snx, py - canopyCenter[1], snz) / Math.max(0.2, rx * 1.9));
    const shade = Math.max(0, Math.min(1, 0.25 + 0.50 * hFrac + 0.25 * radOut));
    const col = lerpRGB(shadowColor, leafColor, shade);

    mb.addVertex(px, py, pz, snx, sny, snz, col[0], col[1], col[2], Math.max(0.15, hFrac), 0.75 + 0.25 * radOut, sss * (0.4 + 0.6 * shade), tintMask);
  }

  for (const [a, b, c] of faces) {
    mb.addTri(baseIdx + a, baseIdx + b, baseIdx + c);
  }
}

/**
 * Append a tapered, slightly curved 3D woody branch/trunk cylinder.
 */
function appendTaperedTrunk(mb, {
  x0 = 0, y0 = -0.1, z0 = 0,
  x1 = 0, y1 = 2.0, z1 = 0,
  r0 = 0.16, r1 = 0.05,
  radialSegs = 6,
  heightSegs = 3,
  barkDark,
  barkLight,
  totalHeight = 3.0,
}) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;
  const len = Math.hypot(dx, dy, dz) || 1;
  const ax = dx / len;
  const ay = dy / len;
  const az = dz / len;

  // Orthonormal frame around trunk axis
  let ux = Math.abs(ay) > 0.9 ? 1 : 0;
  let uy = 0;
  let uz = Math.abs(ay) > 0.9 ? 0 : 1;
  const rx = uy * az - uz * ay;
  const ry = uz * ax - ux * az;
  const rz = ux * ay - uy * ax;
  const rLen = Math.hypot(rx, ry, rz) || 1;
  const tx = rx / rLen;
  const ty = ry / rLen;
  const tz = rz / rLen;
  const bx = ay * tz - az * ty;
  const by = az * tx - ax * tz;
  const bz = ax * ty - ay * tx;

  const rings = [];
  for (let h = 0; h <= heightSegs; h += 1) {
    const t = h / heightSegs;
    const rad = r0 + (r1 - r0) * Math.pow(t, 0.85);
    const swayBow = Math.sin(t * Math.PI) * r0 * 0.45;
    const cx = x0 + dx * t + tx * swayBow;
    const cy = y0 + dy * t;
    const cz = z0 + dz * t + bz * swayBow;
    const hFrac = Math.max(0, Math.min(1, cy / Math.max(0.5, totalHeight)));
    const col = lerpRGB(barkDark, barkLight, 0.25 + 0.65 * t);

    const ring = [];
    for (let s = 0; s < radialSegs; s += 1) {
      const ang = (s / radialSegs) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nx = tx * ca + bx * sa;
      const ny = ty * ca + by * sa;
      const nz = tz * ca + bz * sa;
      // Bark has tintMask = 0 (preserve natural brown wood!) and sss = 0 (opaque wood!)
      ring.push(mb.addVertex(
        cx + nx * rad, cy + ny * rad, cz + nz * rad,
        nx, ny, nz,
        col[0], col[1], col[2],
        hFrac * 0.35, 0.0, 0.0, 0.0,
      ));
    }
    rings.push(ring);
  }

  for (let h = 0; h < heightSegs; h += 1) {
    const rA = rings[h];
    const rB = rings[h + 1];
    for (let s = 0; s < radialSegs; s += 1) {
      const next = (s + 1) % radialSegs;
      mb.addQuad(rA[s], rA[next], rB[s], rB[next]);
    }
  }
}

// ===========================================================================
// Public Botanical Species Geometry Builders
// ===========================================================================

/** 1. Lush 3D Meadow / Coastal / Dry Grass Clump (5 curved tapered 3D blades = 25 tris!) */
export function buildGrassClumpGeometry({
  blades = 5,
  height = 0.52,
  spread = 0.24,
  bladeWidth = 0.058,
  bend = 0.48,
  rootColor = 0x263d1b,
  tipColor = 0x6ea03c,
  seed = 101,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const rootRGB = hexToLinearRGB(rootColor);
  const tipRGB = hexToLinearRGB(tipColor);

  for (let i = 0; i < blades; i += 1) {
    const baseAngle = (i / blades) * Math.PI * 2 + (rng() - 0.5) * 0.7;
    const dist = spread * (0.18 + rng() * 0.82);
    const h = height * (0.68 + rng() * 0.52);
    const w = bladeWidth * (0.82 + rng() * 0.36);
    const b = bend * (0.65 + rng() * 0.75);
    const tilt = 0.12 + rng() * 0.34;
    // Slight individual blade tip variation so clumps feel organic, never uniform plastic
    const shadeJit = 0.88 + rng() * 0.24;
    const tCol = [tipRGB[0] * shadeJit, tipRGB[1] * shadeJit, tipRGB[2] * shadeJit];

    appendArchingBlade(mb, {
      ox: Math.cos(baseAngle) * dist,
      oy: 0,
      oz: Math.sin(baseAngle) * dist,
      yaw: baseAngle + (rng() - 0.5) * 0.55,
      tilt,
      bend: b,
      height: h,
      baseWidth: w,
      segments: 3,
      rootColor: rootRGB,
      tipColor: tCol,
      sss: 0.92,
      tintMask: 1.0,
      rootSink: -0.05,
    });
  }
  return mb.build();
}

/** 2. 3D Meadow Wildflower Bouquet (3 arched leafy stems + 3D 5-petal cupped blossoms + golden centers!) */
export function buildFlowerClusterGeometry({
  stems = 3,
  height = 0.42,
  spread = 0.20,
  petalColor = 0xffe478,
  centerColor = 0xf4a828,
  stemRoot = 0x243b1a,
  stemTip = 0x4f7d32,
  seed = 202,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const stemRootRGB = hexToLinearRGB(stemRoot);
  const stemTipRGB = hexToLinearRGB(stemTip);
  const petalRGB = hexToLinearRGB(petalColor);
  const petalBaseRGB = lerpRGB(petalRGB, hexToLinearRGB(centerColor), 0.35);
  const centerRGB = hexToLinearRGB(centerColor);

  // Add 3 basal grass-like leaves around the roots so wildflowers nestle into the turf
  for (let g = 0; g < 3; g += 1) {
    const ang = (g / 3) * Math.PI * 2 + rng() * 0.8;
    appendArchingBlade(mb, {
      ox: Math.cos(ang) * spread * 0.3,
      oy: 0,
      oz: Math.sin(ang) * spread * 0.3,
      yaw: ang,
      tilt: 0.35,
      bend: 0.55,
      height: height * (0.55 + rng() * 0.25),
      baseWidth: 0.042,
      segments: 2,
      rootColor: stemRootRGB,
      tipColor: stemTipRGB,
      sss: 0.85,
      tintMask: 1.0,
    });
  }

  for (let i = 0; i < stems; i += 1) {
    const ang = (i / stems) * Math.PI * 2 + (rng() - 0.5) * 0.8;
    const dist = spread * (0.25 + rng() * 0.75);
    const ox = Math.cos(ang) * dist;
    const oz = Math.sin(ang) * dist;
    const h = height * (0.72 + rng() * 0.45);
    const bend = 0.26 + rng() * 0.24;
    const tilt = 0.14 + rng() * 0.20;

    // Slender arched stem
    appendArchingBlade(mb, {
      ox, oy: 0, oz,
      yaw: ang,
      tilt,
      bend,
      height: h,
      baseWidth: 0.024,
      segments: 2,
      rootColor: stemRootRGB,
      tipColor: stemTipRGB,
      sss: 0.65,
      tintMask: 1.0,
    });

    // Blossom sits right at the arched stem tip (delicate true-to-life scale vs 1.8m avatar!)
    const tipDist = (tilt + bend) * h;
    const bx = ox + Math.cos(ang) * tipDist;
    const by = h * (1 - 0.16 * bend);
    const bz = oz + Math.sin(ang) * tipDist;
    const headR = 0.048 + rng() * 0.016;

    // Center golden stamen dome (tintMask = 0 so flowers keep vibrant pure hues up close!)
    const cIdx = mb.addVertex(bx, by + headR * 0.18, bz, 0, 1, 0, centerRGB[0], centerRGB[1], centerRGB[2], 0.98, 0.25, 0.45, 0.0);

    // Continuous solid 6-lobed cupped 3D blossom bowl (zero spiky hairline V-gaps
    // between petals -> lush painterly wildflowers up close, zero 1-pixel tip sparkles!)
    const lobes = 6;
    const rotOff = rng() * Math.PI * 2;
    const rimVerts = [];
    for (let p = 0; p < lobes * 2; p += 1) {
      const a = rotOff + (p / (lobes * 2)) * Math.PI * 2;
      const isLobe = p % 2 === 0;
      const r = headR * (isLobe ? 1.15 : 0.78);
      const lift = headR * (isLobe ? 0.26 : 0.14);
      const col = isLobe ? petalRGB : petalBaseRGB;
      rimVerts.push(mb.addVertex(
        bx + Math.cos(a) * r, by + lift, bz + Math.sin(a) * r,
        Math.cos(a) * 0.22, 0.96, Math.sin(a) * 0.22,
        col[0], col[1], col[2],
        isLobe ? 1.0 : 0.95, 0.28, 0.55, 0.0,
      ));
    }
    for (let p = 0; p < rimVerts.length; p += 1) {
      mb.addTri(cIdx, rimVerts[p], rimVerts[(p + 1) % rimVerts.length]);
    }
  }
  return mb.build();
}

/** 3. Graceful 3D Arching Fern Rosette (7 spiraling curved pinnae fronds!) */
export function buildFernRosetteGeometry({
  fronds = 7,
  height = 0.62,
  frondWidth = 0.22,
  rootColor = 0x1e381a,
  tipColor = 0x4b873b,
  seed = 303,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const rootRGB = hexToLinearRGB(rootColor);
  const tipRGB = hexToLinearRGB(tipColor);

  for (let i = 0; i < fronds; i += 1) {
    // Golden-angle botanical phyllotaxis spiral for lifelike fern rosette!
    const yaw = i * 2.39996 + (rng() - 0.5) * 0.25;
    const isInner = i < 2;
    const fH = height * (isInner ? (0.65 + rng() * 0.2) : (0.85 + rng() * 0.32));
    const fW = frondWidth * (isInner ? 0.72 : (0.88 + rng() * 0.28));
    const tilt = isInner ? 0.42 : (0.68 + rng() * 0.25);
    const bend = isInner ? 0.55 : (0.95 + rng() * 0.35);

    appendArchingBlade(mb, {
      ox: Math.cos(yaw) * 0.04,
      oy: 0,
      oz: Math.sin(yaw) * 0.04,
      yaw,
      tilt,
      bend,
      height: fH,
      baseWidth: fW,
      segments: 3,
      rootColor: rootRGB,
      tipColor: tipRGB,
      sss: 0.90,
      tintMask: 1.0,
      rootSink: -0.04,
    });
  }
  return mb.build();
}

/** 4. Leafy Botanical 3D Bush / Coastal Shrub / Berry Bush (woody stems + dense multi-angled 3D leaf sprays!) */
export function buildShrubGeometry({
  puffs = 9,
  radius = 0.58,
  height = 0.72,
  leafColor = 0x5c9142,
  shadowColor = 0x26441e,
  barkColor = 0x4e3927,
  hasBerries = false,
  berryColor = 0xe23c30,
  seed = 404,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const leafRGB = hexToLinearRGB(leafColor);
  const shadRGB = hexToLinearRGB(shadowColor);
  const tipRGB = lerpRGB(leafRGB, [0.82, 0.92, 0.42], 0.24);
  const barkDark = hexToLinearRGB(barkColor);
  const barkLight = lerpRGB(barkDark, [0.44, 0.35, 0.26], 0.35);
  const berryRGB = hexToLinearRGB(berryColor);

  // 4 forked woody stems anchoring the shrub organically into the soil
  const stemCount = 4;
  for (let s = 0; s < stemCount; s += 1) {
    const a = (s / stemCount) * Math.PI * 2 + (rng() - 0.5) * 0.55;
    const reach = radius * (0.30 + rng() * 0.24);
    const sH = height * (0.48 + rng() * 0.24);
    appendTaperedTrunk(mb, {
      x0: Math.cos(a) * 0.03, y0: -0.08, z0: Math.sin(a) * 0.03,
      x1: Math.cos(a) * reach, y1: sH, z1: Math.sin(a) * reach,
      r0: 0.036, r1: 0.012,
      radialSegs: 5,
      heightSegs: 2,
      barkDark,
      barkLight,
      totalHeight: height,
    });
  }

  // Soft leafy inner core (spherical canopy normals) prevents hollow see-through
  // moire / sub-pixel flicker at midrange distances while anchoring the shrub volume.
  const canopyCenter = [0, height * 0.48, 0];
  const coreNodes = [
    [0, height * 0.44, 0, 0.54, 0.36],
    [0.34, height * 0.34, 0.16, 0.42, 0.30],
    [-0.32, height * 0.36, 0.22, 0.40, 0.28],
    [0.06, height * 0.34, -0.34, 0.42, 0.30],
    [0.0, height * 0.60, 0.02, 0.38, 0.26],
  ];
  coreNodes.forEach(([nx, cy, nz, rMul, hMul], idx) => {
    appendCanopyPuff(mb, {
      cx: nx * radius,
      cy,
      cz: nz * radius,
      rx: radius * rMul,
      ry: height * hMul,
      rz: radius * rMul,
      canopyCenter,
      baseHeight: height * 0.05,
      totalHeight: height * 0.92,
      leafColor: leafRGB,
      shadowColor: shadRGB,
      sss: 0.62,
      tintMask: 1.0,
      seed: seed + 17 + idx * 19,
    });
  });

  // Broad, well-spaced outer 3D leaf sprays break up the silhouette organically
  // without 45 overlapping thin slivers causing sub-pixel shimmering at distance!
  const sprigCount = Math.max(16, Math.round(puffs * 2.1));
  for (let i = 0; i < sprigCount; i += 1) {
    // Golden-angle phyllotaxis distributes leaves evenly without geometric symmetry
    const yaw = i * 2.39996 + (rng() - 0.5) * 0.30;
    const tier = i / sprigCount; // 0 = lower outer skirt -> 1 = sunlit upper crown
    const radFrac = (0.95 - tier * 0.52) * (0.48 + rng() * 0.34);
    const ox = Math.cos(yaw) * radius * radFrac;
    const oz = Math.sin(yaw) * radius * radFrac;
    const oy = height * (0.14 + tier * 0.52 + (rng() - 0.5) * 0.06);

    const sprigH = height * (0.30 + (1.0 - tier * 0.30) * 0.22) * (0.86 + rng() * 0.28);
    const sprigW = 0.18 + rng() * 0.065;
    const tilt = 0.45 + (1.0 - tier) * 0.65 + (rng() - 0.5) * 0.20;
    const bend = 0.42 + (1.0 - tier) * 0.55 + rng() * 0.20;

    const shade = Math.max(0, Math.min(1, 0.32 + tier * 0.50 + rng() * 0.18));
    const rCol = lerpRGB(shadRGB, leafRGB, shade * 0.72);
    const tCol = lerpRGB(leafRGB, tipRGB, shade);

    appendArchingBlade(mb, {
      ox, oy, oz,
      yaw,
      tilt,
      bend,
      height: sprigH,
      baseWidth: sprigW,
      segments: 2,
      rootColor: rCol,
      tipColor: tCol,
      sss: 0.72,
      tintMask: 1.0,
      rootSink: 0,
    });

    // Optional bright crimson 3D berry gems nestled among outer leafy sprigs
    if (hasBerries && i % 3 === 1 && tier > 0.25) {
      const distOut = (tilt + bend * 0.6) * sprigH * 0.65;
      const bx = ox + Math.cos(yaw) * distOut;
      const by = oy + sprigH * 0.62;
      const bz = oz + Math.sin(yaw) * distOut;
      appendCanopyPuff(mb, {
        cx: bx, cy: by, cz: bz,
        rx: 0.042, ry: 0.042, rz: 0.042,
        canopyCenter,
        baseHeight: 0,
        totalHeight: height,
        leafColor: berryRGB,
        shadowColor: lerpRGB(berryRGB, [0.16, 0.02, 0.02], 0.55),
        sss: 0.35,
        tintMask: 0.0,
        seed: seed + 101 + i * 7,
      });
    }
  }
  return mb.build();
}

/** 5. Sculpted 3D Broadleaf / Autumn Tree (tapered trunk + forked limbs + billowing multi-lobe crown!) */
export function buildBroadleafTreeGeometry({
  height = 4.2,
  canopyRadius = 1.65,
  leafColor = 0x4b8039,
  shadowColor = 0x1e3819,
  trunkColor = 0x5c422c,
  tintMask = 1.0,
  seed = 505,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const leafRGB = hexToLinearRGB(leafColor);
  const shadRGB = hexToLinearRGB(shadowColor);
  const barkDark = hexToLinearRGB(trunkColor);
  const barkLight = lerpRGB(barkDark, [0.46, 0.36, 0.26], 0.32);

  const trunkTop = height * 0.52;
  appendTaperedTrunk(mb, {
    x0: 0, y0: -0.15, z0: 0,
    x1: (rng() - 0.5) * 0.18, y1: trunkTop, z1: (rng() - 0.5) * 0.18,
    r0: 0.22, r1: 0.10,
    radialSegs: 6,
    heightSegs: 3,
    barkDark,
    barkLight,
    totalHeight: height,
  });

  // 3 forked primary limbs reaching into the crown
  for (let b = 0; b < 3; b += 1) {
    const a = (b / 3) * Math.PI * 2 + rng() * 0.5;
    appendTaperedTrunk(mb, {
      x0: 0, y0: trunkTop * 0.78, z0: 0,
      x1: Math.cos(a) * canopyRadius * 0.52,
      y1: trunkTop + height * 0.18,
      z1: Math.sin(a) * canopyRadius * 0.52,
      r0: 0.09, r1: 0.035,
      radialSegs: 5,
      heightSegs: 2,
      barkDark,
      barkLight,
      totalHeight: height,
    });
  }

  const canopyCenter = [0, height * 0.66, 0];
  const crownNodes = [
    [0, height * 0.80, 0, 0.72, 0.56],
    [0.58, height * 0.62, 0.18, 0.62, 0.48],
    [-0.52, height * 0.64, 0.26, 0.60, 0.46],
    [0.08, height * 0.60, -0.58, 0.64, 0.48],
    [-0.36, height * 0.74, -0.34, 0.52, 0.42],
    [0.38, height * 0.74, 0.42, 0.50, 0.42],
    [0.0, height * 0.90, -0.10, 0.48, 0.38],
  ];

  crownNodes.forEach(([ox, cy, oz, rMul, hMul], idx) => {
    appendCanopyPuff(mb, {
      cx: ox * canopyRadius,
      cy,
      cz: oz * canopyRadius,
      rx: canopyRadius * rMul,
      ry: canopyRadius * hMul,
      rz: canopyRadius * rMul,
      canopyCenter,
      baseHeight: height * 0.36,
      totalHeight: height * 0.64,
      leafColor: leafRGB,
      shadowColor: shadRGB,
      sss: 0.58,
      tintMask,
      seed: seed + 51 + idx * 23,
    });
  });

  return mb.build();
}

/** 6. Layered 3D Conifer / Pine Tree (tapered trunk + 4 tiered sculpted evergreen bough skirts!) */
export function buildPineTreeGeometry({
  height = 5.4,
  radius = 1.55,
  leafColor = 0x2d5936,
  shadowColor = 0x132819,
  trunkColor = 0x543c28,
  seed = 606,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const leafRGB = hexToLinearRGB(leafColor);
  const shadRGB = hexToLinearRGB(shadowColor);
  const barkDark = hexToLinearRGB(trunkColor);
  const barkLight = lerpRGB(barkDark, [0.42, 0.32, 0.22], 0.3);

  appendTaperedTrunk(mb, {
    x0: 0, y0: -0.18, z0: 0,
    x1: 0, y1: height * 0.86, z1: 0,
    r0: 0.19, r1: 0.04,
    radialSegs: 6,
    heightSegs: 3,
    barkDark,
    barkLight,
    totalHeight: height,
  });

  const tiers = 4;
  for (let t = 0; t < tiers; t += 1) {
    const f = t / (tiers - 1);
    const tierY = height * (0.28 + f * 0.56);
    const tierR = radius * (1.0 - f * 0.68);
    const tierH = height * (0.28 - f * 0.05);
    const spokes = 7;
    const rot = t * 0.65;

    const apexY = tierY + tierH;
    const colTop = lerpRGB(shadRGB, leafRGB, 0.55 + 0.45 * f);
    const colBot = lerpRGB(shadRGB, leafRGB, 0.15 + 0.35 * f);
    const apexIdx = mb.addVertex(0, apexY, 0, 0, 1, 0, colTop[0], colTop[1], colTop[2], 0.35 + f * 0.65, 0.45 + f * 0.55, 0.45, 1.0);

    const ring = [];
    for (let s = 0; s < spokes; s += 1) {
      const a = rot + (s / spokes) * Math.PI * 2;
      const rVar = tierR * (s % 2 === 0 ? 1.05 : 0.80) * (0.94 + rng() * 0.12);
      const droop = s % 2 === 0 ? -0.14 : 0.04;
      const px = Math.cos(a) * rVar;
      const pz = Math.sin(a) * rVar;
      ring.push(mb.addVertex(
        px, tierY + droop, pz,
        Math.cos(a) * 0.72, 0.55, Math.sin(a) * 0.72,
        colBot[0], colBot[1], colBot[2],
        0.25 + f * 0.65, 0.65, 0.55, 1.0,
      ));
    }
    for (let s = 0; s < spokes; s += 1) {
      const next = (s + 1) % spokes;
      mb.addTri(apexIdx, ring[next], ring[s]);
    }
  }
  return mb.build();
}

/** 7. 3D Bamboo Grove Cluster (3 arching culm stalks + arching 3D leaf sprays!) */
export function buildBambooGeometry({
  height = 5.2,
  stalkColor = 0x6f9642,
  leafColor = 0x568438,
  seed = 707,
} = {}) {
  const rng = mulberry32(seed);
  const mb = new MeshBuilder();
  const stalkDark = lerpRGB(hexToLinearRGB(stalkColor), [0.18, 0.28, 0.10], 0.45);
  const stalkLight = hexToLinearRGB(stalkColor);
  const leafRoot = lerpRGB(hexToLinearRGB(leafColor), [0.16, 0.28, 0.10], 0.45);
  const leafTip = lerpRGB(hexToLinearRGB(leafColor), [0.75, 0.88, 0.42], 0.22);

  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * Math.PI * 2 + rng() * 0.5;
    const h = height * (0.78 + rng() * 0.34);
    const ox = Math.cos(a) * 0.14;
    const oz = Math.sin(a) * 0.14;
    const tipX = ox + Math.cos(a) * 0.42;
    const tipZ = oz + Math.sin(a) * 0.42;

    appendTaperedTrunk(mb, {
      x0: ox, y0: -0.12, z0: oz,
      x1: tipX, y1: h, z1: tipZ,
      r0: 0.055, r1: 0.022,
      radialSegs: 5,
      heightSegs: 4,
      barkDark: stalkDark,
      barkLight: stalkLight,
      totalHeight: height,
    });

    // Arching 3D bamboo leaf sprays near top third
    for (let l = 0; l < 5; l += 1) {
      const la = l * 1.25 + rng() * 0.5;
      const ly = h * (0.64 + (l / 5) * 0.32);
      const frac = ly / h;
      appendArchingBlade(mb, {
        ox: ox + (tipX - ox) * frac,
        oy: ly,
        oz: oz + (tipZ - oz) * frac,
        yaw: la,
        tilt: 0.72,
        bend: 0.88,
        height: 0.78 + rng() * 0.35,
        baseWidth: 0.12,
        segments: 2,
        rootColor: leafRoot,
        tipColor: leafTip,
        sss: 0.85,
        tintMask: 1.0,
        rootSink: 0,
      });
    }
  }
  return mb.build();
}

const _geometryCache = new Map();

/**
 * Return cached 3D botanical BufferGeometry for any vegetation kind.
 * Completely eliminates flat crossed sprite cards and alpha-test overdraw!
 */
export function getBotanicalGeometry(kindName) {
  if (_geometryCache.has(kindName)) return _geometryCache.get(kindName);

  let geo;
  switch (kindName) {
    case 'grass':
      geo = buildGrassClumpGeometry({
        blades: 5, height: 0.28, spread: 0.22, bladeWidth: 0.056, bend: 0.48,
        rootColor: 0x3b5e25, tipColor: 0x7eb340, seed: 101,
      });
      break;
    case 'meadowGrass':
      geo = buildGrassClumpGeometry({
        blades: 5, height: 0.35, spread: 0.24, bladeWidth: 0.058, bend: 0.54,
        rootColor: 0x406327, tipColor: 0x88bc46, seed: 107,
      });
      break;
    case 'dryGrass':
      geo = buildGrassClumpGeometry({
        blades: 4, height: 0.40, spread: 0.22, bladeWidth: 0.052, bend: 0.60,
        rootColor: 0x766738, tipColor: 0xcab46c, seed: 113,
      });
      break;
    case 'fern':
      geo = buildFernRosetteGeometry({
        fronds: 7, height: 0.38, frondWidth: 0.135,
        rootColor: 0x2d5424, tipColor: 0x649e44, seed: 303,
      });
      break;
    case 'flower':
      geo = buildFlowerClusterGeometry({
        stems: 3, height: 0.28, spread: 0.16,
        petalColor: 0xdcb848, centerColor: 0xc26e18, stemRoot: 0x385a24, stemTip: 0x72a63e, seed: 202,
      });
      break;
    case 'whiteFlower':
      geo = buildFlowerClusterGeometry({
        stems: 3, height: 0.26, spread: 0.16,
        petalColor: 0xbec4b6, centerColor: 0xd09a28, stemRoot: 0x385a24, stemTip: 0x72a63e, seed: 211,
      });
      break;
    case 'purpleFlower':
      geo = buildFlowerClusterGeometry({
        stems: 3, height: 0.29, spread: 0.15,
        petalColor: 0x9078ce, centerColor: 0xd0ae42, stemRoot: 0x365624, stemTip: 0x6fa03e, seed: 223,
      });
      break;
    case 'bush':
      geo = buildShrubGeometry({
        puffs: 9, radius: 0.58, height: 0.72,
        leafColor: 0x56893e, shadowColor: 0x294620, hasBerries: false, seed: 404,
      });
      break;
    case 'shrub':
      geo = buildShrubGeometry({
        puffs: 8, radius: 0.62, height: 0.68,
        leafColor: 0x4f8042, shadowColor: 0x254020, hasBerries: false, seed: 419,
      });
      break;
    case 'berryBush':
      geo = buildShrubGeometry({
        puffs: 9, radius: 0.56, height: 0.68,
        leafColor: 0x4f813e, shadowColor: 0x25401f, hasBerries: true, berryColor: 0xd4382c, seed: 431,
      });
      break;
    case 'tree':
    case 'broadleaf':
      geo = buildBroadleafTreeGeometry({
        height: 4.3, canopyRadius: 1.68,
        leafColor: 0x487c38, shadowColor: 0x1c3518, trunkColor: 0x5c412a, tintMask: 1.0, seed: 505,
      });
      break;
    case 'autumnTree':
      geo = buildBroadleafTreeGeometry({
        height: 4.2, canopyRadius: 1.62,
        leafColor: 0xd46e2a, shadowColor: 0x5e2812, trunkColor: 0x543c28, tintMask: 0.35, seed: 521,
      });
      break;
    case 'pine':
      geo = buildPineTreeGeometry({
        height: 5.5, radius: 1.55,
        leafColor: 0x2b5634, shadowColor: 0x112618, trunkColor: 0x4f3825, seed: 606,
      });
      break;
    case 'bamboo':
      geo = buildBambooGeometry({
        height: 5.2, stalkColor: 0x6f9642, leafColor: 0x528238, seed: 707,
      });
      break;
    default:
      geo = buildGrassClumpGeometry({ seed: 999 });
      break;
  }

  _geometryCache.set(kindName, geo);
  return geo;
}

/**
 * Natural base heights (meters) for each built-in 3D species geometry,
 * used when scaling points that specify an explicit target `height`.
 */
export const BOTANICAL_BASE_HEIGHTS = Object.freeze({
  grass: 0.28,
  meadowGrass: 0.36,
  dryGrass: 0.42,
  fern: 0.38,
  flower: 0.30,
  whiteFlower: 0.28,
  purpleFlower: 0.31,
  bush: 0.72,
  shrub: 0.68,
  berryBush: 0.68,
  tree: 4.3,
  broadleaf: 4.3,
  autumnTree: 4.2,
  pine: 5.5,
  bamboo: 5.2,
});
