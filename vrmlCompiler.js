// vrmlCompiler.js — Compiles plain-text VRML97 (.wrl) scene descriptions into
// self-contained PBR GLB data URLs (`data:model/gltf-binary;base64,...`) using
// Three.js's built-in VRMLLoader + GLTFExporter.
//
// Everything produced is a standard GLB that works uniformly with WorldModels,
// Inventory (including the 3D orbitable preview dialog), Rapier trimesh physics,
// WorldIO JSON export/import, and WebRTC world sync.

import * as THREE from 'three/webgpu';
import { VRMLLoader } from 'three/addons/loaders/VRMLLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

const _vrmlLoader = new VRMLLoader();
const _gltfExporter = new GLTFExporter();
const _compileCache = new Map(); // cacheKey -> Promise<compiledResult>
const MAX_VRML_CHARS = 256 * 1024; // 256 KB safety cap against malformed/huge remote payloads

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function upgradeMaterialToPBR(mat) {
  if (!mat) {
    return new THREE.MeshStandardMaterial({ color: 0xd8e2ec, roughness: 0.65, metalness: 0.05 });
  }
  if (mat.isMeshStandardMaterial) return mat;

  const color = mat.color ? mat.color.clone() : new THREE.Color(0xd8e2ec);
  const emissive = mat.emissive ? mat.emissive.clone() : new THREE.Color(0x000000);
  const hasEmissive = (emissive.r + emissive.g + emissive.b) > 0.01;

  // Map legacy VRML Phong shininess (0..128) to PBR roughness (0.14..0.92)
  const shininess = typeof mat.shininess === 'number' ? THREE.MathUtils.clamp(mat.shininess, 0, 128) : 25;
  const roughness = THREE.MathUtils.clamp(1.0 - Math.sqrt(shininess / 128) * 0.78, 0.14, 0.92);

  // Subtle metallic hint when VRML specifies a bright specular color with high shininess
  let metalness = 0.04;
  if (mat.specular && shininess > 45) {
    const specLuma = mat.specular.r * 0.2126 + mat.specular.g * 0.7152 + mat.specular.b * 0.0722;
    metalness = THREE.MathUtils.clamp((specLuma - 0.35) * 0.85, 0.04, 0.78);
  }

  const opacity = typeof mat.opacity === 'number' ? THREE.MathUtils.clamp(mat.opacity, 0, 1) : 1;
  const transparent = Boolean(mat.transparent) || opacity < 0.995;

  return new THREE.MeshStandardMaterial({
    name: mat.name || '',
    color,
    emissive,
    emissiveIntensity: hasEmissive ? 1.35 : 0.0,
    roughness,
    metalness,
    opacity,
    transparent,
    side: mat.side ?? THREE.FrontSide,
    vertexColors: Boolean(mat.vertexColors),
    map: mat.map ?? null,
  });
}

function normalizeVrmlText(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('VRML source text is empty');
  // Auto-prepend VRML97 header if omitted by the caller
  if (!/^#VRML\s+V2\.0/i.test(trimmed)) {
    return `#VRML V2.0 utf8\n${trimmed}`;
  }
  return trimmed;
}

/**
 * Parse VRML97 text, upgrade materials to PBR MeshStandardMaterial, optionally rest
 * the model base at Y=0, and export as a portable binary GLB data URL.
 * Results are cached by (source, groundBase, centerXZ) so repeated instances and
 * multiplayer sync compile each unique VRML asset only once.
 */
export async function compileVrmlToGlbDataUrl(vrmlText, {
  name = 'VRML Object',
  groundBase = true,
  centerXZ = false,
} = {}) {
  const source = normalizeVrmlText(vrmlText);
  if (source.length > MAX_VRML_CHARS) {
    throw new Error(`VRML source exceeds ${MAX_VRML_CHARS} byte safety limit`);
  }
  const cacheKey = `${groundBase ? '1' : '0'}:${centerXZ ? '1' : '0'}:${source}`;
  let pending = _compileCache.get(cacheKey);
  if (pending) return await pending;

  pending = (async () => {
    const parsed = _vrmlLoader.parse(source);

    const root = new THREE.Group();
    root.name = name || 'VRML Object';

    // Move parsed children into a clean export root (strip stray cameras/lights)
    const children = [...parsed.children];
    for (const child of children) {
      if (child.isCamera || child.isLight) continue;
      root.add(child);
    }

    let meshCount = 0;
    let triangleCount = 0;
    root.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry) return;
      meshCount += 1;
      if (!obj.geometry.attributes?.normal) {
        obj.geometry.computeVertexNormals();
      }
      const idx = obj.geometry.index;
      const pos = obj.geometry.attributes?.position;
      triangleCount += idx ? Math.floor(idx.count / 3) : Math.floor((pos?.count ?? 0) / 3);

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(upgradeMaterialToPBR);
      } else {
        obj.material = upgradeMaterialToPBR(obj.material);
      }
    });

    if (meshCount === 0) {
      throw new Error('VRML scene produced no renderable meshes. Include at least one Shape { geometry ... } node.');
    }

    // Optional normalization so objects rest cleanly at Y=0 when placed on terrain
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    let exportNode = root;
    if ((groundBase || centerXZ) && !box.isEmpty()) {
      const wrapper = new THREE.Group();
      wrapper.name = root.name;
      root.position.set(
        centerXZ ? -center.x : 0,
        groundBase ? -box.min.y : 0,
        centerXZ ? -center.z : 0,
      );
      wrapper.add(root);
      wrapper.updateMatrixWorld(true);
      exportNode = wrapper;
    }

    const glbBuffer = await _gltfExporter.parseAsync(exportNode, { binary: true });
    const dataUrl = `data:model/gltf-binary;base64,${arrayBufferToBase64(glbBuffer)}`;
    return {
      url: dataUrl,
      vrml: source,
      groundBase: Boolean(groundBase),
      centerXZ: Boolean(centerXZ),
      byteLength: glbBuffer.byteLength,
      meshCount,
      triangleCount,
      size: size.toArray().map((n) => Number(n.toFixed(3))),
    };
  })().catch((err) => {
    _compileCache.delete(cacheKey);
    throw err;
  });

  _compileCache.set(cacheKey, pending);
  return await pending;
}
