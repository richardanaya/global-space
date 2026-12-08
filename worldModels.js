// worldModels.js — First-class GLB/glTF world object registry (on par with blocks & primitives).
//
// Any 3D model placed in the world (including default scene objects like the Science Platform)
// is managed uniformly here: listed in object_list, transformable/deletable via object_update,
// raycastable, solid-collidable via Rapier trimesh, and persisted in WorldIO export/import.

import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { compileVrmlToGlbDataUrl } from './vrmlCompiler.js';

const NON_COLLIDABLE_PREFIXES = ['Decor_', 'Platform_Holo', 'Platform_Beacon'];

function isNonCollidableNode(mesh) {
  let cur = mesh;
  while (cur) {
    const nm = cur.name || '';
    for (const p of NON_COLLIDABLE_PREFIXES) {
      if (nm.startsWith(p)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function buildStaticTrimesh(root, world) {
  if (!world) return { body: null, collider: null, triangleCount: 0 };
  root.updateMatrixWorld(true);

  const vertChunks = [];
  const indexChunks = [];
  let vertexOffset = 0;

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || isNonCollidableNode(obj)) return;
    const pos = obj.geometry.attributes?.position;
    if (!pos || pos.count < 3) return;

    const wm = obj.matrixWorld;
    const verts = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i += 1) {
      vA.fromBufferAttribute(pos, i).applyMatrix4(wm);
      verts[i * 3] = vA.x;
      verts[i * 3 + 1] = vA.y;
      verts[i * 3 + 2] = vA.z;
    }

    const idx = obj.geometry.index;
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    const valid = [];

    for (let t = 0; t < triCount; t += 1) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      if (i0 === i1 || i1 === i2 || i2 === i0) continue;

      vA.set(verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]);
      vB.set(verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]);
      vC.set(verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]);
      ab.subVectors(vB, vA);
      ac.subVectors(vC, vA);
      cross.crossVectors(ab, ac);
      if (cross.lengthSq() < 1e-10) continue;

      valid.push(vertexOffset + i0, vertexOffset + i1, vertexOffset + i2);
    }

    if (valid.length > 0) {
      vertChunks.push(verts);
      indexChunks.push(new Uint32Array(valid));
      vertexOffset += pos.count;
    }
  });

  if (vertexOffset === 0 || indexChunks.length === 0) {
    return { body: null, collider: null, triangleCount: 0 };
  }

  const totalVerts = new Float32Array(vertexOffset * 3);
  let vCursor = 0;
  for (const c of vertChunks) {
    totalVerts.set(c, vCursor);
    vCursor += c.length;
  }

  let totalIdxLen = 0;
  for (const c of indexChunks) totalIdxLen += c.length;
  const totalIndices = new Uint32Array(totalIdxLen);
  let iCursor = 0;
  for (const c of indexChunks) {
    totalIndices.set(c, iCursor);
    iCursor += c.length;
  }

  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const desc = RAPIER.ColliderDesc.trimesh(totalVerts, totalIndices);
  const collider = world.createCollider(desc, body);
  return { body, collider, triangleCount: totalIdxLen / 3 };
}

export class WorldModels {
  constructor({ scene, player, onMesh = null, onChange = null } = {}) {
    this.scene = scene;
    this.player = player;
    this.onMesh = onMesh;
    this.onChange = onChange;
    this.loader = new GLTFLoader();
    this._gltfCache = new Map(); // url -> Promise<GLTF> (shares GPU geometry/textures across clones)
    this.assets = new Map();     // assetId -> { assetId, mime, name, dataUrl, byteLength }
    this.items = []; // { id, name, url, assetId, vrml, groundBase, centerXZ, object, body, collider, collidable, visible, animParts }
    this._nextId = 1;
    this._peerPrefix = '';
    this._peerSeq = 1;
    this._elapsed = 0;
  }

