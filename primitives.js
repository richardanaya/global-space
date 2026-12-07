// primitives.js — Parametric 3D primitive & architectural assembly builder with
// PBR/emissive/glass materials, hierarchical groups, optional spin/bob animation,
// and exact Rapier static trimesh colliders (works on the island or in outer space).

import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

export const PRIMITIVE_SHAPES = [
  'box',
  'sphere',
  'dome',
  'cylinder',
  'cone',
  'torus',
  'capsule',
  'ring',
  'tube',
  'wedge',
  'arch',
  'plane',
];

function loadImageFromUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

function wrapLabelLines(rawText, maxChars = 28, maxLines = 3) {
  const out = [];
  for (const para of String(rawText ?? '').split('\n')) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    let cur = words[0];
    for (let i = 1; i < words.length; i += 1) {
      if ((cur.length + 1 + words[i].length) <= maxChars) {
        cur += ` ${words[i]}`;
      } else {
        out.push(cur);
        cur = words[i];
        if (out.length >= maxLines) break;
      }
    }
    if (out.length < maxLines && cur) out.push(cur);
    if (out.length >= maxLines) break;
  }
  return out.slice(0, maxLines);
}

/**
 * Create a crisp Retina-scaled minimalist frosted-glass floating 3D label sprite
 * (used for Second Life `llSetText` prim hover text AND floating avatar chat bubbles).
 */
export function createFloatingLabelSprite(text, {
  color = '#f0f7ff',
  bg = 'rgba(8, 14, 24, 0.72)',
  border = 'rgba(210, 232, 255, 0.28)',
  subtitle = null,
  worldHeight = 0.22,
  maxWorldWidth = 1.35,
} = {}) {
  const lines = wrapLabelLines(text, 28, 3);
  if (!lines.length) return null;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const fontMain = '500 32px "Inter", system-ui, -apple-system, sans-serif';
  const fontSub = '500 20px "Inter", system-ui, -apple-system, sans-serif';
  ctx.font = fontMain;

  let maxW = 120;
  for (const line of lines) {
    maxW = Math.max(maxW, ctx.measureText(line).width);
  }
  if (subtitle) {
    ctx.font = fontSub;
    maxW = Math.max(maxW, ctx.measureText(subtitle).width);
  }
  maxW = Math.min(maxW, 640);

  const padX = 30;
  const padY = 18;
  const lineH = 40;
  const subH = subtitle ? 28 : 0;
  const w = Math.ceil(maxW + padX * 2);
  const h = Math.ceil(padY * 2 + lines.length * lineH + subH);
  canvas.width = w;
  canvas.height = h;

  const r = Math.min(22, h * 0.42);
  ctx.beginPath();
  ctx.roundRect(2, 2, w - 4, h - 4, r);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = border;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let y = padY + (subtitle ? subH * 0.5 : 0);
  if (subtitle) {
    ctx.font = fontSub;
    ctx.fillStyle = 'rgba(186, 218, 250, 0.80)';
    ctx.fillText(subtitle, w * 0.5, y, w - padX * 1.4);
    y = padY + subH + lineH * 0.5;
  } else {
    y = padY + lineH * 0.5;
  }

  ctx.font = fontMain;
  ctx.fillStyle = color;
  for (const line of lines) {
    ctx.fillText(line, w * 0.5, y, w - padX * 1.4);
    y += lineH;
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
  });
  const sprite = new THREE.Sprite(mat);
  const aspect = w / h;
  let scaledH = worldHeight * (lines.length > 1 ? 1 + (lines.length - 1) * 0.42 : 1) * (subtitle ? 1.18 : 1);
  let scaledW = scaledH * aspect;
  if (scaledW > maxWorldWidth) {
    const shrink = maxWorldWidth / scaledW;
    scaledW *= shrink;
    scaledH *= shrink;
  }
  sprite.scale.set(scaledW, scaledH, 1);
  sprite.renderOrder = 25;
  sprite.userData.disposeLabel = () => {
    tex.dispose();
    mat.dispose();
  };
  return sprite;
}

