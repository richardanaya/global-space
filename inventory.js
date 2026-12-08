// inventory.js — Headless WebMCP-served world-object inventory with on-demand
// centered 3D orbitable item preview overlay dialog.
//
// No persistent inventory UI or menu button: all inventory discovery, placement,
// management, and preview triggering are served via WebMCP tools (`inventory_list`,
// `inventory_preview`, `inventory_place`, `inventory_add`, `inventory_remove`).

import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export const DEFAULT_INVENTORY_ITEMS = [
  {
    id: 'science_platform',
    name: 'Science Platform',
    category: 'Architecture',
    url: './models/atomic_science_platform.glb',
    collidable: true,
    defaultScale: 1,
    defaultDropDistance: 12,
    yOffset: 0,
    description: 'Walkable Atomic-Age coastal science pavilion with stairs and holographic core.',
  },
  {
    id: 'palm_tall',
    name: 'Tall Beach Palm',
    category: 'Nature',
    url: './models/palm_tall.glb',
    collidable: false,
    defaultScale: 1,
    defaultDropDistance: 5.5,
    yOffset: 0,
    description: 'Upright tropical coastal palm tree.',
  },
  {
    id: 'palm_leaning',
    name: 'Leaning Beach Palm',
    category: 'Nature',
    url: './models/palm_leaning.glb',
    collidable: false,
    defaultScale: 1,
    defaultDropDistance: 5.5,
    yOffset: 0,
    description: 'Sweeping ocean-breeze leaning palm tree.',
  },
];