  /** Enable peer-scoped IDs (e.g. "glb-a3f9-1") after starter objects load so multiplayer peers never collide on IDs. */
  setPeerPrefix(prefix) {
    this._peerPrefix = String(prefix || '').replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase();
  }

  _loadCachedGltf(url) {
    let promise = this._gltfCache.get(url);
    if (!promise) {
      promise = this.loader.loadAsync(url).catch((err) => {
        this._gltfCache.delete(url);
        throw err;
      });
      this._gltfCache.set(url, promise);
    }
    return promise;
  }

  _allocateId(preferred = null) {
    if (typeof preferred === 'string' && preferred && !this.items.some((m) => m.id === preferred)) {
      const m = /^glb-(\d+)$/.exec(preferred);
      if (m) this._nextId = Math.max(this._nextId, Number(m[1]) + 1);
      return preferred;
    }
    if (this._peerPrefix) {
      let id;
      do { id = `glb-${this._peerPrefix}-${this._peerSeq++}`; }
      while (this.items.some((m) => m.id === id));
      return id;
    }
    let id;
    do { id = `glb-${this._nextId++}`; }
    while (this.items.some((m) => m.id === id));
    return id;
  }

  _detachPhysics(rec) {
    if (rec?.body && this.player?.world) {
      try { this.player.world.removeRigidBody(rec.body); } catch { /* noop */ }
    }
    rec.body = null;
    rec.collider = null;
  }

  _rebuildPhysics(rec) {
    this._detachPhysics(rec);
    if (rec.collidable && rec.visible && this.player?.world) {
      const res = buildStaticTrimesh(rec.object, this.player.world);
      rec.body = res.body;
      rec.collider = res.collider;
    }
  }

  registerAsset({ assetId, dataUrl, mime = 'model/gltf-binary', name = null, byteLength = null } = {}) {
    if (!assetId || !dataUrl) return null;
    const existing = this.assets.get(assetId);
    if (existing) return existing;
    const entry = {
      assetId,
      dataUrl,
      mime,
      name: name || assetId,
      byteLength: byteLength ?? Math.round((dataUrl.length * 3) / 4),
    };
    this.assets.set(assetId, entry);
    return entry;
  }

  getAsset(assetId) {
    return assetId ? (this.assets.get(assetId) ?? null) : null;
  }

  importAssets(assetMap) {
    if (!assetMap || typeof assetMap !== 'object') return;
    for (const [assetId, raw] of Object.entries(assetMap)) {
      if (!assetId || !raw) continue;
      if (typeof raw === 'string') {
        this.registerAsset({ assetId, dataUrl: raw });
      } else if (raw.dataUrl) {
        this.registerAsset({ assetId, ...raw });
      }
    }
  }

  exportReferencedAssets() {
    const out = {};
    for (const m of this.items) {
      if (!m.assetId || out[m.assetId]) continue;
      const entry = this.assets.get(m.assetId);
      if (entry?.dataUrl) {
        out[m.assetId] = {
          mime: entry.mime,
          name: entry.name,
          dataUrl: entry.dataUrl,
        };
      }
    }
    return out;
  }