function buildGeometry(spec = {}) {
  const shape = String(spec.shape || 'box').toLowerCase();
  const size = Array.isArray(spec.size) ? spec.size : null;

  switch (shape) {
    case 'box': {
      const w = spec.width ?? size?.[0] ?? 1;
      const h = spec.height ?? size?.[1] ?? 1;
      const d = spec.depth ?? size?.[2] ?? 1;
      return new THREE.BoxGeometry(Math.max(0.01, w), Math.max(0.01, h), Math.max(0.01, d));
    }

    case 'sphere': {
      const r = Math.max(0.01, spec.radius ?? 0.75);
      const segs = THREE.MathUtils.clamp(Math.round(spec.segments ?? 32), 8, 96);
      const phiStart = spec.phiStart ?? 0;
      const phiLength = spec.phiLength ?? Math.PI * 2;
      const thetaStart = spec.thetaStart ?? 0;
      const thetaLength = spec.thetaLength ?? Math.PI;
      return new THREE.SphereGeometry(r, segs, Math.max(6, Math.round(segs * 0.65)), phiStart, phiLength, thetaStart, thetaLength);
    }

    case 'dome': {
      // Sculptural upper hemisphere cupola (base sits at local Y = 0, apex at Y = +radius)
      const r = Math.max(0.05, spec.radius ?? 2.5);
      const segs = THREE.MathUtils.clamp(Math.round(spec.segments ?? 36), 10, 96);
      const arc = THREE.MathUtils.clamp(spec.thetaLength ?? Math.PI * 0.5, 0.15, Math.PI);
      return new THREE.SphereGeometry(r, segs, Math.max(8, Math.round(segs * 0.5)), 0, Math.PI * 2, 0, arc);
    }

    case 'cylinder': {
      const rTop = Math.max(0, spec.radiusTop ?? spec.radius ?? 0.5);
      const rBot = Math.max(0, spec.radiusBottom ?? spec.radius ?? 0.5);
      const h = Math.max(0.01, spec.height ?? size?.[1] ?? 2);
      const segs = THREE.MathUtils.clamp(Math.round(spec.radialSegments ?? spec.segments ?? 32), 3, 96);
      return new THREE.CylinderGeometry(rTop, rBot, h, segs, 1, Boolean(spec.openEnded));
    }

    case 'cone': {
      const r = Math.max(0.01, spec.radius ?? 0.6);
      const h = Math.max(0.01, spec.height ?? size?.[1] ?? 1.6);
      const segs = THREE.MathUtils.clamp(Math.round(spec.radialSegments ?? spec.segments ?? 32), 3, 96);
      return new THREE.ConeGeometry(r, h, segs, 1, Boolean(spec.openEnded));
    }

    case 'torus': {
      const r = Math.max(0.05, spec.radius ?? 2.0);
      const tube = Math.max(0.01, spec.tube ?? 0.25);
      const rSegs = THREE.MathUtils.clamp(Math.round(spec.radialSegments ?? 18), 6, 48);
      const tSegs = THREE.MathUtils.clamp(Math.round(spec.tubularSegments ?? spec.segments ?? 48), 12, 128);
      const arc = spec.arc ?? Math.PI * 2;
      const geo = new THREE.TorusGeometry(r, tube, rSegs, tSegs, arc);
      // Orient flat in horizontal XZ plane by default (natural for habitat rings & halos!)
      if (spec.vertical !== true) geo.rotateX(Math.PI / 2);
      return geo;
    }

    case 'capsule': {
      const r = Math.max(0.02, spec.radius ?? 0.5);
      const len = Math.max(0.01, spec.length ?? spec.height ?? 1.4);
      const capSegs = THREE.MathUtils.clamp(Math.round(spec.capSegments ?? 10), 4, 32);
      const radSegs = THREE.MathUtils.clamp(Math.round(spec.radialSegments ?? spec.segments ?? 24), 8, 64);
      return new THREE.CapsuleGeometry(r, len, capSegs, radSegs);
    }

    case 'ring': {
      // Solid extruded flat circular disc or hollow ring deck lying in the horizontal XZ plane!
      const outerR = Math.max(0.05, spec.outerRadius ?? spec.radius ?? 3.0);
      const innerR = THREE.MathUtils.clamp(spec.innerRadius ?? 0, 0, outerR - 0.02);
      const thickness = Math.max(0.02, spec.thickness ?? spec.height ?? 0.25);
      const segs = THREE.MathUtils.clamp(Math.round(spec.segments ?? 48), 12, 128);
      const shape2d = new THREE.Shape();
      shape2d.absarc(0, 0, outerR, 0, Math.PI * 2, false);
      if (innerR > 0.01) {
        const hole = new THREE.Path();
        hole.absarc(0, 0, innerR, 0, Math.PI * 2, true);
        shape2d.holes.push(hole);
      }
      const geo = new THREE.ExtrudeGeometry(shape2d, {
        depth: thickness,
        bevelEnabled: Boolean(spec.bevel),
        bevelThickness: spec.bevel ? Math.min(0.06, thickness * 0.2) : 0,
        bevelSize: spec.bevel ? Math.min(0.06, thickness * 0.2) : 0,
        bevelSegments: 2,
        curveSegments: segs,
      });
      // Extrude builds along +Z; rotate so deck lies flat in XZ centered vertically at Y = 0
      geo.rotateX(-Math.PI / 2);
      geo.translate(0, -thickness * 0.5, 0);
      return geo;
    }

    case 'tube': {
      const rawPts = Array.isArray(spec.points) && spec.points.length >= 2
        ? spec.points
        : [[0, 0, 0], [0, 2, 0], [1.5, 3.5, 0]];
      const pts = rawPts.map((p) => new THREE.Vector3(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0));
      const curve = new THREE.CatmullRomCurve3(pts, Boolean(spec.closed));
      const tubSegs = THREE.MathUtils.clamp(Math.round(spec.tubularSegments ?? spec.segments ?? Math.max(24, pts.length * 10)), 8, 160);
      const r = Math.max(0.01, spec.radius ?? spec.tube ?? 0.14);
      const rSegs = THREE.MathUtils.clamp(Math.round(spec.radialSegments ?? 14), 5, 32);
      return new THREE.TubeGeometry(curve, tubSegs, r, rSegs, Boolean(spec.closed));
    }

    case 'wedge': {
      // Solid walkable triangular ramp/wedge: base sits in XZ, slopes UP from -Z (height 0) to +Z (height h)
      const w = Math.max(0.05, spec.width ?? size?.[0] ?? 2.0);
      const h = Math.max(0.05, spec.height ?? size?.[1] ?? 1.2);
      const d = Math.max(0.05, spec.depth ?? size?.[2] ?? 3.0);
      const tri = new THREE.Shape();
      tri.moveTo(-d * 0.5, 0);
      tri.lineTo(d * 0.5, 0);
      tri.lineTo(d * 0.5, h);
      tri.closePath();
      const geo = new THREE.ExtrudeGeometry(tri, { depth: w, bevelEnabled: false });
      // Center along X (extrusion axis -> rotateY so slope rises along +Z!)
      geo.translate(0, -h * 0.5, -w * 0.5);
      geo.rotateY(-Math.PI / 2);
      return geo;
    }

    case 'arch': {
      // Architectural curved arch standing upright in XY plane
      const r = Math.max(0.1, spec.radius ?? 2.5);
      const tube = Math.max(0.02, spec.tube ?? 0.22);
      const rSegs = THREE.MathUtils.clamp(Math.round(spec.radialSegments ?? 14), 6, 36);
      const tSegs = THREE.MathUtils.clamp(Math.round(spec.tubularSegments ?? spec.segments ?? 36), 10, 96);
      const arc = THREE.MathUtils.clamp(spec.arc ?? Math.PI, 0.2, Math.PI * 2);
      return new THREE.TorusGeometry(r, tube, rSegs, tSegs, arc);
    }

    case 'plane': {
      const w = Math.max(0.02, spec.width ?? size?.[0] ?? 2);
      const h = Math.max(0.02, spec.height ?? size?.[1] ?? 2);
      const geo = new THREE.PlaneGeometry(w, h);
      if (spec.horizontal) geo.rotateX(-Math.PI / 2);
      return geo;
    }

    default:
      throw new Error(`Unsupported primitive shape "${shape}". Supported: ${PRIMITIVE_SHAPES.join(', ')}`);
  }
}

