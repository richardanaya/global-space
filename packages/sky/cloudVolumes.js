// One-time CPU-baked procedural volumetric cloud textures for global-space-sky.
//
// Zero per-frame CPU cost; fast ~220ms one-time bake using precomputed wrap,
// gradient, and Worley feature lookup tables:
//   1. createCloudShapeTexture(64)   -> 64^3 RGBA Data3DTexture:
//        R = Nubis Perlin-Worley billowy cumulus base shape
//        G = Low-freq inverted Worley FBM (4 cells)
//        B = Mid-freq inverted Worley FBM (8 cells)
//        A = High-freq inverted Worley FBM (16 cells)
//   2. createCloudDetailTexture(32)  -> 32^3 RGBA Data3DTexture:
//        R = Crisp Worley detail (4 cells)
//        G = Fine Worley detail (8 cells)
//        B = Micro Worley detail (12 cells)
//        A = Curl-like turbulent billowing wisp modulation
//   3. createCloudWeatherTexture(256) -> 256x256 RGBA DataTexture:
//        R = Macro cumulus bank coverage (distinct cloud islands & blue lanes)
//        G = Cloud type / height variation (stratus -> cumulus -> cumulonimbus)
//        B = High-altitude wind-combed cirrus ice wisps
//        A = Macro moisture / optical thickness variation

import * as THREE from 'three/webgpu';

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function remap(val, oldMin, oldMax, newMin, newMax) {
  return newMin + ((val - oldMin) / Math.max(1e-6, oldMax - oldMin)) * (newMax - newMin);
}

function tmod(n, m) {
  return ((n % m) + m) % m;
}