function sampleTerrainHeightAt(terrain, x, z) {
  if (!terrain?.heightMap || !terrain?.samples) return 0;
  const half = terrain.regionSize / 2;
  const maxIdx = terrain.samples - 1;
  const fx = THREE.MathUtils.clamp(((x + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const fz = THREE.MathUtils.clamp(((z + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const x0 = Math.floor(fx), z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1), z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0, tz = fz - z0;
  const hm = terrain.heightMap, s = terrain.samples;
  const a = hm[z0 * s + x0], b = hm[z0 * s + x1];
  const c = hm[z1 * s + x0], d = hm[z1 * s + x1];
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), tz);
}

export class InventoryManager {
  constructor({
    scene,
    terrain,
    player,
    avatar,
    worldModels,
    items = DEFAULT_INVENTORY_ITEMS,
  } = {}) {
    this.mainScene = scene;
    this.terrain = terrain;
    this.player = player;
    this.avatar = avatar;
    this.worldModels = worldModels;
    this.items = items.map((it) => ({ ...it }));

    // On-demand centered 3D orbitable preview dialog state (lazy-initialized)
    this._previewOpen = false;
    this._previewItem = null;
    this._previewToken = 0;
    this._previewRenderer = null;
    this._previewLoader = new GLTFLoader();
    this._previewGltfCache = new Map(); // isolated from main WebGPURenderer context!
    this._previewScene = null;
    this._previewCamera = null;
    this._previewControls = null;
    this._previewModel = null;
    this._previewAnimParts = [];
    this._previewRaf = 0;
    this._previewLastTime = 0;
    this._previewElapsed = 0;
    this._previewAutoRotate = true;
    this._savedInputEnabled = null;
    this._overlayEl = null;
    this._stageEl = null;
    this._titleEl = null;
    this._metaEl = null;
    this._descEl = null;
    this._statusEl = null;
  }

  get previewState() {
    return {
      open: this._previewOpen,
      item: this._previewItem ? {
        id: this._previewItem.id,
        name: this._previewItem.name,
        category: this._previewItem.category,
        url: this._previewItem.url,
      } : null,
    };
  }

  listItems() {
    return this.items.map((it) => ({
      id: it.id,
      name: it.name,
      category: it.category,
      url: typeof it.url === 'string' && it.url.startsWith('data:')
        ? `${it.url.slice(0, 36)}… (${(it.url.length / 1024).toFixed(1)} KB inline GLB)`
        : it.url,
      collidable: Boolean(it.collidable),
      defaultScale: it.defaultScale ?? 1,
      description: it.description ?? '',
    }));
  }

  getItem(idOrName) {
    if (!idOrName) return null;
    const key = String(idOrName).trim().toLowerCase();
    return this.items.find((it) =>
      it.id.toLowerCase() === key
      || it.name.toLowerCase() === key
      || it.name.toLowerCase().replace(/\s+/g, '_') === key,
    ) ?? null;
  }

  addItem(spec = {}) {
    if (!spec?.url || !spec?.name) {
      throw new Error('Inventory item requires `name` and `url`');
    }
    const baseId = (spec.id || spec.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')) || `item_${this.items.length + 1}`;
    let id = baseId;
    let n = 2;
    while (this.items.some((it) => it.id === id)) id = `${baseId}_${n++}`;
    const item = {
      id,
      name: String(spec.name).trim(),
      category: String(spec.category || 'Custom').trim(),
      url: String(spec.url).trim(),
      vrml: typeof spec.vrml === 'string' && spec.vrml.trim() ? spec.vrml : null,
      groundBase: spec.groundBase !== false,
      centerXZ: Boolean(spec.centerXZ),
      collidable: spec.collidable !== false,
      defaultScale: typeof spec.defaultScale === 'number' ? spec.defaultScale : 1,
      defaultDropDistance: typeof spec.defaultDropDistance === 'number' ? spec.defaultDropDistance : 6,
      yOffset: typeof spec.yOffset === 'number' ? spec.yOffset : 0,
      description: String(spec.description || '').trim(),
    };
    this.items.push(item);
    return item;
  }

  removeItem(idOrName) {
    const item = this.getItem(idOrName);
    if (!item) return null;
    const idx = this.items.indexOf(item);
    if (idx >= 0) this.items.splice(idx, 1);
    if (this._previewItem?.id === item.id) this.closePreview();
    return item.id;
  }

  _defaultDropPosition(item) {
    const dist = item.defaultDropDistance ?? 6;
    const p = this.avatar?.group?.position ?? new THREE.Vector3();
    const yaw = this.player?.yaw ?? 0;
    const x = p.x + Math.cos(yaw) * dist;
    const z = p.z - Math.sin(yaw) * dist;
    const groundY = this.terrain ? sampleTerrainHeightAt(this.terrain, x, z) : p.y;
    const y = this.player?.flying && p.y > groundY + 12
      ? p.y
      : groundY + (item.yOffset ?? 0);
    return [Number(x.toFixed(4)), Number(y.toFixed(4)), Number(z.toFixed(4))];
  }

  async placeItem(idOrName, opts = {}) {
    const item = typeof idOrName === 'object' && idOrName?.url ? idOrName : this.getItem(idOrName);
    if (!item) throw new Error(`Inventory item not found: ${idOrName}`);

    const position = Array.isArray(opts.position) && opts.position.length === 3
      ? [...opts.position]
      : this._defaultDropPosition(item);

    if (opts.snapToGround && this.terrain) {
      position[1] = Number((sampleTerrainHeightAt(this.terrain, position[0], position[2]) + (item.yOffset ?? 0)).toFixed(4));
    }

    const scale = opts.scale ?? item.defaultScale ?? 1;
    const rotation = Array.isArray(opts.rotation) && opts.rotation.length === 3
      ? opts.rotation
      : (!opts.rotationDeg ? [0, typeof opts.yaw === 'number' ? opts.yaw : ((this.player?.yaw ?? 0) + Math.PI * 0.5), 0] : null);

    const rec = await this.worldModels.importModel({
      url: item.url,
      vrml: item.vrml ?? null,
      groundBase: item.groundBase !== false,
      centerXZ: Boolean(item.centerXZ),
      name: opts.name || item.name,
      position,
      rotation,
      rotationDeg: opts.rotationDeg ?? null,
      scale,
      collidable: typeof opts.collidable === 'boolean' ? opts.collidable : item.collidable,
      visible: opts.visible !== false,
    });
    return this.worldModels.serialize(rec);
  }

  // ---- On-Demand Centered 3D Orbitable Preview Overlay Dialog ----

  async _ensurePreviewViewport() {
    if (!this._overlayEl) {
      const backdrop = document.createElement('div');
      backdrop.id = 'inv-preview-backdrop';
      backdrop.className = 'inv-preview-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-hidden', 'true');
      backdrop.innerHTML = `
        <div class="inv-preview-dialog">
          <div class="inv-preview-head">
            <div class="inv-preview-title-wrap">
              <div class="inv-preview-title" id="inv-preview-title">Item Preview</div>
              <div class="inv-preview-meta" id="inv-preview-meta"></div>
            </div>
            <button class="inv-preview-close" type="button" aria-label="Close preview" title="Close (Esc)">×</button>
          </div>
          <div class="inv-preview-stage" id="inv-preview-stage">
            <div class="inv-preview-status" id="inv-preview-status">Loading 3D preview…</div>
          </div>
          <div class="inv-preview-foot">
            <div class="inv-preview-desc" id="inv-preview-desc"></div>
            <div class="inv-preview-actions">
              <span class="inv-preview-hint">Drag to orbit · Scroll to zoom</span>
              <button class="inv-preview-btn inv-preview-btn-primary" type="button" data-act="place">Place in World</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);
      this._overlayEl = backdrop;
      this._stageEl = backdrop.querySelector('#inv-preview-stage');
      this._titleEl = backdrop.querySelector('#inv-preview-title');
      this._metaEl = backdrop.querySelector('#inv-preview-meta');
      this._descEl = backdrop.querySelector('#inv-preview-desc');
      this._statusEl = backdrop.querySelector('#inv-preview-status');

      backdrop.addEventListener('pointerdown', (e) => {
        if (e.target === backdrop) this.closePreview();
      });
      backdrop.querySelector('.inv-preview-close').addEventListener('click', () => this.closePreview());
      backdrop.querySelector('[data-act="place"]').addEventListener('click', async () => {
        const item = this._previewItem;
        if (!item) return;
        await this.placeItem(item);
        this.closePreview();
      });

      this._onPreviewKeyDown = (e) => {
        if (!this._previewOpen) return;
        if (e.code === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.closePreview();
        }
      };
      window.addEventListener('keydown', this._onPreviewKeyDown, true);

      this._onPreviewResize = () => this._resizePreview();
      window.addEventListener('resize', this._onPreviewResize);
    }

    if (!this._previewRenderer) {
      const renderer = new THREE.WebGPURenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
      await renderer.init();
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.AgXToneMapping;
      renderer.toneMappingExposure = 0.92;
      renderer.domElement.className = 'inv-preview-canvas';
      this._stageEl.appendChild(renderer.domElement);

      const pScene = new THREE.Scene();

      // Balanced studio three-point + hemisphere lighting (no cross-context HDR texture sharing)
      const hemi = new THREE.HemisphereLight(0xe4f1ff, 0x35495e, 1.35);
      pScene.add(hemi);
      const key = new THREE.DirectionalLight(0xfff5e2, 2.35);
      key.position.set(7, 11, 8);
      pScene.add(key);
      const fill = new THREE.DirectionalLight(0xa8d4ff, 1.05);
      fill.position.set(-7, 5, 6);
      pScene.add(fill);
      const rim = new THREE.DirectionalLight(0x8ec8ff, 1.15);
      rim.position.set(-6, 7, -9);
      pScene.add(rim);

      const floorRing = new THREE.Mesh(
        new THREE.RingGeometry(0.92, 1.0, 64),
        new THREE.MeshBasicMaterial({ color: 0x9ad0ff, transparent: true, opacity: 0.22, side: THREE.DoubleSide }),
      );
      floorRing.rotation.x = -Math.PI / 2;
      floorRing.name = '__PreviewPedestalRing';
      pScene.add(floorRing);
      this._previewFloorRing = floorRing;

      const pCam = new THREE.PerspectiveCamera(38, 16 / 10, 0.05, 500);
      pCam.position.set(4, 3, 6);

      const pControls = new OrbitControls(pCam, renderer.domElement);
      pControls.enableDamping = true;
      pControls.dampingFactor = 0.08;
      pControls.enablePan = false;
      pControls.autoRotate = true;
      pControls.autoRotateSpeed = 1.4;
      pControls.addEventListener('start', () => {
        pControls.autoRotate = false;
      });
      renderer.domElement.addEventListener('dblclick', () => {
        if (this._previewFramedView) {
          pCam.position.copy(this._previewFramedView.pos);
          pControls.target.copy(this._previewFramedView.target);
          pControls.autoRotate = true;
          pControls.update();
        }
      });

      this._previewRenderer = renderer;
      this._previewScene = pScene;
      this._previewCamera = pCam;
      this._previewControls = pControls;
    }
  }

  _resizePreview() {
    if (!this._previewRenderer || !this._stageEl || !this._previewCamera) return;
    const w = Math.max(240, this._stageEl.clientWidth || 560);
    const h = Math.max(200, this._stageEl.clientHeight || 380);
    this._previewCamera.aspect = w / h;
    this._previewCamera.updateProjectionMatrix();
    this._previewRenderer.setSize(w, h, false);
  }

  _startPreviewLoop() {
    cancelAnimationFrame(this._previewRaf);
    this._previewLastTime = performance.now();
    const tick = (now) => {
      if (!this._previewOpen) return;
      const dt = Math.min((now - this._previewLastTime) / 1000, 0.05);
      this._previewLastTime = now;
      this._previewElapsed += dt;

      // Keep optional holo/beacon parts gently spinning inside the preview too
      for (let i = 0; i < this._previewAnimParts.length; i += 1) {
        const p = this._previewAnimParts[i];
        if (p.kind === 'core') {
          p.node.rotation.y += dt * 0.9;
          p.node.position.y = p.baseY + Math.sin(this._previewElapsed * 2.1) * 0.04;
        } else {
          p.node.rotation.y += dt * (0.55 + i * 0.18);
          p.node.rotation.x += dt * (0.28 + i * 0.12);
        }
      }

      this._previewControls?.update();
      this._previewRenderer?.render(this._previewScene, this._previewCamera);
      this._previewRaf = requestAnimationFrame(tick);
    };
    this._previewRaf = requestAnimationFrame(tick);
  }

  async previewItem(idOrName) {
    const item = typeof idOrName === 'object' && idOrName?.url ? idOrName : this.getItem(idOrName);
    if (!item) throw new Error(`Inventory item not found: ${idOrName}`);

    await this._ensurePreviewViewport();
    const token = ++this._previewToken;
    this._previewItem = item;
    this._previewOpen = true;

    if (this._savedInputEnabled === null && this.player) {
      this._savedInputEnabled = this.player.inputEnabled;
      this.player.setInputEnabled?.(false);
    }

    this._titleEl.textContent = item.name;
    this._metaEl.textContent = `${item.category}${item.collidable ? ' · Solid' : ''} · ${item.id}`;
    this._descEl.textContent = item.description || '';
    this._statusEl.textContent = 'Loading 3D preview…';
    this._statusEl.hidden = false;

    this._overlayEl.classList.add('is-visible');
    this._overlayEl.setAttribute('aria-hidden', 'false');
    this._resizePreview();

    if (this._previewModel) {
      this._previewModel.removeFromParent();
      this._previewModel = null;
      this._previewAnimParts = [];
    }

    let gltfPromise = this._previewGltfCache.get(item.url);
    if (!gltfPromise) {
      gltfPromise = this._previewLoader.loadAsync(item.url).catch((err) => {
        this._previewGltfCache.delete(item.url);
        throw err;
      });
      this._previewGltfCache.set(item.url, gltfPromise);
    }
    const gltf = await gltfPromise;
    if (token !== this._previewToken || !this._previewOpen) return this.previewState;

    const model = gltf.scene.clone(true);
    model.updateMatrixWorld(true);

    // Center X/Z at origin and rest base cleanly at Y = 0
    const box = new THREE.Box3().setFromObject(model);
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);
    model.position.set(-center.x, -box.min.y, -center.z);
    model.updateMatrixWorld(true);

    const animParts = [];
    model.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = false;
        child.receiveShadow = false;
      }
      const nm = child.name || '';
      if (nm.startsWith('Platform_HoloCore') || nm.startsWith('Platform_HoloRing')) {
        animParts.push({ node: child, baseY: child.position.y, kind: nm.includes('Core') ? 'core' : 'ring' });
      }
    });

    this._previewScene.add(model);
    this._previewModel = model;
    this._previewAnimParts = animParts;

    // Frame camera automatically around bounding sphere for any scale model
    const sphere = new THREE.Sphere();
    new THREE.Box3().setFromObject(model).getBoundingSphere(sphere);
    const radius = Math.max(sphere.radius, 0.5);
    const fovRad = THREE.MathUtils.degToRad(this._previewCamera.fov);
    const dist = (radius / Math.sin(fovRad * 0.5)) * 1.18;

    const target = new THREE.Vector3(0, size.y * 0.46, 0);
    const camPos = new THREE.Vector3(dist * 0.68, target.y + dist * 0.34, dist * 0.72);
    this._previewFramedView = { pos: camPos.clone(), target: target.clone() };

    if (this._previewFloorRing) {
      const ringRadius = Math.max(0.8, Math.hypot(size.x, size.z) * 0.48);
      this._previewFloorRing.scale.setScalar(ringRadius);
      this._previewFloorRing.position.y = 0.01;
    }

    this._previewCamera.near = Math.max(0.02, radius * 0.01);
    this._previewCamera.far = Math.max(200, radius * 40);
    this._previewCamera.position.copy(camPos);
    this._previewCamera.updateProjectionMatrix();

    this._previewControls.target.copy(target);
    this._previewControls.minDistance = radius * 0.65;
    this._previewControls.maxDistance = radius * 5.0;
    this._previewControls.autoRotate = true;
    this._previewControls.update();

    this._statusEl.hidden = true;
    this._resizePreview();
    this._startPreviewLoop();
    return this.previewState;
  }

  closePreview() {
    this._previewToken += 1;
    this._previewOpen = false;
    cancelAnimationFrame(this._previewRaf);
    this._previewRaf = 0;
    if (this._overlayEl) {
      this._overlayEl.classList.remove('is-visible');
      this._overlayEl.setAttribute('aria-hidden', 'true');
    }
    if (this._savedInputEnabled !== null && this.player) {
      this.player.setInputEnabled?.(this._savedInputEnabled);
      this._savedInputEnabled = null;
    }
    return this.previewState;
  }
}