function buildStaticTrimesh(root, world) {
  if (!world) return { body: null, collider: null };
  // Update ancestor AND descendant world matrices so child primitives inside a
  // newly-created group bake their Rapier trimesh at the true world position!
  root.updateWorldMatrix(true, true);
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
    if (!obj.isMesh || !obj.geometry) return;
    const pos = obj.geometry.attributes?.position;
    if (!pos || pos.count < 3) return;
    const mat = obj.matrixWorld;
    const verts = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i += 1) {
      vA.fromBufferAttribute(pos, i).applyMatrix4(mat);
      verts[i * 3] = vA.x;
      verts[i * 3 + 1] = vA.y;
      verts[i * 3 + 2] = vA.z;
    }
    const idxAttr = obj.geometry.index;
    const triIndices = [];
    const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(pos.count / 3);
    for (let t = 0; t < triCount; t += 1) {
      const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
      const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
      vA.set(verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]);
      vB.set(verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]);
      vC.set(verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]);
      ab.subVectors(vB, vA);
      ac.subVectors(vC, vA);
      cross.crossVectors(ab, ac);
      if (cross.lengthSq() > 1e-10) {
        triIndices.push(i0 + vertexOffset, i1 + vertexOffset, i2 + vertexOffset);
      }
    }
    if (triIndices.length) {
      vertChunks.push(verts);
      indexChunks.push(new Uint32Array(triIndices));
      vertexOffset += pos.count;
    }
  });

  if (!indexChunks.length) return { body: null, collider: null };
  const totalVerts = vertChunks.reduce((s, a) => s + a.length, 0);
  const totalIdx = indexChunks.reduce((s, a) => s + a.length, 0);
  const allVerts = new Float32Array(totalVerts);
  const allIdx = new Uint32Array(totalIdx);
  let vo = 0, io = 0;
  for (const a of vertChunks) { allVerts.set(a, vo); vo += a.length; }
  for (const a of indexChunks) { allIdx.set(a, io); io += a.length; }

  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const collider = world.createCollider(RAPIER.ColliderDesc.trimesh(allVerts, allIdx), body);
  return { body, collider };
}

