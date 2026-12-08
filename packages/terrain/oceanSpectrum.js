/**
 * oceanSpectrum.js — Dual-cascade JONSWAP + Hasselmann 2D FFT spectral ocean
 * solver & seamless procedural micro-detail / Voronoi caustics / lacy foam baker.
 *
 * Pure JS + Three.js DataTextures so it runs identically at high FPS on both
 * WebGPU and WebGL2 backends without requiring WebGPU-only compute shaders,
 * while also exposing exact CPU-side wave height sampling for buoyancy/physics.
 */

import * as THREE from 'three/webgpu';

const GRAVITY = 9.81;
const TWO_PI = Math.PI * 2;

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianPair(rand) {
  const u1 = Math.max(rand(), 1e-7);
  const u2 = rand();
  const mag = Math.sqrt(-2 * Math.log(u1));
  return [mag * Math.cos(TWO_PI * u2), mag * Math.sin(TWO_PI * u2)];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function packSignedByte(value, maxAbs) {
  const n = clamp((value / maxAbs) * 0.5 + 0.5, 0, 1);
  return Math.round(n * 255);
}

function packUnsignedByte(value) {
  return Math.round(clamp(value, 0, 1) * 255);
}

// --- Zero-allocation Radix-2 2D IFFT planner ---

function createFFT2D(size) {
  const logN = Math.round(Math.log2(size));
  const bitRev = new Uint16Array(size);
  for (let i = 0; i < size; i += 1) {
    let r = 0;
    let x = i;
    for (let b = 0; b < logN; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }

  const half = size >> 1;
  const cosT = new Float32Array(half);
  const sinT = new Float32Array(half);
  for (let i = 0; i < half; i += 1) {
    const a = (TWO_PI * i) / size;
    cosT[i] = Math.cos(a);
    sinT[i] = Math.sin(a);
  }

  function fft1d(re, im, offset, stride) {
    for (let i = 0; i < size; i += 1) {
      const j = bitRev[i];
      if (i < j) {
        const i0 = offset + i * stride;
        const j0 = offset + j * stride;
        let tmp = re[i0];
        re[i0] = re[j0];
        re[j0] = tmp;
        tmp = im[i0];
        im[i0] = im[j0];
        im[j0] = tmp;
      }
    }

    for (let len = 2; len <= size; len <<= 1) {
      const halfLen = len >> 1;
      const step = size / len;
      for (let i = 0; i < size; i += len) {
        for (let k = 0; k < halfLen; k += 1) {
          const tw = k * step;
          const wr = cosT[tw];
          const wi = sinT[tw];
          const u = offset + (i + k) * stride;
          const v = offset + (i + k + halfLen) * stride;
          const vr = re[v] * wr - im[v] * wi;
          const vi = re[v] * wi + im[v] * wr;
          re[v] = re[u] - vr;
          im[v] = im[u] - vi;
          re[u] += vr;
          im[u] += vi;
        }
      }
    }
  }

  return function ifft2d(re, im) {
    for (let y = 0; y < size; y += 1) {
      fft1d(re, im, y * size, 1);
    }
    for (let x = 0; x < size; x += 1) {
      fft1d(re, im, x, size);
    }
  };
}

// --- JONSWAP + Hasselmann directional wave spectrum ---

function jonswapDensity(omega, omegaPeak, alpha, gamma = 3.3) {
  if (omega <= 1e-5) return 0;
  const sigma = omega <= omegaPeak ? 0.07 : 0.09;
  const r = Math.exp(-((omega - omegaPeak) * (omega - omegaPeak)) / (2 * sigma * sigma * omegaPeak * omegaPeak));
  const ratio = omegaPeak / omega;
  const ratio4 = ratio * ratio * ratio * ratio;
  return (alpha * GRAVITY * GRAVITY / Math.pow(omega, 5))
    * Math.exp(-1.25 * ratio4)
    * Math.pow(gamma, r);
}

// TMA finite-depth attenuation (keeps wave energy realistic on coastal shelves).
function tmaFactor(omega, depth) {
  const wh = omega * Math.sqrt(depth / GRAVITY);
  if (wh <= 1) return 0.5 * wh * wh;
  if (wh < 2) return 1 - 0.5 * (2 - wh) * (2 - wh);
  return 1;
}

function createSpectralCascade({
  size = 64,
  patchLength = 104,
  minK = 0.0001,
  maxK = 1000,
  maxDisp = 2.0,
  maxSlope = 1.6,
  choppiness = 1.25,
  amplitudeScale = 1.0,
  foamThreshold = 0.42,
  foamDecay = 0.55,
  seed = 1337,
  fft2d,
}) {
  const count = size * size;
  const rand = mulberry32(seed);
  const gaussRe = new Float32Array(count);
  const gaussIm = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const [g0, g1] = gaussianPair(rand);
    gaussRe[i] = g0;
    gaussIm[i] = g1;
  }

  // Frequency grid metadata.
  const kxArr = new Float32Array(count);
  const kzArr = new Float32Array(count);
  const kLenArr = new Float32Array(count);
  const omegaArr = new Float32Array(count);
  const conjIdx = new Uint16Array(count);

  const dk = TWO_PI / patchLength;
  const halfN = size >> 1;
  for (let z = 0; z < size; z += 1) {
    const nz = z < halfN ? z : z - size;
    const kz = nz * dk;
    const zMir = (size - z) & (size - 1);
    for (let x = 0; x < size; x += 1) {
      const nx = x < halfN ? x : x - size;
      const kx = nx * dk;
      const xMir = (size - x) & (size - 1);
      const idx = z * size + x;
      const kLen = Math.hypot(kx, kz);
      kxArr[idx] = kx;
      kzArr[idx] = kz;
      kLenArr[idx] = kLen;
      // Deep-water + capillary dispersion relation.
      omegaArr[idx] = kLen > 1e-6 ? Math.sqrt(GRAVITY * kLen * (1 + (kLen * kLen) / (370 * 370))) : 0;
      conjIdx[idx] = zMir * size + xMir;
    }
  }

  // Initial spectrum h0(k) and scratch buffers for 4 paired complex 2D IFFTs.
  const h0Re = new Float32Array(count);
  const h0Im = new Float32Array(count);
  const buf0Re = new Float32Array(count);
  const buf0Im = new Float32Array(count);
  const buf1Re = new Float32Array(count);
  const buf1Im = new Float32Array(count);
  const buf2Re = new Float32Array(count);
  const buf2Im = new Float32Array(count);
  const buf3Re = new Float32Array(count);
  const buf3Im = new Float32Array(count);

  // Spatial height buffer (for CPU buoyancy queries) and persistent foam field.
  const heightField = new Float32Array(count);
  const foamField = new Float32Array(count);

  // GPU textures: displacement (bilinear) & slopes+height+foam (mipmapped + anisotropic).
  const dispData = new Uint8Array(count * 4);
  const slopeData = new Uint8Array(count * 4);

  const dispTexture = new THREE.DataTexture(dispData, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  dispTexture.wrapS = THREE.RepeatWrapping;
  dispTexture.wrapT = THREE.RepeatWrapping;
  dispTexture.magFilter = THREE.LinearFilter;
  dispTexture.minFilter = THREE.LinearFilter;
  dispTexture.generateMipmaps = false;
  dispTexture.colorSpace = THREE.NoColorSpace;
  dispTexture.needsUpdate = true;

  const slopeTexture = new THREE.DataTexture(slopeData, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  slopeTexture.wrapS = THREE.RepeatWrapping;
  slopeTexture.wrapT = THREE.RepeatWrapping;
  slopeTexture.magFilter = THREE.LinearFilter;
  slopeTexture.minFilter = THREE.LinearMipmapLinearFilter;
  slopeTexture.generateMipmaps = true;
  slopeTexture.anisotropy = 8;
  slopeTexture.colorSpace = THREE.NoColorSpace;
  slopeTexture.needsUpdate = true;

  function buildSpectrum(windDirX, windDirZ, windSpeed) {
    // Smoothly attenuate wave energy to exact zero at windSpeed = 0 (mirror-still calm water)
    // while keeping full coastal JONSWAP swells for windSpeed >= 1.5 m/s.
    const calmScale = clamp(windSpeed / 1.5, 0.0, 1.0);
    if (calmScale <= 1e-4) {
      h0Re.fill(0);
      h0Im.fill(0);
      foamField.fill(0);
      return;
    }
    // Effective meteorological U10 wind speed in [2.6 .. 16 m/s] with coastal
    // fetch (~22 km) so default 5 m/s produces realistic 0.5-0.8m swells and
    // stormy 12+ m/s builds dramatic 1.5m+ waves with breaking whitecaps.
    const u10 = clamp(2.8 + windSpeed * 0.92, 2.8, 17.0);
    const fetch = 45000; // 45 km coastal ocean fetch
    const omegaPeak = 22 * Math.pow((GRAVITY * GRAVITY) / (u10 * fetch), 1 / 3);
    const alpha = 0.076 * Math.pow((u10 * u10) / (fetch * GRAVITY), 0.22);
    const windLen = Math.hypot(windDirX, windDirZ) || 1;
    const wx = windDirX / windLen;
    const wz = windDirZ / windLen;
    const spreadExp = clamp(2.0 + windSpeed * 0.25, 2.0, 5.5);

    const dk2 = dk * dk;
    for (let idx = 0; idx < count; idx += 1) {
      const kLen = kLenArr[idx];
      if (kLen <= minK || kLen >= maxK) {
        h0Re[idx] = 0;
        h0Im[idx] = 0;
        continue;
      }

      const omega = omegaArr[idx];
      const dOmegaDk = GRAVITY / (2 * Math.max(omega, 1e-5));
      const sJ = jonswapDensity(omega, omegaPeak, alpha, 3.3) * tmaFactor(omega, 24);

      // Directional spreading aligned with wind, retaining gentle cross-swell energy
      // so the surface shows authentic 3D diamond facets rather than parallel bars.
      const cosTheta = (kxArr[idx] * wx + kzArr[idx] * wz) / kLen;
      const halfCos = Math.max(0, 0.5 * (1 + cosTheta));
      const dirSpread = 0.12 + 0.88 * Math.pow(halfCos, spreadExp);

      // Convert frequency spectrum S(omega) to 2D wavenumber amplitude |h0(k)|.
      const energy = Math.max(0, (sJ * dOmegaDk / (TWO_PI * kLen)) * dirSpread * dk2);
      const amp = Math.sqrt(energy) * amplitudeScale * calmScale;

      h0Re[idx] = gaussRe[idx] * amp;
      h0Im[idx] = gaussIm[idx] * amp;
    }
  }

  function step(time, dt, chopScale = 1.0) {
    const lambda = choppiness * chopScale;

    // 1. Evolve Hermitian spectra in frequency space and pack into 4 complex FFT pairs:
    //    buf0: Dy + i*Dx   | buf1: Dz + i*Sx
    //    buf2: Sz + i*Dxx  | buf3: Dzz + i*Dxz
    for (let idx = 0; idx < count; idx += 1) {
      const kLen = kLenArr[idx];
      if (kLen <= minK || kLen >= maxK) {
        buf0Re[idx] = 0; buf0Im[idx] = 0;
        buf1Re[idx] = 0; buf1Im[idx] = 0;
        buf2Re[idx] = 0; buf2Im[idx] = 0;
        buf3Re[idx] = 0; buf3Im[idx] = 0;
        continue;
      }

      const mIdx = conjIdx[idx];
      const phase = omegaArr[idx] * time;
      const cp = Math.cos(phase);
      const sp = Math.sin(phase);

      // h(k, t) = h0(k)*e^(-i*w*t) + conj(h0(-k))*e^(+i*w*t)
      const aRe = h0Re[idx];
      const aIm = h0Im[idx];
      const bRe = h0Re[mIdx];
      const bIm = -h0Im[mIdx];

      const hRe = (aRe * cp + aIm * sp) + (bRe * cp - bIm * sp);
      const hIm = (aIm * cp - aRe * sp) + (bIm * cp + bRe * sp);

      const kx = kxArr[idx];
      const kz = kzArr[idx];
      const invK = 1 / kLen;
      const kxN = kx * invK;
      const kzN = kz * invK;

      // Dx = -i * kxN * h  => (hIm * kxN, -hRe * kxN)
      const dxRe = hIm * kxN;
      const dxIm = -hRe * kxN;
      // Dz = -i * kzN * h  => (hIm * kzN, -hRe * kzN)
      const dzRe = hIm * kzN;
      const dzIm = -hRe * kzN;

      // Sx = i * kx * h    => (-hIm * kx, hRe * kx)
      const sxRe = -hIm * kx;
      const sxIm = hRe * kx;
      // Sz = i * kz * h    => (-hIm * kz, hRe * kz)
      const szRe = -hIm * kz;
      const szIm = hRe * kz;

      // Jacobian derivatives:
      // Dxx = (kx*kx/k)*h, Dzz = (kz*kz/k)*h, Dxz = (kx*kz/k)*h
      const kxx = kx * kxN;
      const kzz = kz * kzN;
      const kxz = kx * kzN;
      const dxxRe = hRe * kxx;
      const dxxIm = hIm * kxx;
      const dzzRe = hRe * kzz;
      const dzzIm = hIm * kzz;
      const dxzRe = hRe * kxz;
      const dxzIm = hIm * kxz;

      // Pair A + i*B => (A.re - B.im, A.im + B.re)
      buf0Re[idx] = hRe - dxIm;
      buf0Im[idx] = hIm + dxRe;
      buf1Re[idx] = dzRe - sxIm;
      buf1Im[idx] = dzIm + sxRe;
      buf2Re[idx] = szRe - dxxIm;
      buf2Im[idx] = szIm + dxxRe;
      buf3Re[idx] = dzzRe - dxzIm;
      buf3Im[idx] = dzzIm + dxzRe;
    }

    // 2. Inverse 2D FFT for all 8 real fields in 4 transforms.
    fft2d(buf0Re, buf0Im);
    fft2d(buf1Re, buf1Im);
    fft2d(buf2Re, buf2Im);
    fft2d(buf3Re, buf3Im);

    // 3. Pack GPU textures + update persistent Jacobian whitecap foam.
    const decay = Math.exp(-Math.max(0, Math.min(dt, 0.1)) * foamDecay);
    for (let i = 0; i < count; i += 1) {
      const dy = buf0Re[i];
      const dx = buf0Im[i] * lambda;
      const dz = buf1Re[i] * lambda;
      const sx = buf1Im[i];
      const sz = buf2Re[i];
      const dxx = buf2Im[i] * lambda;
      const dzz = buf3Re[i] * lambda;
      const dxz = buf3Im[i] * lambda;

      heightField[i] = dy;

      // Exact 2x2 Jacobian determinant of horizontal chop mapping.
      const jDet = (1 + dxx) * (1 + dzz) - dxz * dxz;
      const instantFold = clamp((foamThreshold - jDet) * 2.1, 0, 1);
      const nextFoam = Math.max(foamField[i] * decay, instantFold);
      foamField[i] = nextFoam;

      const o = i * 4;
      dispData[o] = packSignedByte(dx, maxDisp);
      dispData[o + 1] = packSignedByte(dy, maxDisp);
      dispData[o + 2] = packSignedByte(dz, maxDisp);
      dispData[o + 3] = packUnsignedByte(nextFoam);

      slopeData[o] = packSignedByte(sx, maxSlope);
      slopeData[o + 1] = packSignedByte(sz, maxSlope);
      slopeData[o + 2] = packSignedByte(dy, maxDisp);
      slopeData[o + 3] = packUnsignedByte(nextFoam);
    }

    dispTexture.needsUpdate = true;
    slopeTexture.needsUpdate = true;
  }

  function sampleHeight(worldX, worldZ) {
    const u = ((worldX / patchLength) % 1 + 1) % 1;
    const v = ((worldZ / patchLength) % 1 + 1) % 1;
    const fx = u * size;
    const fz = v * size;
    const x0 = Math.floor(fx) & (size - 1);
    const z0 = Math.floor(fz) & (size - 1);
    const x1 = (x0 + 1) & (size - 1);
    const z1 = (z0 + 1) & (size - 1);
    const tx = fx - Math.floor(fx);
    const tz = fz - Math.floor(fz);
    const a = heightField[z0 * size + x0];
    const b = heightField[z0 * size + x1];
    const c = heightField[z1 * size + x0];
    const d = heightField[z1 * size + x1];
    return (a + (b - a) * tx) + ((c + (d - c) * tx) - (a + (b - a) * tx)) * tz;
  }

  function dispose() {
    dispTexture.dispose();
    slopeTexture.dispose();
  }

  return {
    size,
    patchLength,
    maxDisp,
    maxSlope,
    dispTexture,
    slopeTexture,
    buildSpectrum,
    step,
    sampleHeight,
    dispose,
  };
}

// --- One-time baked seamless 256x256 micro-detail ocean atlas ---
// Channels:
//   R, G: Baked 256x256 JONSWAP capillary wave spectral slopes (0.12m..4.5m)
//   B:    Tileable periodic Worley/Voronoi cellular caustics (sharp web ridges)
//   A:    Tileable multi-scale lacy cellular bubble seafoam mask

function bakePeriodicWorley(size, gridCells, seed) {
  const rand = mulberry32(seed);
  const ptsX = new Float32Array(gridCells * gridCells);
  const ptsY = new Float32Array(gridCells * gridCells);
  for (let i = 0; i < gridCells * gridCells; i += 1) {
    ptsX[i] = rand();
    ptsY[i] = rand();
  }

  const f1Out = new Float32Array(size * size);
  const edgeOut = new Float32Array(size * size);

  for (let py = 0; py < size; py += 1) {
    const gy = (py / size) * gridCells;
    const cy = Math.floor(gy);
    for (let px = 0; px < size; px += 1) {
      const gx = (px / size) * gridCells;
      const cx = Math.floor(gx);
      let d1 = 99;
      let d2 = 99;

      for (let oy = -1; oy <= 1; oy += 1) {
        const ny = ((cy + oy) % gridCells + gridCells) % gridCells;
        for (let ox = -1; ox <= 1; ox += 1) {
          const nx = ((cx + ox) % gridCells + gridCells) % gridCells;
          const ci = ny * gridCells + nx;
          const dx = (cx + ox + ptsX[ci]) - gx;
          const dy = (cy + oy + ptsY[ci]) - gy;
          const dist = Math.hypot(dx, dy);
          if (dist < d1) {
            d2 = d1;
            d1 = dist;
          } else if (dist < d2) {
            d2 = dist;
          }
        }
      }

      const idx = py * size + px;
      f1Out[idx] = d1;
      edgeOut[idx] = d2 - d1;
    }
  }
  return { f1: f1Out, edge: edgeOut };
}

function createBakedOceanDetailTexture(size = 256) {
  const count = size * size;
  const fft256 = createFFT2D(size);
  const rand = mulberry32(90210);

  // 1. Bake seamless 256x256 capillary wave spectral slopes (sx, sz) with exact
  //    Hermitian symmetry so Sx and Sz are curl-free derivatives of a real heightfield.
  const hCapRe = new Float32Array(count);
  const hCapIm = new Float32Array(count);
  const re = new Float32Array(count);
  const im = new Float32Array(count);
  const patchL = 6.4;
  const dk = TWO_PI / patchL;
  const half = size >> 1;

  for (let z = 0; z < size; z += 1) {
    const nz = z < half ? z : z - size;
    const kz = nz * dk;
    const zMir = (size - z) & (size - 1);
    for (let x = 0; x < size; x += 1) {
      const nx = x < half ? x : x - size;
      const kx = nx * dk;
      const xMir = (size - x) & (size - 1);
      const idx = z * size + x;
      const mIdx = zMir * size + xMir;
      if (idx > mIdx) continue;
      const kLen = Math.hypot(kx, kz);
      if (kLen < 1.2 || kLen > 42) continue;

      const [g0, g1] = gaussianPair(rand);
      const dirBias = 0.45 + 0.55 * Math.pow(Math.max(0, 0.5 * (1 + kx / kLen)), 1.5);
      const amp = (0.28 / Math.pow(kLen, 1.85)) * Math.sqrt(dirBias) * dk;
      hCapRe[idx] = g0 * amp;
      hCapIm[idx] = idx === mIdx ? 0 : g1 * amp;
      hCapRe[mIdx] = hCapRe[idx];
      hCapIm[mIdx] = -hCapIm[idx];
    }
  }

  for (let z = 0; z < size; z += 1) {
    const nz = z < half ? z : z - size;
    const kz = nz * dk;
    for (let x = 0; x < size; x += 1) {
      const nx = x < half ? x : x - size;
      const kx = nx * dk;
      const idx = z * size + x;
      const hRe = hCapRe[idx];
      const hIm = hCapIm[idx];
      // Pair Sx + i*Sz where Sx = i*kx*h, Sz = i*kz*h.
      const sxRe = -hIm * kx;
      const sxIm = hRe * kx;
      const szRe = -hIm * kz;
      const szIm = hRe * kz;
      re[idx] = sxRe - szIm;
      im[idx] = sxIm + szRe;
    }
  }
  fft256(re, im);

  // Normalize baked capillary slopes nicely to [-1, 1].
  let maxSlopeAbs = 1e-5;
  for (let i = 0; i < count; i += 1) {
    maxSlopeAbs = Math.max(maxSlopeAbs, Math.abs(re[i]), Math.abs(im[i]));
  }
  const slopeScale = 0.85 / maxSlopeAbs;

  // 2. Bake periodic Worley/Voronoi fields for crisp caustics & lacy cellular seafoam.
  const worleyCausticA = bakePeriodicWorley(size, 7, 4242);
  const worleyCausticB = bakePeriodicWorley(size, 13, 8888);
  const worleyFoamCoarse = bakePeriodicWorley(size, 10, 12345);
  const worleyFoamFine = bakePeriodicWorley(size, 24, 54321);

  const data = new Uint8Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    const sx = re[i] * slopeScale;
    const sz = im[i] * slopeScale;

    // Sharp Voronoi caustic filaments (bright along cell boundaries where F2-F1 -> 0).
    const cA = Math.pow(clamp(1 - worleyCausticA.edge[i] * 2.35, 0, 1), 3.0);
    const cB = Math.pow(clamp(1 - worleyCausticB.edge[i] * 2.15, 0, 1), 2.6);
    const caustic = clamp(cA * 0.72 + cB * 0.48 + cA * cB * 0.8, 0, 1);

    // Lacy porous bubble seafoam: high along cellular bubble rims, carved out in bubble interiors.
    const webCoarse = clamp(1 - worleyFoamCoarse.edge[i] * 1.9, 0, 1);
    const webFine = clamp(1 - worleyFoamFine.edge[i] * 1.65, 0, 1);
    const bubbleWall = Math.pow(clamp(worleyFoamCoarse.f1[i] * 1.25, 0, 1), 1.4);
    const lacyFoam = clamp(webCoarse * 0.45 + webFine * 0.35 + bubbleWall * 0.38, 0, 1);

    const o = i * 4;
    data[o] = packSignedByte(sx, 1.0);
    data[o + 1] = packSignedByte(sz, 1.0);
    data[o + 2] = packUnsignedByte(caustic);
    data[o + 3] = packUnsignedByte(lacyFoam);
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// --- Public OceanSpectrum controller ---

export class OceanSpectrum {
  constructor(options = {}) {
    this.size = options.size ?? 64;
    this.fft2d = createFFT2D(this.size);

    this.windDirX = options.windDirection?.[0] ?? 1;
    this.windDirZ = options.windDirection?.[1] ?? 0.3;
    this.windSpeed = options.windSpeed ?? 5.0;
    this.lastTime = 0;
    this.initialized = false;

    // Two irrational-ratio spectral cascades eliminate visible ocean tiling:
    //   Cascade 0: 108m primary rolling ocean swells
    //   Cascade 1: 23.7m wind-driven chop & sharp wavelets
    const dk0 = TWO_PI / 96;
    const cutoffK = 0.42; // clean spectral split around ~15m wavelength

    this.cascade0 = createSpectralCascade({
      size: this.size,
      patchLength: 96.0,
      minK: dk0 * 0.5,
      maxK: cutoffK * 1.05,
      maxDisp: 1.6,
      maxSlope: 1.0,
      choppiness: 1.55,
      amplitudeScale: 0.76,
      foamThreshold: 0.86,
      foamDecay: 0.42,
      seed: 101,
      fft2d: this.fft2d,
    });

    this.cascade1 = createSpectralCascade({
      size: this.size,
      patchLength: 19.3,
      minK: cutoffK * 0.95,
      maxK: 3.4,
      maxDisp: 0.65,
      maxSlope: 1.0,
      choppiness: 1.50,
      amplitudeScale: 0.74,
      foamThreshold: 0.80,
      foamDecay: 0.58,
      seed: 7331,
      fft2d: this.fft2d,
    });

    this.detailTexture = createBakedOceanDetailTexture(256);

    this.rebuildSpectra();
    this.update(0);
  }

  rebuildSpectra() {
    this.cascade0.buildSpectrum(this.windDirX, this.windDirZ, this.windSpeed);
    this.cascade1.buildSpectrum(this.windDirX, this.windDirZ, this.windSpeed);
  }

  setWindDirection(x, z) {
    const len = Math.hypot(x, z) || 1;
    const nx = x / len;
    const nz = z / len;
    if (Math.abs(nx - this.windDirX) < 1e-3 && Math.abs(nz - this.windDirZ) < 1e-3) return;
    this.windDirX = nx;
    this.windDirZ = nz;
    this.rebuildSpectra();
  }

  setWindSpeed(speed) {
    const clamped = Math.max(0, speed);
    if (clamped !== 0 && Math.abs(clamped - this.windSpeed) < 0.02) return;
    if (clamped === 0 && this.windSpeed === 0) return;
    this.windSpeed = clamped;
    this.rebuildSpectra();
    this.update(this.lastTime);
  }

  update(elapsedTime) {
    const dt = this.initialized ? Math.max(0, Math.min(elapsedTime - this.lastTime, 0.1)) : 0.016;
    this.lastTime = elapsedTime;
    this.initialized = true;

    const calmScale = clamp(this.windSpeed / 1.5, 0.0, 1.0);
    const chopScale = clamp(0.65 + (this.windSpeed / 5.0) * 0.45, 0.55, 1.55) * calmScale;
    this.cascade0.step(elapsedTime, dt, chopScale);
    this.cascade1.step(elapsedTime, dt, chopScale);
  }

  sampleHeight(worldX, worldZ) {
    return this.cascade0.sampleHeight(worldX, worldZ) + this.cascade1.sampleHeight(worldX, worldZ);
  }

  dispose() {
    this.cascade0.dispose();
    this.cascade1.dispose();
    this.detailTexture.dispose();
  }
}