  async importModel({
    url = null,
    assetId = null,
    vrml = null,
    groundBase = true,
    centerXZ = false,
    name = null,
    position = [0, 0, 0],
    rotation = null,
    rotationDeg = null,
    scale = [1, 1, 1],
    collidable = true,
    visible = true,
    id = null,
    remote = false,
  } = {}) {
    let resolvedUrl = url;
    let resolvedAssetId = typeof assetId === 'string' && assetId ? assetId : null;
    let resolvedVrml = typeof vrml === 'string' && vrml.trim() ? vrml : null;

    if (!resolvedUrl && resolvedAssetId) {
      resolvedUrl = this.assets.get(resolvedAssetId)?.dataUrl ?? null;
    } else if (resolvedUrl && resolvedAssetId && !this.assets.has(resolvedAssetId)) {
      this.registerAsset({ assetId: resolvedAssetId, dataUrl: resolvedUrl, name });
    }

    if (!resolvedUrl && resolvedVrml) {
      const compiled = await compileVrmlToGlbDataUrl(resolvedVrml, {
        name: name || 'VRML Object',
        groundBase: groundBase !== false,
        centerXZ: Boolean(centerXZ),
      });
      resolvedUrl = compiled.url;
      resolvedVrml = compiled.vrml;
    }
    if (!resolvedUrl) throw new Error('importModel requires a `url`, `assetId`, or `vrml`');
    const gltf = await this._loadCachedGltf(resolvedUrl);
    const object = gltf.scene.clone(true);
    const recId = this._allocateId(id);
    const label = name ?? (resolvedUrl.startsWith('data:') ? 'Imported Model' : resolvedUrl.split('/').pop().replace(/\.[^.]+$/, ''));
    object.name = label;

    if (Array.isArray(position) && position.length === 3) {
      object.position.set(position[0], position[1], position[2]);
    }
    if (Array.isArray(rotationDeg) && rotationDeg.length === 3) {
      object.rotation.set(
        THREE.MathUtils.degToRad(rotationDeg[0]),
        THREE.MathUtils.degToRad(rotationDeg[1]),
        THREE.MathUtils.degToRad(rotationDeg[2]),
      );
    } else if (Array.isArray(rotation) && rotation.length === 3) {
      object.rotation.set(rotation[0], rotation[1], rotation[2]);
    }
    if (Array.isArray(scale) && scale.length === 3) {
      object.scale.set(scale[0], scale[1], scale[2]);
    } else if (typeof scale === 'number') {
      object.scale.setScalar(scale);
    }

    object.visible = visible !== false;
    object.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = false;
        child.receiveShadow = false;
      }
    });

    // Optional built-in animation hooks for any GLB containing named holo/beacon parts
    const animParts = [];
    object.traverse((child) => {
      const nm = child.name || '';
      if (nm.startsWith('Platform_HoloCore') || nm.startsWith('Platform_HoloRing')) {
        animParts.push({ node: child, baseY: child.position.y, kind: nm.includes('Core') ? 'core' : 'ring' });
      }
    });

    this.scene.add(object);
    this.onMesh?.(object);

    const rec = {
      id: recId,
      name: label,
      url: resolvedUrl,
      assetId: resolvedAssetId,
      vrml: resolvedVrml,
      groundBase: groundBase !== false,
      centerXZ: Boolean(centerXZ),
      object,
      body: null,
      collider: null,
      collidable: collidable !== false,
      visible: visible !== false,
      animParts,
    };
    this._rebuildPhysics(rec);
    this.items.push(rec);
    if (!remote) {
      this.onChange?.({ op: 'add', item: this.exportItem(rec) });
    }
    return rec;
  }

  get(idOrName) {
    if (!idOrName) return null;
    const lower = String(idOrName).toLowerCase();
    return this.items.find((m) => m.id === idOrName || m.name.toLowerCase() === lower) ?? null;
  }

  findByObject(hitObj) {
    let cur = hitObj;
    while (cur) {
      const rec = this.items.find((m) => m.object === cur);
      if (rec) return rec;
      cur = cur.parent;
    }
    return null;
  }

  meshes() {
    return this.items.filter((m) => m.object.visible).map((m) => m.object);
  }

  update(dt) {
    this._elapsed += dt;
    const t = this._elapsed;
    for (const rec of this.items) {
      if (!rec.object.visible || !rec.animParts.length) continue;
      for (let i = 0; i < rec.animParts.length; i += 1) {
        const p = rec.animParts[i];
        if (p.kind === 'core') {
          p.node.rotation.y += dt * 0.9;
          p.node.position.y = p.baseY + Math.sin(t * 2.1) * 0.04;
        } else {
          p.node.rotation.y += dt * (0.55 + i * 0.18);
          p.node.rotation.x += dt * (0.28 + i * 0.12);
        }
      }
    }
  }

  async cloneModel(idOrName, overrides = {}) {
    const src = this.get(idOrName);
    if (!src) return null;
    const pos = Array.isArray(overrides.position) && overrides.position.length === 3
      ? overrides.position
      : src.object.position.toArray();
    const rot = Array.isArray(overrides.rotation) && overrides.rotation.length === 3
      ? overrides.rotation
      : [src.object.rotation.x, src.object.rotation.y, src.object.rotation.z];
    const scl = (Array.isArray(overrides.scale) && overrides.scale.length === 3) || typeof overrides.scale === 'number'
      ? overrides.scale
      : src.object.scale.toArray();
    const copy = await this.importModel({
      url: src.url,
      assetId: src.assetId,
      vrml: src.vrml,
      groundBase: src.groundBase,
      centerXZ: src.centerXZ,
      name: typeof overrides.name === 'string' && overrides.name.trim() ? overrides.name.trim() : `${src.name} Copy`,
      position: pos,
      rotation: overrides.rotationDeg ? null : rot,
      rotationDeg: overrides.rotationDeg ?? null,
      scale: scl,
      collidable: typeof overrides.collidable === 'boolean' ? overrides.collidable : src.collidable,
      visible: typeof overrides.visible === 'boolean' ? overrides.visible : src.visible,
    });
    return this.serialize(copy);
  }

  updateModel(idOrName, args = {}) {
    const rec = this.get(idOrName);
    if (!rec) return null;
    const idx = this.items.indexOf(rec);
    const action = args.action ?? 'update';
    const remote = Boolean(args.remote);

    if (action === 'delete') {
      rec.object.removeFromParent();
      this._detachPhysics(rec);
      this.items.splice(idx, 1);
      if (!remote) {
        this.onChange?.({ op: 'delete', id: rec.id });
      }
      return { deleted: rec.id };
    }

    let needsPhysics = false;
    if (typeof args.name === 'string' && args.name.trim()) {
      rec.name = args.name.trim();
      rec.object.name = rec.name;
    }
    if (Array.isArray(args.position) && args.position.length === 3) {
      rec.object.position.set(args.position[0], args.position[1], args.position[2]);
      needsPhysics = true;
    }
    if (Array.isArray(args.scale) && args.scale.length === 3) {
      rec.object.scale.set(args.scale[0], args.scale[1], args.scale[2]);
      needsPhysics = true;
    } else if (typeof args.scale === 'number') {
      rec.object.scale.setScalar(args.scale);
      needsPhysics = true;
    }
    if (Array.isArray(args.rotationDeg) && args.rotationDeg.length === 3) {
      rec.object.rotation.set(
        THREE.MathUtils.degToRad(args.rotationDeg[0]),
        THREE.MathUtils.degToRad(args.rotationDeg[1]),
        THREE.MathUtils.degToRad(args.rotationDeg[2]),
      );
      needsPhysics = true;
    } else if (Array.isArray(args.rotation) && args.rotation.length === 3) {
      rec.object.rotation.set(args.rotation[0], args.rotation[1], args.rotation[2]);
      needsPhysics = true;
    }
    if (typeof args.visible === 'boolean') {
      rec.visible = args.visible;
      rec.object.visible = args.visible;
      needsPhysics = true;
    }
    if (typeof args.collidable === 'boolean') {
      rec.collidable = args.collidable;
      needsPhysics = true;
    }

    if (needsPhysics) this._rebuildPhysics(rec);
    if (!remote) {
      this.onChange?.({
        op: 'update',
        id: rec.id,
        patch: {
          name: rec.name,
          position: rec.object.position.toArray().map((n) => Number(n.toFixed(4))),
          rotation: [rec.object.rotation.x, rec.object.rotation.y, rec.object.rotation.z].map((n) => Number(n.toFixed(4))),
          scale: rec.object.scale.toArray().map((n) => Number(n.toFixed(4))),
          collidable: Boolean(rec.collidable),
          visible: Boolean(rec.visible),
        },
      });
    }
    return this.serialize(rec);
  }

  clear({ remote = false } = {}) {
    for (const rec of this.items) {
      rec.object.removeFromParent();
      this._detachPhysics(rec);
    }
    this.items.length = 0;
    if (!remote) {
      this.onChange?.({ op: 'clear' });
    }
  }

  serialize(rec) {
    const urlDisplay = typeof rec.url === 'string' && rec.url.startsWith('data:')
      ? `${rec.url.slice(0, 36)}… (${(rec.url.length / 1024).toFixed(1)} KB inline GLB)`
      : rec.url;
    return {
      id: rec.id,
      kind: 'glb',
      name: rec.name,
      url: urlDisplay,
      ...(rec.assetId ? { assetId: rec.assetId } : {}),
      worldPosition: rec.object.position.toArray().map((n) => Number(n.toFixed(3))),
      position: rec.object.position.toArray().map((n) => Number(n.toFixed(3))),
      rotation: [rec.object.rotation.x, rec.object.rotation.y, rec.object.rotation.z].map((n) => Number(n.toFixed(4))),
      scale: rec.object.scale.toArray().map((n) => Number(n.toFixed(3))),
      collidable: Boolean(rec.collidable),
      visible: Boolean(rec.visible),
    };
  }

  list() {
    return this.items.map((m) => this.serialize(m));
  }

  /** Compact wire/file representation: emits tiny VRML source instead of giant base64 GLB when available. */
  exportItem(m) {
    const out = {
      id: m.id,
      name: m.name,
      position: m.object.position.toArray().map((n) => Number(n.toFixed(4))),
      rotation: [m.object.rotation.x, m.object.rotation.y, m.object.rotation.z].map((n) => Number(n.toFixed(4))),
      scale: m.object.scale.toArray().map((n) => Number(n.toFixed(4))),
      collidable: Boolean(m.collidable),
      visible: Boolean(m.visible),
    };
    if (m.vrml) {
      out.vrml = m.vrml;
      out.groundBase = m.groundBase !== false;
      if (m.centerXZ) out.centerXZ = true;
    } else if (m.assetId) {
      out.assetId = m.assetId;
    } else {
      out.url = m.url;
    }
    return out;
  }

  exportState() {
    return this.items.map((m) => this.exportItem(m));
  }

  async importState(list, { remote = false, assets = null } = {}) {
    if (assets) this.importAssets(assets);
    this.clear({ remote: true });
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item?.url && !item?.vrml && !item?.assetId) continue;
      try {
        await this.importModel({ ...item, remote: true });
      } catch (err) {
        console.warn('[WorldModels] Failed to import model:', item.name || item.assetId || item.url, err);
      }
    }
    if (!remote) {
      this.onChange?.({ op: 'sync', items: this.exportState() });
    }
  }

  async applyRemoteEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    try {
      if (ev.op === 'add' && ev.item) {
        if (ev.item.id && this.items.some((m) => m.id === ev.item.id)) {
          this.updateModel(ev.item.id, { ...ev.item, remote: true });
        } else {
          await this.importModel({ ...ev.item, remote: true });
        }
      } else if (ev.op === 'update' && ev.id && ev.patch) {
        this.updateModel(ev.id, { ...ev.patch, remote: true });
      } else if (ev.op === 'delete' && ev.id) {
        this.updateModel(ev.id, { action: 'delete', remote: true });
      } else if (ev.op === 'clear') {
        this.clear({ remote: true });
      } else if (ev.op === 'sync' && Array.isArray(ev.items)) {
        await this.importState(ev.items, { remote: true });
      }
    } catch (err) {
      console.warn('[WorldModels] Failed to apply remote object event:', ev.op, err);
    }
  }
}