function applyTransform(obj, spec = {}) {
  if (Array.isArray(spec.position) && spec.position.length === 3) {
    obj.position.set(spec.position[0], spec.position[1], spec.position[2]);
  }
  if (Array.isArray(spec.rotationDeg) && spec.rotationDeg.length === 3) {
    obj.rotation.set(
      THREE.MathUtils.degToRad(spec.rotationDeg[0]),
      THREE.MathUtils.degToRad(spec.rotationDeg[1]),
      THREE.MathUtils.degToRad(spec.rotationDeg[2]),
    );
  } else if (Array.isArray(spec.rotation) && spec.rotation.length === 3) {
    obj.rotation.set(spec.rotation[0], spec.rotation[1], spec.rotation[2]);
  }
  if (Array.isArray(spec.scale) && spec.scale.length === 3) {
    obj.scale.set(spec.scale[0], spec.scale[1], spec.scale[2]);
  } else if (typeof spec.scale === 'number') {
    obj.scale.setScalar(spec.scale);
  }
}

export class PrimitiveBuilder {
  constructor({ scene, player = null, onMesh = null }) {
    this.scene = scene;
    this.player = player;
    this.onMesh = onMesh;
    this.root = new THREE.Group();
    this.root.name = 'WebMCPPrimitives';
    this.scene.add(this.root);

    this.items = new Map();  // id -> record
    this.groups = new Map(); // id -> groupRecord
    this._nextPrimId = 1;
    this._nextGroupId = 1;
    this._elapsed = 0;
  }

  _world() {
    return this.player?.world ?? null;
  }

  async _applyMaterial(mat, opts = {}, shape = 'box') {
    const m = opts.material && typeof opts.material === 'object' ? { ...opts, ...opts.material } : opts;
    if (typeof m.color === 'string' || typeof m.color === 'number') mat.color.set(m.color);
    else if (typeof m.tint === 'string') mat.color.set(m.tint);
    if (typeof m.roughness === 'number') mat.roughness = THREE.MathUtils.clamp(m.roughness, 0, 1);
    if (typeof m.metalness === 'number') mat.metalness = THREE.MathUtils.clamp(m.metalness, 0, 1);
    if (typeof m.emissive === 'string' || typeof m.emissive === 'number') mat.emissive.set(m.emissive);
    if (typeof m.emissiveIntensity === 'number') {
      mat.emissiveIntensity = THREE.MathUtils.clamp(m.emissiveIntensity, 0, 8);
      if (mat.emissive.getHex() === 0 && mat.emissiveIntensity > 0) {
        mat.emissive.copy(mat.color);
      }
    }
    const alpha = m.opacity ?? m.alpha;
    if (typeof alpha === 'number') {
      mat.opacity = THREE.MathUtils.clamp(alpha, 0, 1);
      mat.transparent = mat.opacity < 0.995;
      mat.depthWrite = !mat.transparent;
    }
    if (typeof m.wireframe === 'boolean') mat.wireframe = m.wireframe;
    if (typeof m.doubleSide === 'boolean') {
      mat.side = m.doubleSide ? THREE.DoubleSide : THREE.FrontSide;
    } else if (shape === 'dome' || shape === 'plane' || mat.transparent) {
      mat.side = THREE.DoubleSide;
    }
    if (typeof m.textureUrl === 'string' && m.textureUrl) {
      const img = await loadImageFromUrl(m.textureUrl);
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(m.repeatX ?? 1, m.repeatY ?? 1);
      tex.needsUpdate = true;
      mat.map?.dispose?.();
      mat.map = tex;
    } else if (m.textureUrl === null && mat.map) {
      mat.map.dispose();
      mat.map = null;
    }
    mat.needsUpdate = true;
  }

  _rebuildCollider(rec) {
    const world = this._world();
    if (rec.body && world) {
      try { world.removeRigidBody(rec.body); } catch { /* ignore */ }
      rec.body = null;
      rec.collider = null;
    }
    const parentRec = rec.parentId ? this.groups.get(rec.parentId) : null;
    const animated = Boolean(rec.spin || rec.bob || parentRec?.spin || parentRec?.bob);
    const parentVisible = parentRec ? parentRec.object.visible : true;
    if (rec.collidable && !animated && rec.mesh.visible && parentVisible && world) {
      const built = buildStaticTrimesh(rec.mesh, world);
      rec.body = built.body;
      rec.collider = built.collider;
    }
  }

  _syncLight(rec, lightSpec) {
    if (lightSpec === undefined) return;
    if (lightSpec === null || lightSpec === false) {
      if (rec.light) {
        rec.light.removeFromParent();
        rec.light.dispose?.();
        rec.light = null;
        rec.lightSpec = null;
      }
      return;
    }
    const cfg = typeof lightSpec === 'object' ? lightSpec : {};
    const col = cfg.color ?? `#${rec.mesh.material.color.getHexString()}`;
    const intensity = THREE.MathUtils.clamp(cfg.intensity ?? 4.0, 0, 60);
    const distance = THREE.MathUtils.clamp(cfg.distance ?? 18.0, 0.5, 160);
    const decay = THREE.MathUtils.clamp(cfg.decay ?? 2.0, 0, 4);
    if (!rec.light) {
      rec.light = new THREE.PointLight(col, intensity, distance, decay);
      rec.mesh.add(rec.light);
    } else {
      rec.light.color.set(col);
      rec.light.intensity = intensity;
      rec.light.distance = distance;
      rec.light.decay = decay;
    }
    rec.lightSpec = { color: `#${rec.light.color.getHexString()}`, intensity, distance, decay };
  }

