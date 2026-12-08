// rtcSignal.js — Zero-dependency WebRTC signaling codec & chunked world compression helpers.
// Shared by both client MultiplayerManager and headless Dedicated Server mode (no Three.js).

export const COMPACT_PREFIX = 'gs1:';
export const LEGACY_PREFIX = 'mv1:';

// Public STUN servers (no auth). Sufficient for LAN and most home NAT setups.
export const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun4.l.google.com:19302' },
];

export function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function bytesToDataUrl(bytes, mime = 'model/gltf-binary') {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

export async function computeAssetId(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', view);
      const hex = Array.from(new Uint8Array(digest).slice(0, 6))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `asset-${hex}`;
    } catch { /* fall through to FNV */ }
  }
  // Deterministic fallback for non-secure LAN HTTP origins
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < view.length; i += 1) {
    h1 ^= view[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= view[i];
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `asset-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(4, '0').slice(0, 4)}`;
}

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function deflateBytes(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

export async function inflateBytes(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

export async function encodeSignal(obj) {
  const payload = obj.type === 'offer'
    ? { t: 'o', i: obj.id, s: obj.sdp, ...(obj.name ? { n: obj.name } : {}) }
    : { t: 'a', i: obj.offerId, s: obj.sdp, ...(obj.name ? { n: obj.name } : {}) };
  if (typeof CompressionStream === 'function') {
    try {
      const raw = new TextEncoder().encode(JSON.stringify(payload));
      const compressed = await deflateBytes(raw);
      return COMPACT_PREFIX + bytesToBase64Url(compressed);
    } catch { /* fall through to legacy */ }
  }
  return LEGACY_PREFIX + btoa(JSON.stringify(obj));
}

export function extractSignalToken(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const urlMatch = raw.match(/[?#&]invite=([A-Za-z0-9:_\-+=/%]+)/);
  if (urlMatch) {
    try { return decodeURIComponent(urlMatch[1]).replace(/\s+/g, ''); } catch { /* fall through */ }
  }
  const tokenMatch = raw.match(/(gs1:[A-Za-z0-9\-_]+|mv1:[A-Za-z0-9+/=]+)/);
  if (tokenMatch) return tokenMatch[1];
  return raw.replace(/^["']|["']$/g, '').replace(/\s+/g, '');
}

export async function decodeSignal(input) {
  const token = extractSignalToken(input);
  if (token.startsWith(COMPACT_PREFIX)) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decode compact gs1: strings');
    }
    const bytes = base64UrlToBytes(token.slice(COMPACT_PREFIX.length));
    const json = new TextDecoder().decode(await inflateBytes(bytes));
    const obj = JSON.parse(json);
    if (obj.t === 'o') return { type: 'offer', id: obj.i, sdp: obj.s, name: obj.n || null };
    if (obj.t === 'a') return { type: 'answer', offerId: obj.i, sdp: obj.s, name: obj.n || null };
    throw new Error('Unrecognized connection string payload');
  }
  if (token.startsWith(LEGACY_PREFIX)) {
    return JSON.parse(atob(token.slice(LEGACY_PREFIX.length)));
  }
  throw new Error('Invalid connection string — paste a gs1: or mv1: code (or invite link)');
}

export function waitForIce(pc, timeoutMs = 4500) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }

    let done = false;
    let settleTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      clearTimeout(settleTimer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };

    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCandidate = (e) => {
      if (!e.candidate) { finish(); return; }
      const cand = e.candidate.candidate || '';
      if (cand.includes(' typ srflx ')) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, 450);
      } else if (!settleTimer && cand.includes(' typ host ')) {
        settleTimer = setTimeout(finish, 1800);
      }
    };

    pc.addEventListener('icegatheringstatechange', onChange);
    pc.addEventListener('icecandidate', onCandidate);
    const hardTimer = setTimeout(finish, timeoutMs);
  });
}

// Build a client invite URL (strips ?mode=server so guests always enter 3D player mode)
export function buildClientInviteUrl(code) {
  if (!code) return '';
  const url = new URL(window.location.href);
  url.searchParams.delete('mode');
  url.hash = `invite=${encodeURIComponent(code)}`;
  return url.toString();
}

export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fallback below */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

// ---- Chunked world payload transfer helpers (16 KB chunks over DataChannel) ----

const WORLD_CHUNK_CHARS = 14000;

export async function packWorldForTransfer(worldObj) {
  const json = typeof worldObj === 'string' ? worldObj : JSON.stringify(worldObj);
  if (typeof CompressionStream === 'function') {
    try {
      const raw = new TextEncoder().encode(json);
      const compressed = await deflateBytes(raw);
      return { data: bytesToBase64Url(compressed), compressed: true, rawBytes: raw.byteLength };
    } catch { /* fall through */ }
  }
  return { data: json, compressed: false, rawBytes: json.length };
}

export async function unpackWorldTransfer(data, compressed) {
  if (compressed) {
    const bytes = base64UrlToBytes(data);
    const json = new TextDecoder().decode(await inflateBytes(bytes));
    return JSON.parse(json);
  }
  return JSON.parse(data);
}

