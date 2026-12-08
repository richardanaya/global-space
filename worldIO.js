// WorldIO — headless JSON import / export engine for high-level world entities
// (terrain, atmosphere, objects/blocks, and avatars), exposed via WebMCP.

import { Avatar, initGltfAnim, getGltfClip, PBR_CHANNELS } from 'global-space-avatar';
import { TERRAIN_TEXTURE_LAYERS } from 'global-space-terrain';
import { avatarEntityKey, parseAvatarEntityKey } from './agentName.js';

const FORMAT = 'global-space';
// Worlds exported before the rename still carry this tag; keep importing them.
const LEGACY_FORMATS = new Set(['metaverse-world']);
// v1: blocks stored in world (Y-up) coordinates.
// v2: blocks stored in the Z-up authoring frame (z = height). v1 files are
//     auto-converted on import via BlockSummoner.importState({ worldToZUp }).
const VERSION = 2;
const LOCO_GLB = new URL('./packages/avatar/anims/Scientist_Female.glb', import.meta.url).href;
const LOCO_STAND = 'Idle_Loop';

const STATIC_ENTITY_KEYS = ['terrain', 'atmosphere', 'objects'];

// ---- binary helpers -----------------------------------------------------

function float32ToBase64(arr) {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToFloat32(b64, length) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer, bytes.byteOffset, length);
}

async function imageToDataUrl(img) {
  if (!img?.width) throw new Error('empty image');
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  canvas.getContext('2d').drawImage(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function loadImageFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = dataUrl;
  });
}

async function dataUrlToFile(dataUrl, name = 'texture.png') {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return new File([blob], name, { type: blob.type || 'image/png' });
}