  _syncHoverText(targetRec, { hoverText, hoverTextColor, hoverTextHeight } = {}) {
    if (hoverText === undefined && hoverTextColor === undefined && hoverTextHeight === undefined) return;
    const nextText = hoverText !== undefined ? hoverText : targetRec.hoverText;
    const nextColor = hoverTextColor !== undefined ? hoverTextColor : (targetRec.hoverTextColor || '#f0f7ff');
    const nextHeight = hoverTextHeight !== undefined ? hoverTextHeight : targetRec.hoverTextHeight;

    if (targetRec.labelSprite) {
      targetRec.labelSprite.removeFromParent();
      targetRec.labelSprite.userData.disposeLabel?.();
      targetRec.labelSprite = null;
    }
    targetRec.hoverText = nextText ? String(nextText) : null;
    targetRec.hoverTextColor = nextColor;
    targetRec.hoverTextHeight = nextHeight ?? null;

    if (!targetRec.hoverText) return;
    const host = targetRec.mesh || targetRec.object;
    const sprite = createFloatingLabelSprite(targetRec.hoverText, { color: nextColor });
    if (!sprite) return;
    let yOffset = nextHeight;
    if (typeof yOffset !== 'number') {
      if (targetRec.mesh?.geometry) {
        targetRec.mesh.geometry.computeBoundingBox();
        const bb = targetRec.mesh.geometry.boundingBox;
        yOffset = (bb ? bb.max.y : 0.6) + 0.55;
      } else {
        yOffset = 2.2;
      }
    }
    sprite.position.set(0, yOffset, 0);
    host.add(sprite);
    targetRec.labelSprite = sprite;
  }

  createGroup({
    name = null, position = [0, 0, 0], rotation = null, rotationDeg = null, scale = null,
    spin = null, bob = null, hoverText = null, hoverTextColor = null, hoverTextHeight = null,
  } = {}) {
    const id = `group-${this._nextGroupId++}`;
    const object = new THREE.Group();
    object.name = name || id;
    applyTransform(object, { position, rotation, rotationDeg, scale });
    this.root.add(object);
    const rec = {
      id,
      name: object.name,
      object,
      baseY: object.position.y,
      spin: Array.isArray(spin) && spin.length === 3 ? [...spin] : null,
      bob: bob && typeof bob === 'object' ? { amplitude: bob.amplitude ?? 0.25, speed: bob.speed ?? 1.2 } : null,
      childIds: [],
      hoverText: null,
      hoverTextColor: null,
      hoverTextHeight: null,
      labelSprite: null,
    };
    this._syncHoverText(rec, { hoverText, hoverTextColor, hoverTextHeight });
    this.groups.set(id, rec);
    return rec;
  }

  async createPrimitive(spec = {}) {
    const shape = String(spec.shape || 'box').toLowerCase();
    const geometry = buildGeometry(spec);
    const material = new THREE.MeshStandardMaterial({
      color: 0xdce6ee,
      roughness: 0.42,
      metalness: 0.25,
    });
    await this._applyMaterial(material, spec, shape);

    const mesh = new THREE.Mesh(geometry, material);
    const id = `prim-${this._nextPrimId++}`;
    mesh.name = spec.name || `${shape}-${id}`;
    mesh.castShadow = false;
    mesh.receiveShadow = false;

    const parentRec = spec.parentId ? this.groups.get(spec.parentId) : null;
    const parentObj = parentRec ? parentRec.object : this.root;
    applyTransform(mesh, spec);
    parentObj.add(mesh);
    this.onMesh?.(mesh);

    const rec = {
      id,
      shape,
      name: mesh.name,
      parentId: parentRec?.id ?? null,
      mesh,
      spec: { ...spec, shape },
      baseY: mesh.position.y,
      collidable: spec.collidable !== false && !material.transparent,
      spin: Array.isArray(spec.spin) && spec.spin.length === 3 ? [...spec.spin] : null,
      bob: spec.bob && typeof spec.bob === 'object' ? { amplitude: spec.bob.amplitude ?? 0.2, speed: spec.bob.speed ?? 1.4 } : null,
      light: null,
      lightSpec: null,
      hoverText: null,
      hoverTextColor: null,
      hoverTextHeight: null,
      labelSprite: null,
      body: null,
      collider: null,
    };
    this._syncLight(rec, spec.light);
    this._syncHoverText(rec, spec);
    if (parentRec) parentRec.childIds.push(id);
    this.items.set(id, rec);
    this._rebuildCollider(rec);
    return this.serializePrimitive(rec);
  }