function hash31(x, y, z) {
  let h = (x | 0) * 374761393 + (y | 0) * 668265263 + (z | 0) * 1274126177;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function hash21(x, y, seed = 0) {
  let h = (x | 0) * 374761393 + (y | 0) * 668265263 + (seed | 0) * 1442695041;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

const GRAD3 = [
  [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
  [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
  [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1],
  [1, 1, 1], [-1, 1, 1], [1, -1, 1], [-1, -1, 1],
  [1, 1, -1], [-1, 1, -1], [1, -1, -1], [-1, -1, -1],
];

const _wrapTables = new Map();
const _gradTables = new Map();
const _featTables = new Map();

function getWrapTable(cells) {
  let tbl = _wrapTables.get(cells);
  if (tbl) return tbl;
  tbl = new Int32Array(cells + 4);
  for (let v = -2; v <= cells + 1; v += 1) tbl[v + 2] = tmod(v, cells);
  _wrapTables.set(cells, tbl);
  return tbl;
}

function getGradTable(cells, seed = 0) {
  const key = cells * 997 + seed;
  let tbl = _gradTables.get(key);
  if (tbl) return tbl;
  tbl = new Uint8Array(cells * cells * cells);
  let i = 0;
  for (let z = 0; z < cells; z += 1) {
    for (let y = 0; y < cells; y += 1) {
      for (let x = 0; x < cells; x += 1) {
        tbl[i++] = Math.floor(hash31(x + seed * 17, y + seed * 31, z + seed * 53) * GRAD3.length) % GRAD3.length;
      }
    }
  }
  _gradTables.set(key, tbl);
  return tbl;
}

function getFeatTable(cells, seed = 0) {
  const key = cells * 997 + seed;
  let tbl = _featTables.get(key);
  if (tbl) return tbl;
  tbl = new Float32Array(cells * cells * cells * 3);
  let i = 0;
  for (let z = 0; z < cells; z += 1) {
    for (let y = 0; y < cells; y += 1) {
      for (let x = 0; x < cells; x += 1) {
        tbl[i++] = hash31(x + seed * 19, y + seed * 41, z + seed * 71);
        tbl[i++] = hash31(y + seed * 29, z + seed * 59, x + seed * 83);
        tbl[i++] = hash31(z + seed * 37, x + seed * 67, y + seed * 97);
      }
    }
  }
  _featTables.set(key, tbl);
  return tbl;
}

function quintic(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function perlin3(x, y, z, cells, grad, wrap) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const xf = x - xi;
  const yf = y - yi;
  const zf = z - zi;
  const u = quintic(xf);
  const v = quintic(yf);
  const w = quintic(zf);

  const wx0 = wrap[xi + 2];
  const wy0 = wrap[yi + 2];
  const wz0 = wrap[zi + 2];
  const wx1 = wrap[xi + 3];
  const wy1 = wrap[yi + 3];
  const wz1 = wrap[zi + 3];

  const row0 = wy0 * cells;
  const row1 = wy1 * cells;
  const slab0 = wz0 * cells * cells;
  const slab1 = wz1 * cells * cells;

  const g000 = GRAD3[grad[wx0 + row0 + slab0]];
  const g100 = GRAD3[grad[wx1 + row0 + slab0]];
  const g010 = GRAD3[grad[wx0 + row1 + slab0]];
  const g110 = GRAD3[grad[wx1 + row1 + slab0]];
  const g001 = GRAD3[grad[wx0 + row0 + slab1]];
  const g101 = GRAD3[grad[wx1 + row0 + slab1]];
  const g011 = GRAD3[grad[wx0 + row1 + slab1]];
  const g111 = GRAD3[grad[wx1 + row1 + slab1]];

  const d000 = g000[0] * xf + g000[1] * yf + g000[2] * zf;
  const d100 = g100[0] * (xf - 1) + g100[1] * yf + g100[2] * zf;
  const d010 = g010[0] * xf + g010[1] * (yf - 1) + g010[2] * zf;
  const d110 = g110[0] * (xf - 1) + g110[1] * (yf - 1) + g110[2] * zf;
  const d001 = g001[0] * xf + g001[1] * yf + g001[2] * (zf - 1);
  const d101 = g101[0] * (xf - 1) + g101[1] * yf + g101[2] * (zf - 1);
  const d011 = g011[0] * xf + g011[1] * (yf - 1) + g011[2] * (zf - 1);
  const d111 = g111[0] * (xf - 1) + g111[1] * (yf - 1) + g111[2] * (zf - 1);

  const x00 = d000 + (d100 - d000) * u;
  const x10 = d010 + (d110 - d010) * u;
  const x01 = d001 + (d101 - d001) * u;
  const x11 = d011 + (d111 - d011) * u;
  const y0 = x00 + (x10 - x00) * v;
  const y1 = x01 + (x11 - x01) * v;
  return clamp((y0 + (y1 - y0) * w) * 0.58 + 0.5, 0, 1);
}

// Inverted tileable Worley cellular noise: 1.0 at billow cell centers, 0.0 at seams.
function worley3(x, y, z, cells, feat, wrap) {
  let minD2 = 10.0;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const c2 = cells * cells;

  for (let dz = -1; dz <= 1; dz += 1) {
    const cz = wrap[zi + dz + 2] * c2;
    const zBase = zi + dz - z;
    for (let dy = -1; dy <= 1; dy += 1) {
      const cy = wrap[yi + dy + 2] * cells + cz;
      const yBase = yi + dy - y;
      for (let dx = -1; dx <= 1; dx += 1) {
        const fi = (wrap[xi + dx + 2] + cy) * 3;
        const ddx = (xi + dx - x) + feat[fi];
        const ddy = yBase + feat[fi + 1];
        const ddz = zBase + feat[fi + 2];
        const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
        if (d2 < minD2) minD2 = d2;
      }
    }
  }
  return 1.0 - clamp(Math.sqrt(minD2), 0, 1);
}

function fbmPerlin3(nx, ny, nz, octaves, baseCells, seed = 0) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let cells = baseCells;
  for (let i = 0; i < octaves; i += 1) {
    sum += perlin3(nx * cells, ny * cells, nz * cells, cells, getGradTable(cells, seed + i), getWrapTable(cells)) * amp;
    norm += amp;
    cells *= 2;
    amp *= 0.5;
  }
  return sum / norm;
}

function fbmWorley3(nx, ny, nz, octaves, baseCells, seed = 0) {
  let sum = 0;
  let amp = 0.55;
  let norm = 0;
  let cells = baseCells;
  for (let i = 0; i < octaves; i += 1) {
    sum += worley3(nx * cells, ny * cells, nz * cells, cells, getFeatTable(cells, seed + i), getWrapTable(cells)) * amp;
    norm += amp;
    cells *= 2;
    amp *= 0.45;
  }
  return sum / norm;
}

// 2D tileable gradient/value FBM for the macro weather & cirrus map.
function tileNoise2(x, y, cells, seed = 0) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = quintic(xf);
  const v = quintic(yf);
  const x0 = tmod(xi, cells);
  const x1 = tmod(xi + 1, cells);
  const y0 = tmod(yi, cells);
  const y1 = tmod(yi + 1, cells);
  const a = hash21(x0, y0, seed);
  const b = hash21(x1, y0, seed);
  const c = hash21(x0, y1, seed);
  const d = hash21(x1, y1, seed);
  return (a + (b - a) * u) + ((c + (d - c) * u) - (a + (b - a) * u)) * v;
}

function fbmTile2(nx, ny, octaves, baseCells, seed = 0) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let cells = baseCells;
  for (let i = 0; i < octaves; i += 1) {
    sum += tileNoise2(nx * cells, ny * cells, cells, seed + i * 13) * amp;
    norm += amp;
    cells *= 2;
    amp *= 0.5;
  }
  return sum / norm;
}

let _cachedVolumes = null;

/**
 * Bake and cache the AAA volumetric cloud textures once per session:
 * - shapeTex (64^3 RGBA Data3DTexture): Perlin-Worley + 3 Worley FBM channels
 * - detailTex (32^3 RGBA Data3DTexture): 3 high-freq Worley octaves + curl wisp
 * - weatherTex (256^2 RGBA DataTexture): Coverage, Cloud Type, Cirrus, Moisture
 */
export function getCloudVolumes() {
  if (_cachedVolumes) return _cachedVolumes;

  // --- 1. 64^3 Primary Cumulus Shape Volume (Nubis Perlin-Worley + 3 Worley octaves) ---
  const S = 64;
  const shapeData = new Uint8Array(S * S * S * 4);
  const g4 = getGradTable(4, 1);
  const g8 = getGradTable(8, 2);
  const g16 = getGradTable(16, 3);
  const w4 = getWrapTable(4);
  const w8 = getWrapTable(8);
  const w16 = getWrapTable(16);
  const f4 = getFeatTable(4, 10);
  const f8 = getFeatTable(8, 11);
  const f16 = getFeatTable(16, 12);

  let ptr = 0;
  for (let z = 0; z < S; z += 1) {
    const nz = z / S;
    for (let y = 0; y < S; y += 1) {
      const ny = y / S;
      for (let x = 0; x < S; x += 1) {
        const nx = x / S;

        // 3-octave Perlin FBM (billowy macro core)
        const p0 = perlin3(nx * 4, ny * 4, nz * 4, 4, g4, w4);
        const p1 = perlin3(nx * 8, ny * 8, nz * 8, 8, g8, w8);
        const p2 = perlin3(nx * 16, ny * 16, nz * 16, 16, g16, w16);
        const perlin = (p0 * 0.58 + p1 * 0.28 + p2 * 0.14);

        // 3 distinct Worley frequencies (cauliflower lobes)
        const c0 = worley3(nx * 4, ny * 4, nz * 4, 4, f4, w4);
        const c1 = worley3(nx * 8, ny * 8, nz * 8, 8, f8, w8);
        const c2 = worley3(nx * 16, ny * 16, nz * 16, 16, f16, w16);

        // True Nubis Perlin-Worley dilation: puffy rounded domes with crisp cellular rims
        const worleyFbm = c0 * 0.625 + c1 * 0.25 + c2 * 0.125;
        const perlinWorley = clamp(remap(perlin, -(1.0 - worleyFbm) * 0.42, 1.0, 0.0, 1.0), 0, 1);

        shapeData[ptr++] = Math.round(perlinWorley * 255);
        shapeData[ptr++] = Math.round(clamp(c0, 0, 1) * 255);
        shapeData[ptr++] = Math.round(clamp(c1, 0, 1) * 255);
        shapeData[ptr++] = Math.round(clamp(c2, 0, 1) * 255);
      }
    }
  }

  const shapeTex = new THREE.Data3DTexture(shapeData, S, S, S);
  shapeTex.format = THREE.RGBAFormat;
  shapeTex.type = THREE.UnsignedByteType;
  shapeTex.minFilter = THREE.LinearFilter;
  shapeTex.magFilter = THREE.LinearFilter;
  shapeTex.wrapS = THREE.RepeatWrapping;
  shapeTex.wrapT = THREE.RepeatWrapping;
  shapeTex.wrapR = THREE.RepeatWrapping;
  shapeTex.unpackAlignment = 1;
  shapeTex.needsUpdate = true;

  // --- 2. 32^3 High-Frequency Erosion Detail Volume (Sharp Close-Up Fly-Through!) ---
  const D = 32;
  const detailData = new Uint8Array(D * D * D * 4);
  const df4 = getFeatTable(4, 21);
  const df8 = getFeatTable(8, 22);
  const df12 = getFeatTable(12, 23);
  const dw12 = getWrapTable(12);
  const dg6 = getGradTable(6, 24);
  const dw6 = getWrapTable(6);

  ptr = 0;
  for (let z = 0; z < D; z += 1) {
    const nz = z / D;
    for (let y = 0; y < D; y += 1) {
      const ny = y / D;
      for (let x = 0; x < D; x += 1) {
        const nx = x / D;
        const d0 = worley3(nx * 4, ny * 4, nz * 4, 4, df4, w4);
        const d1 = worley3(nx * 8, ny * 8, nz * 8, 8, df8, w8);
        const d2 = worley3(nx * 12, ny * 12, nz * 12, 12, df12, dw12);
        // Smooth curl-like distortion scalar for natural vapor swirl
        const swirl = perlin3(nx * 6, ny * 6, nz * 6, 6, dg6, dw6);

        detailData[ptr++] = Math.round(clamp(d0, 0, 1) * 255);
        detailData[ptr++] = Math.round(clamp(d1, 0, 1) * 255);
        detailData[ptr++] = Math.round(clamp(d2, 0, 1) * 255);
        detailData[ptr++] = Math.round(clamp(swirl, 0, 1) * 255);
      }
    }
  }

  const detailTex = new THREE.Data3DTexture(detailData, D, D, D);
  detailTex.format = THREE.RGBAFormat;
  detailTex.type = THREE.UnsignedByteType;
  detailTex.minFilter = THREE.LinearFilter;
  detailTex.magFilter = THREE.LinearFilter;
  detailTex.wrapS = THREE.RepeatWrapping;
  detailTex.wrapT = THREE.RepeatWrapping;
  detailTex.wrapR = THREE.RepeatWrapping;
  detailTex.unpackAlignment = 1;
  detailTex.needsUpdate = true;

  // --- 3. 256x256 Seamless Macro Weather & Cirrus Atlas ---
  const W = 256;
  const weatherData = new Uint8Array(W * W * 4);
  ptr = 0;
  for (let y = 0; y < W; y += 1) {
    const ny = y / W;
    for (let x = 0; x < W; x += 1) {
      const nx = x / W;

      // Domain warp for organic synoptic wind-swept cloud banks (never grid-like!)
      const warpX = (fbmTile2(nx, ny, 3, 3, 101) - 0.5) * 0.16;
      const warpY = (fbmTile2(nx + 0.37, ny + 0.19, 3, 3, 131) - 0.5) * 0.16;
      const wx = nx + warpX;
      const wy = ny + warpY;

      // R: Macro cumulus bank coverage (broad distinct formations + clear blue sky lanes)
      const covA = fbmTile2(wx, wy, 4, 3, 211);
      const covB = fbmTile2(wx * 2.0, wy * 2.0, 3, 4, 241);
      const coverage = clamp(smoothstep(0.24, 0.78, covA * 0.68 + covB * 0.32), 0, 1);

      // G: Cloud type/height (stratus sheets -> puffy cumulus -> towering cumulonimbus domes)
      const typeRaw = fbmTile2(wx + 0.53, wy + 0.27, 4, 2, 311);
      const cloudType = clamp(smoothstep(0.22, 0.80, typeRaw), 0, 1);

      // B: High-altitude wind-combed cirrus ice streaks (strongly anisotropic along wind)
      const cWarp = (fbmTile2(nx, ny, 3, 4, 409) - 0.5) * 0.22;
      const cStreakA = fbmTile2(nx * 1.0 + cWarp, ny * 4.0 + cWarp * 0.4, 4, 3, 433);
      const cStreakB = fbmTile2(nx * 2.0 - cWarp * 0.6, ny * 6.0, 3, 4, 461);
      const cirrusMask = smoothstep(0.32, 0.72, fbmTile2(nx + 0.19, ny + 0.61, 3, 2, 491));
      const cirrus = clamp(smoothstep(0.42, 0.82, cStreakA * 0.62 + cStreakB * 0.38) * cirrusMask, 0, 1);

      // A: Moisture / vertical richness (adds brooding depth to larger cloud castles)
      const moisture = clamp(smoothstep(0.20, 0.82, fbmTile2(wx + 0.71, wy + 0.43, 3, 3, 521)), 0, 1);

      weatherData[ptr++] = Math.round(coverage * 255);
      weatherData[ptr++] = Math.round(cloudType * 255);
      weatherData[ptr++] = Math.round(cirrus * 255);
      weatherData[ptr++] = Math.round(moisture * 255);
    }
  }

  const weatherTex = new THREE.DataTexture(weatherData, W, W, THREE.RGBAFormat);
  weatherTex.type = THREE.UnsignedByteType;
  weatherTex.minFilter = THREE.LinearMipmapLinearFilter;
  weatherTex.magFilter = THREE.LinearFilter;
  weatherTex.generateMipmaps = true;
  weatherTex.wrapS = THREE.RepeatWrapping;
  weatherTex.wrapT = THREE.RepeatWrapping;
  weatherTex.colorSpace = THREE.LinearSRGBColorSpace;
  weatherTex.needsUpdate = true;

  _cachedVolumes = { shapeTex, detailTex, weatherTex };
  return _cachedVolumes;
}