export async function sendWorldOverChannel(dc, worldObj) {
  if (!dc || dc.readyState !== 'open' || !worldObj) return;
  const worldId = crypto.randomUUID().slice(0, 10);
  const packed = await packWorldForTransfer(worldObj);
  const totalChunks = Math.max(1, Math.ceil(packed.data.length / WORLD_CHUNK_CHARS));
  const name = worldObj.name || 'Imported World';

  dc.send(JSON.stringify({
    t: 'world_start',
    worldId,
    name,
    chunks: totalChunks,
    compressed: packed.compressed,
    rawBytes: packed.rawBytes,
  }));

  for (let idx = 0; idx < totalChunks; idx++) {
    if (dc.readyState !== 'open') return;
    // Basic backpressure yield if SCTP send buffer fills up on large worlds
    while (dc.bufferedAmount > 512 * 1024 && dc.readyState === 'open') {
      await new Promise((r) => setTimeout(r, 20));
    }
    const slice = packed.data.slice(idx * WORLD_CHUNK_CHARS, (idx + 1) * WORLD_CHUNK_CHARS);
    dc.send(JSON.stringify({ t: 'world_chunk', worldId, idx, data: slice }));
  }

  if (dc.readyState === 'open') {
    dc.send(JSON.stringify({ t: 'world_end', worldId, name }));
  }
}

// ---- Content-addressed binary asset transfer helpers (deduplicated per peer) ----

export async function packAssetForTransfer(dataUrl) {
  const str = String(dataUrl || '');
  if (typeof CompressionStream === 'function') {
    try {
      const raw = new TextEncoder().encode(str);
      const compressed = await deflateBytes(raw);
      return { data: bytesToBase64Url(compressed), compressed: true, rawBytes: raw.byteLength };
    } catch { /* fall through */ }
  }
  return { data: str, compressed: false, rawBytes: str.length };
}

export async function unpackAssetTransfer(data, compressed) {
  if (compressed) {
    const bytes = base64UrlToBytes(data);
    return new TextDecoder().decode(await inflateBytes(bytes));
  }
  return String(data || '');
}

export async function sendPackedAssetOverChannel(dc, { assetId, mime, name, data, compressed }) {
  if (!dc || dc.readyState !== 'open' || !assetId || !data) return;
  const totalChunks = Math.max(1, Math.ceil(data.length / WORLD_CHUNK_CHARS));
  dc.send(JSON.stringify({
    t: 'asset_start',
    assetId,
    mime: mime || 'model/gltf-binary',
    name: name || assetId,
    chunks: totalChunks,
    compressed: Boolean(compressed),
  }));
  for (let idx = 0; idx < totalChunks; idx += 1) {
    if (dc.readyState !== 'open') return;
    while (dc.bufferedAmount > 512 * 1024 && dc.readyState === 'open') {
      await new Promise((r) => setTimeout(r, 20));
    }
    const slice = data.slice(idx * WORLD_CHUNK_CHARS, (idx + 1) * WORLD_CHUNK_CHARS);
    dc.send(JSON.stringify({ t: 'asset_chunk', assetId, idx, data: slice }));
  }
  if (dc.readyState === 'open') {
    dc.send(JSON.stringify({ t: 'asset_end', assetId }));
  }
}

export async function sendAssetOverChannel(dc, asset) {
  if (!dc || dc.readyState !== 'open' || !asset?.assetId || !asset?.dataUrl) return;
  const packed = await packAssetForTransfer(asset.dataUrl);
  await sendPackedAssetOverChannel(dc, {
    assetId: asset.assetId,
    mime: asset.mime,
    name: asset.name,
    data: packed.data,
    compressed: packed.compressed,
  });
}

export function validateWorldFile(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('World file must be a JSON object');
  }
  const okFormat = data.format === 'global-space' || data.format === 'metaverse-world';
  if (!okFormat || !data.entities || typeof data.entities !== 'object') {
    throw new Error('Invalid world file — expected Global Space world JSON (.json)');
  }
  return data;
}

export function summarizeWorldFile(data) {
  const e = data?.entities || {};
  const parts = [];
  if (e.terrain) {
    const s = e.terrain.samples ? `${e.terrain.samples}×${e.terrain.samples}` : '';
    parts.push(`Terrain${s ? ' ' + s : ''}`);
  }
  if (e.atmosphere) parts.push('Atmosphere');
  if (e.objects) {
    const blocks = Array.isArray(e.objects.blocks) ? e.objects.blocks.length : 0;
    const prims = Array.isArray(e.objects.primitives?.primitives) ? e.objects.primitives.primitives.length : 0;
    const models = Array.isArray(e.objects.models) ? e.objects.models.length : 0;
    if (blocks) parts.push(`${blocks} block${blocks === 1 ? '' : 's'}`);
    if (prims) parts.push(`${prims} prim${prims === 1 ? '' : 's'}`);
    if (models) parts.push(`${models} model${models === 1 ? '' : 's'}`);
  }
  const avs = e.avatars && typeof e.avatars === 'object' ? Object.keys(e.avatars).length : (e.avatar ? 1 : 0);
  if (avs) parts.push(`${avs} saved avatar${avs === 1 ? '' : 's'}`);
  return {
    name: data?.name || 'Imported World',
    version: data?.version ?? 1,
    created: data?.created || null,
    parts,
    approxKB: Math.max(1, Math.round(JSON.stringify(data).length / 1024)),
  };
}