  async createBatch({
    name = null,
    origin = [0, 0, 0],
    rotation = null,
    rotationDeg = null,
    scale = null,
    spin = null,
    bob = null,
    hoverText = null,
    hoverTextColor = null,
    hoverTextHeight = null,
    items = [],
  } = {}) {
    const groupRec = this.createGroup({
      name: name || 'assembly', position: origin, rotation, rotationDeg, scale, spin, bob,
      hoverText, hoverTextColor, hoverTextHeight,
    });
    const created = [];
    for (const item of items) {
      const childSpec = {
        ...item,
        parentId: groupRec.id,
        // If parent group is animated (spinning/bobbing), keep children visual-only so static colliders don't lag behind
        collidable: (groupRec.spin || groupRec.bob) ? false : item.collidable,
      };
      created.push(await this.createPrimitive(childSpec));
    }
    return {
      group: this.serializeGroup(groupRec),
      primitives: created,
    };
  }

  async updateObject(id, patch = {}) {
    const action = patch.action ?? 'update';
    if (action === 'clear_all') {
      this.clear();
      return { cleared: true, ...this.list() };
    }

    const rec = this.items.get(id);
    if (rec) {
      if (action === 'delete') {
        this.removePrimitive(id);
        return { deleted: id, ...this.list() };
      }
      if (action === 'clone') {
        const cloneMat = rec.mesh.material.clone();
        const cloneMesh = new THREE.Mesh(rec.mesh.geometry.clone(), cloneMat);
        const newId = `prim-${this._nextPrimId++}`;
        cloneMesh.name = patch.name || `${rec.name}-copy`;
        cloneMesh.position.copy(rec.mesh.position);
        cloneMesh.rotation.copy(rec.mesh.rotation);
        cloneMesh.scale.copy(rec.mesh.scale);
        applyTransform(cloneMesh, patch);
        await this._applyMaterial(cloneMat, patch, rec.shape);
        (rec.mesh.parent || this.root).add(cloneMesh);
        this.onMesh?.(cloneMesh);
        const cloneRec = {
          id: newId,
          shape: rec.shape,
          name: cloneMesh.name,
          parentId: rec.parentId,
          mesh: cloneMesh,
          baseY: cloneMesh.position.y,
          collidable: patch.collidable ?? rec.collidable,
          spin: patch.spin ?? (rec.spin ? [...rec.spin] : null),
          bob: patch.bob ?? (rec.bob ? { ...rec.bob } : null),
          body: null,
          collider: null,
        };
        if (rec.parentId && this.groups.has(rec.parentId)) {
          this.groups.get(rec.parentId).childIds.push(newId);
        }
        this.items.set(newId, cloneRec);
        this._rebuildCollider(cloneRec);
        return this.serializePrimitive(cloneRec);
      }

      applyTransform(rec.mesh, patch);
      if (Array.isArray(patch.position)) rec.baseY = rec.mesh.position.y;
      if (typeof patch.visible === 'boolean') rec.mesh.visible = patch.visible;
      if (typeof patch.collidable === 'boolean') rec.collidable = patch.collidable;
      if (patch.spin === null) rec.spin = null;
      else if (Array.isArray(patch.spin) && patch.spin.length === 3) rec.spin = [...patch.spin];
      if (patch.bob === null) rec.bob = null;
      else if (patch.bob && typeof patch.bob === 'object') {
        rec.bob = { amplitude: patch.bob.amplitude ?? 0.2, speed: patch.bob.speed ?? 1.4 };
      }
      await this._applyMaterial(rec.mesh.material, patch, rec.shape);
      this._syncLight(rec, patch.light);
      this._syncHoverText(rec, patch);
      this._rebuildCollider(rec);
      return this.serializePrimitive(rec);
    }

    const grp = this.groups.get(id);
    if (grp) {
      if (action === 'delete') {
        this.removeGroup(id);
        return { deleted: id, ...this.list() };
      }
      if (action === 'clone') {
        const clonedGroup = this.createGroup({
          name: patch.name || `${grp.name}-copy`,
          position: Array.isArray(patch.position) ? patch.position : grp.object.position.toArray(),
          rotation: Array.isArray(patch.rotation) ? patch.rotation : [grp.object.rotation.x, grp.object.rotation.y, grp.object.rotation.z],
          rotationDeg: Array.isArray(patch.rotationDeg) ? patch.rotationDeg : null,
          scale: patch.scale ?? grp.object.scale.toArray(),
          spin: patch.spin !== undefined ? patch.spin : (grp.spin ? [...grp.spin] : null),
          bob: patch.bob !== undefined ? patch.bob : (grp.bob ? { ...grp.bob } : null),
        });
        const clonedChildren = [];
        for (const cid of grp.childIds) {
          const child = this.items.get(cid);
          if (!child) continue;
          const cloneMat = child.mesh.material.clone();
          const cloneMesh = new THREE.Mesh(child.mesh.geometry.clone(), cloneMat);
          const newId = `prim-${this._nextPrimId++}`;
          cloneMesh.name = `${child.name}-copy`;
          cloneMesh.position.copy(child.mesh.position);
          cloneMesh.rotation.copy(child.mesh.rotation);
          cloneMesh.scale.copy(child.mesh.scale);
          cloneMesh.visible = child.mesh.visible;
          clonedGroup.object.add(cloneMesh);
          this.onMesh?.(cloneMesh);
          const cloneRec = {
            id: newId,
            shape: child.shape,
            name: cloneMesh.name,
            parentId: clonedGroup.id,
            mesh: cloneMesh,
            baseY: cloneMesh.position.y,
            collidable: child.collidable,
            spin: child.spin ? [...child.spin] : null,
            bob: child.bob ? { ...child.bob } : null,
            body: null,
            collider: null,
          };
          clonedGroup.childIds.push(newId);
          this.items.set(newId, cloneRec);
          this._rebuildCollider(cloneRec);
          clonedChildren.push(this.serializePrimitive(cloneRec));
        }
        return { group: this.serializeGroup(clonedGroup), primitives: clonedChildren };
      }
      applyTransform(grp.object, patch);
      if (Array.isArray(patch.position)) grp.baseY = grp.object.position.y;
      if (typeof patch.visible === 'boolean') grp.object.visible = patch.visible;
      if (patch.spin === null) grp.spin = null;
      else if (Array.isArray(patch.spin) && patch.spin.length === 3) grp.spin = [...patch.spin];
      if (patch.bob === null) grp.bob = null;
      else if (patch.bob && typeof patch.bob === 'object') {
        grp.bob = { amplitude: patch.bob.amplitude ?? 0.25, speed: patch.bob.speed ?? 1.2 };
      }
      this._syncHoverText(grp, patch);
      // Re-sync static colliders for every child primitive after moving/rotating the group!
      for (const cid of grp.childIds) {
        const child = this.items.get(cid);
        if (child) this._rebuildCollider(child);
      }
      return this.serializeGroup(grp);
    }

    return null;
  }