function sanitizeFilename(name) {
  const base = (name || 'world-export').trim().replace(/[^\w.\-]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'world-export';
}

function isWorldFile(data) {
  return data && (data.format === FORMAT || LEGACY_FORMATS.has(data.format)) && typeof data.entities === 'object';
}

// ---- WorldIO (headless) -------------------------------------------------

export class WorldIO {
  constructor({
    terrain, player, avatar, avatarEditor, skyEditor, blocks, primitives = null, worldModels = null, renderer,
    multiplayer, scene, modelsUrl, getAgentName, clouds = null,
  }) {
    this.terrain = terrain;
    this.player = player;
    this.avatar = avatar;
    this.avatarEditor = avatarEditor;
    this.skyEditor = skyEditor;
    this.blocks = blocks;
    this.primitives = primitives;
    this.worldModels = worldModels;
    this.renderer = renderer;
    this.multiplayer = multiplayer;
    this.scene = scene;
    this.modelsUrl = modelsUrl;
    this.getAgentName = getAgentName ?? (() => player.agentName || 'avatar');
    this.clouds = clouds;

    this._importedAgents = new Map(); // name -> { avatar, name }
    this._clipsReady = false;
    this._standClip = null;
  }

  listExportableEntities() {
    return {
      static: [...STATIC_ENTITY_KEYS],
      agents: this._listAgentsForExport().map((a) => ({
        key: avatarEntityKey(a.name),
        name: a.name,
        isLocal: !!a.isLocal,
      })),
    };
  }

  // ---- export -----------------------------------------------------------

  async _exportTerrain() {
    const t = this.terrain;
    const textures = {};
    for (const layer of TERRAIN_TEXTURE_LAYERS) {
      const src = t.textures?.[layer];
      if (typeof src === 'string') {
        textures[layer] = { kind: 'url', src };
      } else if (src?.isTexture && src.image) {
        try {
          textures[layer] = { kind: 'dataUrl', src: await imageToDataUrl(src.image) };
        } catch {
          const url = src.image?.currentSrc || src.image?.src;
          if (url) textures[layer] = { kind: 'url', src: url };
        }
      }
    }

    return {
      regionSize: t.regionSize,
      samples: t.samples,
      minHeight: t.minHeight,
      maxHeight: t.maxHeight,
      waterLevel: t.waterLevel,
      waterEnabled: t.waterEnabled,
      textureDensity: t.textureDensity,
      textureHeights: { ...t.textureHeights },
      textureBlendWidth: t.textureBlendWidth,
      normalStrength: t.normalStrength,
      terrainAOIntensity: t.terrainAOIntensity,
      wetSandEnabled: t.wetSandEnabled,
      wetSandHeight: t.wetSandHeight,
      shadowsEnabled: false,
      castShadowsEnabled: false,
      heightMap: float32ToBase64(t.heightMap),
      textures,
    };
  }

  _listAgentsForExport() {
    const agents = [{ name: this.getAgentName(), isLocal: true, avatar: this.avatar, editor: this.avatarEditor }];
    if (this.multiplayer) {
      for (const [, remote] of this.multiplayer.remotes) {
        if (!remote.avatar) continue;
        agents.push({ name: remote.name, isLocal: false, remote });
      }
    }
    for (const [name, entry] of this._importedAgents) {
      if (agents.some((a) => a.name === name)) continue;
      agents.push({ name, isLocal: false, avatar: entry.avatar });
    }
    return agents;
  }

  async _exportAvatarData(avatar, editor, remote = null) {
    const g = avatar.group;
    const skins = {};

    for (const region of avatar.getRegions()) {
      skins[region] = {};
      for (const ch of PBR_CHANNELS) {
        const img = avatar.getSkinMap(region, ch.key);
        if (!img) continue;
        try {
          skins[region][ch.key] = await imageToDataUrl(img);
        } catch {
          const url = img.currentSrc || img.src;
          if (url) skins[region][ch.key] = { url };
        }
      }
    }

    const transform = remote
      ? {
        x: remote.pos.x, y: remote.pos.y, z: remote.pos.z,
        ry: remote.yaw,
        sx: g.scale.x, sy: g.scale.y, sz: g.scale.z,
      }
      : {
        x: g.position.x, y: g.position.y, z: g.position.z,
        ry: g.rotation.y,
        sx: g.scale.x, sy: g.scale.y, sz: g.scale.z,
      };

    return {
      shape: editor ? { ...editor.sliderState } : {},
      transform,
      skins,
    };
  }

  _avatarsFromFile(data) {
    const { entities } = data;
    if (entities.avatars && typeof entities.avatars === 'object') return entities.avatars;
    if (entities.avatar) {
      const name = entities.avatar.name || 'Imported';
      return { [name]: { ...entities.avatar, name } };
    }
    return {};
  }

  _exportAtmosphere() {
    const s = this.skyEditor;
    const u = s.u;
    const out = {
      elevation: s.elevation,
      azimuth: s.azimuth,
      turbidity: u.turbidity.value,
      rayleigh: u.rayleigh.value,
      mieCoefficient: u.mieCoefficient.value,
      mieDirectionalG: u.mieDirectionalG.value,
      exposure: this.renderer.toneMappingExposure,
      envIntensityMin: s.envIntensityMin,
      envIntensityMax: s.envIntensityMax,
    };
    if (this.clouds) Object.assign(out, this.clouds.getAtmosphereSettings());
    return out;
  }

  _exportObjects() {
    const out = { blocks: this.blocks.exportState() };
    if (this.primitives) {
      const pState = this.primitives.exportState();
      if (pState.groups.length || pState.primitives.length) out.primitives = pState;
    }
    if (this.worldModels) {
      const mState = this.worldModels.exportState();
      if (mState.length) out.models = mState;
      const assets = this.worldModels.exportReferencedAssets?.();
      if (assets && Object.keys(assets).length) out.assets = assets;
    }
    return out;
  }

  async exportWorld(name = 'world-export', keys = null) {
    const roster = this._listAgentsForExport();
    const resolvedKeys = Array.isArray(keys) && keys.length
      ? keys
      : [...STATIC_ENTITY_KEYS, ...roster.map((a) => avatarEntityKey(a.name))];

    const entities = {};
    if (resolvedKeys.includes('terrain')) entities.terrain = await this._exportTerrain();
    if (resolvedKeys.includes('atmosphere')) entities.atmosphere = this._exportAtmosphere();
    if (resolvedKeys.includes('objects')) entities.objects = this._exportObjects();

    const includeAllAvatars = resolvedKeys.includes('avatars') || resolvedKeys.includes('avatar');
    const avatarNames = includeAllAvatars
      ? roster.map((a) => a.name)
      : resolvedKeys.map(parseAvatarEntityKey).filter(Boolean);

    if (avatarNames.length) {
      entities.avatars = {};
      for (const agentName of avatarNames) {
        const agent = roster.find((a) => a.name === agentName);
        if (!agent) continue;
        const payload = agent.remote
          ? await this._exportAvatarData(agent.remote.avatar, null, agent.remote)
          : await this._exportAvatarData(agent.avatar, agent.editor ?? null);
        entities.avatars[agentName] = { name: agentName, isLocal: !!agent.isLocal, ...payload };
      }
    }

    return {
      format: FORMAT,
      version: VERSION,
      name: sanitizeFilename(name),
      created: new Date().toISOString(),
      entities,
    };
  }

  downloadJson(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeFilename(filename)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---- import -----------------------------------------------------------

  async _importTerrain(data) {
    const t = this.terrain;
    const length = data.samples * data.samples;
    const heightMap = base64ToFloat32(data.heightMap, length);

    if (heightMap.length !== t.heightMap.length) {
      throw new Error('Terrain heightmap size mismatch');
    }

    t.heightMap.set(heightMap);
    if (data.waterLevel != null) t.setWaterLevel(data.waterLevel);
    if (data.textureDensity != null) t.setTextureDensity(data.textureDensity);
    if (data.textureHeights) t.setTextureHeights(data.textureHeights);
    if (data.waterEnabled != null) t.setWaterEnabled(data.waterEnabled);
    if (data.normalStrength != null) t.setNormalStrength(data.normalStrength);
    if (data.terrainAOIntensity != null) t.setTerrainAOIntensity(data.terrainAOIntensity);
    if (data.wetSandEnabled != null) t.setWetSandEnabled(data.wetSandEnabled);
    if (data.wetSandHeight != null) t.setWetSandHeight(data.wetSandHeight);
    t.setShadowsEnabled(false);
    t.setCastShadowsEnabled(false);
    this.renderer.shadowMap.enabled = false;
    if (data.textureBlendWidth != null) {
      t.textureBlendWidth = data.textureBlendWidth;
      t.syncTextureHeightUniforms();
    }

    if (data.textures) {
      for (const layer of TERRAIN_TEXTURE_LAYERS) {
        const tex = data.textures[layer];
        if (!tex) continue;
        if (tex.kind === 'dataUrl' && tex.src) {
          const file = await dataUrlToFile(tex.src, `${layer}.png`);
          t.setTerrainTexture(layer, file);
        }
      }
    }

    t.sync();
    this.player.rebuildTerrainCollider();
  }

  async _ensureStandClip(avatar) {
    if (!this._clipsReady) {
      await initGltfAnim(LOCO_GLB, avatar);
      this._standClip = getGltfClip(LOCO_GLB, LOCO_STAND);
      this._clipsReady = true;
    }
    return this._standClip;
  }

  async _spawnImportedAgent(name, data) {
    const existing = this._importedAgents.get(name);
    if (existing) {
      this.scene.remove(existing.avatar.group);
      existing.avatar.stop?.();
      this._importedAgents.delete(name);
    }

    const avatar = await new Avatar().load(this.modelsUrl);
    avatar.group.rotation.y = -Math.PI / 2;
    avatar.group.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = false;
        o.receiveShadow = false;
      }
    });
    avatar.setBlinking(true);
    this.scene.add(avatar.group);

    const clip = await this._ensureStandClip(avatar);
    if (clip) avatar.crossFadeTo(clip, 0, true);

    await this._applyAvatarData(avatar, data, { syncPlayer: false });
    this._importedAgents.set(name, { avatar, name });
    return avatar;
  }

  async _applyAvatarData(avatar, data, { syncPlayer = false } = {}) {
    if (data.shape && Object.keys(data.shape).length) {
      avatar.applyShape(data.shape);
      if (syncPlayer && avatar === this.avatar && this.avatarEditor) {
        this.avatarEditor.sliderState = { ...data.shape };
        for (const [id, val] of Object.entries(data.shape)) {
          const ref = this.avatarEditor._inputs?.get(id);
          if (ref) {
            ref.input.value = Math.round(val * 100);
            ref.val.textContent = ref.input.value;
          }
        }
      }
    }

    if (data.skins) {
      for (const [region, maps] of Object.entries(data.skins)) {
        for (const [channel, src] of Object.entries(maps)) {
          if (!src) continue;
          try {
            const dataUrl = typeof src === 'string' ? src : src.url;
            if (!dataUrl) continue;
            const img = await loadImageFromDataUrl(dataUrl);
            avatar.setSkinMap(region, channel, img);
          } catch { /* skip bad maps */ }
        }
      }
    }

    if (data.transform) {
      const g = avatar.group;
      const tr = data.transform;
      g.position.set(tr.x ?? g.position.x, tr.y ?? g.position.y, tr.z ?? g.position.z);
      if (tr.ry != null) g.rotation.y = tr.ry;
      if (tr.sx != null) g.scale.set(tr.sx, tr.sy ?? tr.sx, tr.sz ?? tr.sx);

      if (syncPlayer) {
        this.player.yaw = g.rotation.y;
        const body = this.player.body?.translation();
        if (body) {
          const feet = this.player.feetOffset;
          this.player.body.setTranslation({
            x: tr.x ?? body.x, y: (tr.y ?? body.y - feet) + feet, z: tr.z ?? body.z,
          }, true);
          this.player.body.setNextKinematicTranslation({
            x: tr.x ?? body.x, y: (tr.y ?? body.y - feet) + feet, z: tr.z ?? body.z,
          });
        }
      }
    }
  }

  async _importAvatar(data) {
    await this._applyAvatarData(this.avatar, data, { syncPlayer: true });
  }

  tickAgents(dt) {
    for (const [, entry] of this._importedAgents) entry.avatar.update(dt);
  }

  _importAtmosphere(data) {
    const s = this.skyEditor;
    const u = s.u;
    if (data.elevation != null) s.elevation = data.elevation;
    if (data.azimuth != null) s.azimuth = data.azimuth;
    if (data.turbidity != null) u.turbidity.value = data.turbidity;
    if (data.rayleigh != null) u.rayleigh.value = data.rayleigh;
    if (data.mieCoefficient != null) u.mieCoefficient.value = data.mieCoefficient;
    if (data.mieDirectionalG != null) u.mieDirectionalG.value = data.mieDirectionalG;
    if (data.exposure != null) this.renderer.toneMappingExposure = data.exposure;
    if (data.envIntensityMin != null) s.envIntensityMin = data.envIntensityMin;
    if (data.envIntensityMax != null) s.envIntensityMax = data.envIntensityMax;
    s._updateSun();
    this.clouds?.applyAtmosphereSettings(data);
  }

  async _importObjects(data, fileVersion = VERSION) {
    this.blocks?.clear?.();
    if (data.blocks?.length) {
      this.blocks.importState(data.blocks, { worldToZUp: fileVersion < 2 });
    }
    if (this.primitives) {
      this.primitives.clear();
      if (data.primitives) {
        await this.primitives.importState(data.primitives);
      }
    }
    if (this.worldModels) {
      await this.worldModels.importState(data.models ?? [], { assets: data.assets ?? null });
    }
  }

  async importWorldData(rawData, keys = null) {
    const parsed = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    if (!isWorldFile(parsed)) throw new Error('Invalid global-space JSON payload');

    const { entities } = parsed;
    const avatars = this._avatarsFromFile(parsed);
    const localName = this.getAgentName();

    const defaultKeys = [
      ...STATIC_ENTITY_KEYS.filter((k) => entities[k]),
      ...Object.keys(avatars).map((n) => avatarEntityKey(n)),
    ];
    const resolvedKeys = Array.isArray(keys) && keys.length ? keys : defaultKeys;
    const imported = [];

    if (resolvedKeys.includes('terrain') && entities.terrain) {
      await this._importTerrain(entities.terrain);
      imported.push('terrain');
    }
    if (resolvedKeys.includes('atmosphere') && entities.atmosphere) {
      this._importAtmosphere(entities.atmosphere);
      imported.push('atmosphere');
    }
    if (resolvedKeys.includes('objects') && entities.objects) {
      await this._importObjects(entities.objects, parsed.version ?? 1);
      imported.push('objects');
    }

    const importAllAvatars = resolvedKeys.includes('avatars') || resolvedKeys.includes('avatar');
    const targetAvatarNames = importAllAvatars
      ? Object.keys(avatars)
      : resolvedKeys.map(parseAvatarEntityKey).filter(Boolean);

    for (const agentName of targetAvatarNames) {
      const data = avatars[agentName];
      if (!data) continue;
      if (agentName === localName) await this._importAvatar(data);
      else await this._spawnImportedAgent(agentName, data);
      imported.push(avatarEntityKey(agentName));
    }

    return {
      name: parsed.name || 'untitled',
      version: parsed.version ?? 1,
      imported,
    };
  }
}