  removePrimitive(id) {
    const rec = this.items.get(id);
    if (!rec) return false;
    const world = this._world();
    if (rec.body && world) {
      try { world.removeRigidBody(rec.body); } catch { /* ignore */ }
    }
    if (rec.light) {
      rec.light.removeFromParent();
      rec.light.dispose?.();
    }
    if (rec.labelSprite) {
      rec.labelSprite.removeFromParent();
      rec.labelSprite.userData.disposeLabel?.();
    }
    rec.mesh.removeFromParent();
    rec.mesh.geometry?.dispose?.();
    rec.mesh.material?.map?.dispose?.();
    rec.mesh.material?.dispose?.();
    if (rec.parentId && this.groups.has(rec.parentId)) {
      const g = this.groups.get(rec.parentId);
      g.childIds = g.childIds.filter((c) => c !== id);
    }
    this.items.delete(id);
    return true;
  }

  removeGroup(id) {
    const grp = this.groups.get(id);
    if (!grp) return false;
    for (const cid of [...grp.childIds]) this.removePrimitive(cid);
    if (grp.labelSprite) {
      grp.labelSprite.removeFromParent();
      grp.labelSprite.userData.disposeLabel?.();
    }
    grp.object.removeFromParent();
    this.groups.delete(id);
    return true;
  }

  clear() {
    for (const id of [...this.items.keys()]) this.removePrimitive(id);
    for (const id of [...this.groups.keys()]) this.removeGroup(id);
  }

  update(dt) {
    const step = Math.min(dt || 0, 0.1);
    this._elapsed += step;
    for (const grp of this.groups.values()) {
      if (grp.spin) {
        grp.object.rotation.x += grp.spin[0] * step;
        grp.object.rotation.y += grp.spin[1] * step;
        grp.object.rotation.z += grp.spin[2] * step;
      }
      if (grp.bob) {
        grp.object.position.y = grp.baseY + Math.sin(this._elapsed * grp.bob.speed) * grp.bob.amplitude;
      }
    }
    for (const rec of this.items.values()) {
      if (rec.spin) {
        rec.mesh.rotation.x += rec.spin[0] * step;
        rec.mesh.rotation.y += rec.spin[1] * step;
        rec.mesh.rotation.z += rec.spin[2] * step;
      }
      if (rec.bob) {
        rec.mesh.position.y = rec.baseY + Math.sin(this._elapsed * rec.bob.speed) * rec.bob.amplitude;
      }
    }
  }

  serializePrimitive(rec) {
    const wp = new THREE.Vector3();
    rec.mesh.updateWorldMatrix(true, false);
    rec.mesh.getWorldPosition(wp);
    const mat = rec.mesh.material;
    return {
      id: rec.id,
      kind: 'primitive',
      shape: rec.shape,
      name: rec.name,
      parentId: rec.parentId,
      position: rec.mesh.position.toArray().map((n) => Number(n.toFixed(3))),
      worldPosition: wp.toArray().map((n) => Number(n.toFixed(3))),
      rotation: [rec.mesh.rotation.x, rec.mesh.rotation.y, rec.mesh.rotation.z].map((n) => Number(n.toFixed(3))),
      scale: rec.mesh.scale.toArray().map((n) => Number(n.toFixed(3))),
      color: `#${mat.color.getHexString()}`,
      roughness: Number(mat.roughness.toFixed(3)),
      metalness: Number(mat.metalness.toFixed(3)),
      opacity: Number(mat.opacity.toFixed(3)),
      emissive: mat.emissiveIntensity > 0 ? `#${mat.emissive.getHexString()}` : null,
      emissiveIntensity: Number(mat.emissiveIntensity.toFixed(3)),
      light: rec.lightSpec ?? null,
      hoverText: rec.hoverText ?? null,
      collidable: Boolean(rec.collider),
      visible: rec.mesh.visible,
    };
  }

  serializeGroup(grp) {
    return {
      id: grp.id,
      kind: 'group',
      name: grp.name,
      position: grp.object.position.toArray().map((n) => Number(n.toFixed(3))),
      rotation: [grp.object.rotation.x, grp.object.rotation.y, grp.object.rotation.z].map((n) => Number(n.toFixed(3))),
      scale: grp.object.scale.toArray().map((n) => Number(n.toFixed(3))),
      hoverText: grp.hoverText ?? null,
      childCount: grp.childIds.length,
      childIds: [...grp.childIds],
      visible: grp.object.visible,
    };
  }

  getWorldBounds(id) {
    const rec = this.items.get(id);
    const grp = this.groups.get(id);
    const obj = rec?.mesh || grp?.object;
    if (!obj) return null;
    obj.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) {
      const wp = new THREE.Vector3();
      obj.getWorldPosition(wp);
      return { center: wp.toArray(), radius: 1.0 };
    }
    const center = new THREE.Vector3();
    const sphere = new THREE.Sphere();
    box.getCenter(center);
    box.getBoundingSphere(sphere);
    return {
      center: center.toArray(),
      radius: Math.max(0.5, sphere.radius),
      min: box.min.toArray(),
      max: box.max.toArray(),
    };
  }

  exportState() {
    const groups = [...this.groups.values()].map((g) => ({
      id: g.id,
      name: g.name,
      position: g.object.position.toArray(),
      rotation: [g.object.rotation.x, g.object.rotation.y, g.object.rotation.z],
      scale: g.object.scale.toArray(),
      spin: g.spin ? [...g.spin] : null,
      bob: g.bob ? { ...g.bob } : null,
      hoverText: g.hoverText ?? null,
      hoverTextColor: g.hoverTextColor ?? null,
      hoverTextHeight: g.hoverTextHeight ?? null,
    }));
    const primitives = [...this.items.values()].map((r) => {
      const mat = r.mesh.material;
      return {
        ...(r.spec ?? {}),
        shape: r.shape,
        name: r.name,
        parentId: r.parentId,
        position: r.mesh.position.toArray(),
        rotation: [r.mesh.rotation.x, r.mesh.rotation.y, r.mesh.rotation.z],
        rotationDeg: undefined,
        scale: r.mesh.scale.toArray(),
        color: `#${mat.color.getHexString()}`,
        roughness: mat.roughness,
        metalness: mat.metalness,
        opacity: mat.opacity,
        emissive: mat.emissiveIntensity > 0 ? `#${mat.emissive.getHexString()}` : undefined,
        emissiveIntensity: mat.emissiveIntensity,
        wireframe: mat.wireframe,
        doubleSide: mat.side === THREE.DoubleSide,
        collidable: r.collidable,
        spin: r.spin ? [...r.spin] : null,
        bob: r.bob ? { ...r.bob } : null,
        light: r.lightSpec ? { ...r.lightSpec } : null,
        hoverText: r.hoverText ?? null,
        hoverTextColor: r.hoverTextColor ?? null,
        hoverTextHeight: r.hoverTextHeight ?? null,
      };
    });
    return { groups, primitives };
  }

  async importState(data) {
    if (!data || typeof data !== 'object') return;
    this.clear();
    const idMap = new Map();
    for (const g of (data.groups ?? [])) {
      const created = this.createGroup(g);
      if (g.id) idMap.set(g.id, created.id);
    }
    for (const p of (data.primitives ?? [])) {
      const mappedParent = p.parentId ? (idMap.get(p.parentId) ?? null) : null;
      await this.createPrimitive({ ...p, parentId: mappedParent });
    }
  }

  list() {
    return {
      primitives: [...this.items.values()].map((r) => this.serializePrimitive(r)),
      groups: [...this.groups.values()].map((g) => this.serializeGroup(g)),
    };
  }

  meshes() {
    return [...this.items.values()].map((r) => r.mesh);
  }
}
