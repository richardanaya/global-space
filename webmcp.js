/**
 * webmcp.js — W3C WebMCP (document.modelContext / navigator.modelContext)
 * entity-driven tool interface for metaverse-world.
 *
 * Designed as a zero-UX foundation where world entities (terrain, ocean, sky,
 * camera, and future blocks/avatars/props) register their capabilities as
 * structured JSON-Schema WebMCP tools. Also exposes a deterministic in-page
 * mirror on `window.metaverseMCP` so agents work identically in browsers with
 * or without Chrome's experimental WebMCP flag enabled.
 */

import * as THREE from 'three';

function getBrowserModelContext() {
  if (typeof document !== 'undefined' && document.modelContext && typeof document.modelContext.registerTool === 'function') {
    return { api: document.modelContext, source: 'document.modelContext' };
  }
  if (typeof navigator !== 'undefined' && navigator.modelContext && typeof navigator.modelContext.registerTool === 'function') {
    return { api: navigator.modelContext, source: 'navigator.modelContext' };
  }
  return { api: null, source: 'in-page-only' };
}

function mcpResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function sampleTerrainHeightAt(terrain, x, z) {
  const half = terrain.regionSize / 2;
  const maxIdx = terrain.samples - 1;
  const fx = THREE.MathUtils.clamp(((x + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const fz = THREE.MathUtils.clamp(((z + half) / terrain.regionSize) * maxIdx, 0, maxIdx);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1);
  const z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;
  const hm = terrain.heightMap;
  const s = terrain.samples;
  const a = hm[z0 * s + x0];
  const b = hm[z0 * s + x1];
  const c = hm[z1 * s + x0];
  const d = hm[z1 * s + x1];
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), tz);
}

export class MetaverseWebMCP {
  constructor() {
    this.entities = new Map();
    this.tools = new Map();
    this.entityControllers = new Map();
    const { api, source } = getBrowserModelContext();
    this.browserModelContext = api;
    this.backendSource = source;
  }

  getBackend() {
    return this.backendSource;
  }

  async registerEntity(id, { type, description = '', getState = null, tools = [] }) {
    if (this.entities.has(id)) {
      this.unregisterEntity(id);
    }

    const controller = new AbortController();
    this.entityControllers.set(id, controller);
    this.entities.set(id, {
      id,
      type,
      description,
      getState,
      toolNames: tools.map((t) => t.name),
    });

    const registrations = [];
    for (const def of tools) {
      const toolRecord = {
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema ?? { type: 'object', properties: {} },
        execute: def.execute,
        entityId: id,
      };
      this.tools.set(def.name, toolRecord);

      if (this.browserModelContext) {
        registrations.push(
          Promise.resolve(
            this.browserModelContext.registerTool(
              {
                name: toolRecord.name,
                description: toolRecord.description,
                inputSchema: toolRecord.inputSchema,
                execute: toolRecord.execute,
              },
              { signal: controller.signal },
            ),
          ).catch((err) => {
            console.warn(`[WebMCP] Failed to register browser tool "${toolRecord.name}":`, err);
          }),
        );
      }
    }
    if (registrations.length) {
      await Promise.all(registrations);
    }

    return id;
  }

  unregisterEntity(id) {
    const controller = this.entityControllers.get(id);
    if (controller) {
      controller.abort();
      this.entityControllers.delete(id);
    }
    const entity = this.entities.get(id);
    if (entity) {
      for (const name of entity.toolNames) {
        this.tools.delete(name);
      }
      this.entities.delete(id);
    }
  }

  listEntities() {
    const out = [];
    for (const entity of this.entities.values()) {
      out.push({
        id: entity.id,
        type: entity.type,
        description: entity.description,
        tools: entity.toolNames,
        state: typeof entity.getState === 'function' ? entity.getState() : null,
      });
    }
    return out;
  }

  listTools() {
    return Array.from(this.tools.values()).map(({ name, description, inputSchema, entityId }) => ({
      name,
      description,
      inputSchema,
      entityId,
    }));
  }

  async callTool(name, args = {}) {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`WebMCP tool not found: ${name}`);
    }
    return await tool.execute(args ?? {});
  }

  dispose() {
    for (const id of Array.from(this.entities.keys())) {
      this.unregisterEntity(id);
    }
  }
}

export async function installMetaverseWebMCP({
  terrain,
  vegetation,
  rebuildVegetation,
  player,
  camera,
  controls,
  skyState,
  skyEditor,
  celestialBodies,
  clouds,
  precipitation,
  renderer,
  dofPass,
  setDofEnabled,
  cameraState,
  worldIO,
  syncWorldWind,
  worldWind,
}) {
  const skyCtrl = skyState ?? skyEditor ?? null;
  const mcp = new MetaverseWebMCP();
  if (typeof window !== 'undefined') {
    window.metaverseMCP = mcp;
  }

  const getTerrainState = () => ({
    regionSize: terrain.regionSize,
    samples: terrain.samples,
    seed: terrain.seed,
    heightStats: terrain.getHeightmapStats(),
    waterLevel: terrain.waterLevel,
    textureHeights: { ...terrain.textureHeights },
    textureBlendWidth: terrain.textureBlendWidth,
    textureDensity: terrain.textureDensity,
    wetSandEnabled: terrain.wetSandEnabled,
    wetSandHeight: terrain.wetSandHeight,
    normalStrength: terrain.normalStrength,
    terrainAOIntensity: terrain.terrainAOIntensity,
    terrainMetalIntensity: terrain.terrainMetalIntensity,
    terrainRoughnessIntensity: terrain.terrainRoughnessIntensity,
  });

  const getOceanState = () => ({
    enabled: terrain.waterEnabled,
    waterLevel: terrain.waterLevel,
    waterDarkness: terrain.waterDarkness,
    waterIOR: terrain.waterMesh?.material?.uniforms?.uWaterIOR?.value ?? 1.333,
    refractionEnabled: terrain.refractionEnabled,
    pbrEnabled: (terrain.waterMesh?.material?.uniforms?.uPBREnabled?.value ?? 1) > 0.5,
    windSpeed: terrain.windSpeed,
    windDirection: [...terrain.windDirection],
    hasOceanSkirt: Boolean(terrain.oceanSkirtMesh),
  });

  const getSkyState = () => ({
    elevation: skyCtrl?.elevation ?? null,
    azimuth: skyCtrl?.azimuth ?? null,
    turbidity: skyCtrl?.u?.turbidity?.value ?? null,
    rayleigh: skyCtrl?.u?.rayleigh?.value ?? null,
    mieCoefficient: skyCtrl?.u?.mieCoefficient?.value ?? null,
    mieDirectionalG: skyCtrl?.u?.mieDirectionalG?.value ?? null,
    envIntensityMin: skyCtrl?.envIntensityMin ?? null,
    envIntensityMax: skyCtrl?.envIntensityMax ?? null,
    exposure: renderer?.toneMappingExposure ?? null,
    wind: worldWind ? { directionDeg: worldWind.directionDeg, speed: worldWind.speed } : null,
    clouds: clouds ? clouds.getAtmosphereSettings() : null,
    precipitation: precipitation ? { ...precipitation.params } : null,
  });

  const getCameraState = () => (cameraState?.getState ? cameraState.getState() : {
    position: camera.position.toArray(),
    target: controls.target.toArray(),
    fov: camera.fov,
    dofEnabled: Boolean(dofPass?.enabled),
  });

  const registerPromise = Promise.all([
    // --- World Registry & Import/Export Entity ---
    mcp.registerEntity('world', {
      type: 'world',
      description: 'Top-level metaverse entity directory and JSON world import/export.',
      getState: () => ({
        backend: mcp.getBackend(),
        entityCount: mcp.entities.size,
        exportable: worldIO?.listExportableEntities?.() ?? null,
      }),
      tools: [
        {
          name: 'world_list_entities',
          description: 'List all WebMCP-driven world entities, their available tools, and current live states.',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            return mcpResult({
              backend: mcp.getBackend(),
              entities: mcp.listEntities(),
            });
          },
        },
        {
          name: 'world_export',
          description: 'Export world entities (terrain, atmosphere, objects, avatars) as metaverse-world JSON, optionally triggering a browser download.',
          inputSchema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Export name / filename stem (default "world-export").' },
              entities: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional subset of entity keys to export: "terrain", "atmosphere", "objects", "avatars", or "avatar:<name>". Omit to export all.',
              },
              download: { type: 'boolean', description: 'If true, also trigger a browser .json download.' },
            },
          },
          async execute({ name = 'world-export', entities = null, download = false } = {}) {
            if (!worldIO) return mcpResult({ error: 'worldIO unavailable' });
            const data = await worldIO.exportWorld(name, entities);
            if (download) worldIO.downloadJson(data, name);
            return mcpResult(data);
          },
        },
        {
          name: 'world_import',
          description: 'Import a metaverse-world JSON object (or JSON string) into the live world, optionally selecting a subset of entities.',
          inputSchema: {
            type: 'object',
            properties: {
              data: {
                description: 'Parsed metaverse-world JSON object or raw JSON string.',
              },
              entities: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional subset of entity keys to import: "terrain", "atmosphere", "objects", "avatars", or "avatar:<name>". Omit to import all present.',
              },
            },
            required: ['data'],
          },
          async execute({ data, entities = null } = {}) {
            if (!worldIO) return mcpResult({ error: 'worldIO unavailable' });
            const summary = await worldIO.importWorldData(data, entities);
            return mcpResult(summary);
          },
        },
      ],
    }),

    // --- Terrain Entity ---
    mcp.registerEntity('terrain', {
      type: 'terrain',
      description: 'Sculptable heightfield terrain with elevation/slope biomes (sand, grass, triplanar rock cliffs, snow) and hydraulic erosion.',
      getState: getTerrainState,
      tools: [
        {
          name: 'terrain_get_state',
          description: 'Inspect terrain elevation stats, biome height bands, and optionally sample height & ocean surface at world (x, z).',
          inputSchema: {
            type: 'object',
            properties: {
              x: { type: 'number', description: 'Optional world X coordinate to sample.' },
              z: { type: 'number', description: 'Optional world Z coordinate to sample.' },
            },
          },
          async execute({ x, z } = {}) {
            const state = getTerrainState();
            if (typeof x === 'number' && typeof z === 'number') {
              const terrainY = sampleTerrainHeightAt(terrain, x, z);
              const waterY = terrain.getWaterSurfaceHeight(x, z);
              state.sample = { x, z, terrainY, waterY, waterDepth: terrain.waterLevel - terrainY };
            }
            return mcpResult(state);
          },
        },
        {
          name: 'terrain_sculpt',
          description: 'Raise, lower, or flatten terrain at world (x, z). Dynamically updates normals, cliff rock strata, valley curvature AO, ocean depth, vegetation, and physics.',
          inputSchema: {
            type: 'object',
            properties: {
              x: { type: 'number', description: 'World X coordinate.' },
              z: { type: 'number', description: 'World Z coordinate.' },
              mode: { type: 'string', enum: ['raise', 'lower', 'flatten'], description: 'Sculpt operation.' },
              radius: { type: 'number', minimum: 2, maximum: 64, description: 'Brush radius in meters (default 14).' },
              strength: { type: 'number', minimum: 0.05, maximum: 5, description: 'Brush strength per step (default 1.0).' },
              steps: { type: 'integer', minimum: 1, maximum: 80, description: 'Number of brush applications (default 12).' },
              targetHeight: { type: 'number', description: 'Optional target height when mode is "flatten".' },
            },
            required: ['x', 'z', 'mode'],
          },
          async execute({ x, z, mode, radius = 14, strength = 1.0, steps = 12, targetHeight }) {
            const prevRadius = terrain.brush.radius;
            const prevStrength = terrain.brush.strength;
            const prevMode = terrain.brush.mode;

            terrain.setBrushRadius(THREE.MathUtils.clamp(radius, 2, 64));
            terrain.setBrushStrength(THREE.MathUtils.clamp(strength, 0.05, 5));
            terrain.setBrushMode(mode);
            terrain.beginStroke();

            const baseY = typeof targetHeight === 'number' ? targetHeight : sampleTerrainHeightAt(terrain, x, z);
            const pt = new THREE.Vector3(x, baseY, z);
            const count = Math.max(1, Math.min(80, Math.round(steps)));
            for (let i = 0; i < count; i += 1) {
              terrain.paint(pt, { mode, live: true });
            }
            terrain.endStroke();
            player?.rebuildTerrainCollider?.();

            terrain.setBrushRadius(prevRadius);
            terrain.setBrushStrength(prevStrength);
            terrain.setBrushMode(prevMode);

            return mcpResult({
              sculpted: { x, z, mode, radius, strength, steps: count },
              newHeightAtPoint: sampleTerrainHeightAt(terrain, x, z),
              heightStats: terrain.getHeightmapStats(),
            });
          },
        },
        {
          name: 'terrain_set_elevation_bands',
          description: 'Update terrain elevation thresholds (water, sand, grass, rock, snow), blend width, wet sand, tiling, region size, or PBR intensities.',
          inputSchema: {
            type: 'object',
            properties: {
              regionSize: { type: 'number', minimum: 64, maximum: 512, description: 'Terrain region width/depth in meters.' },
              waterLevel: { type: 'number', minimum: -10, maximum: 48 },
              sandMax: { type: 'number', minimum: 0, maximum: 48 },
              grassStart: { type: 'number', minimum: 0, maximum: 48 },
              grassEnd: { type: 'number', minimum: 0, maximum: 48 },
              rockStart: { type: 'number', minimum: 0, maximum: 48 },
              snowStart: { type: 'number', minimum: 0, maximum: 48 },
              textureDensity: { type: 'number', minimum: 4, maximum: 48 },
              blendWidth: { type: 'number', minimum: 0.5, maximum: 12 },
              wetSandEnabled: { type: 'boolean' },
              wetSandHeight: { type: 'number', minimum: 0, maximum: 4 },
              normalStrength: { type: 'number', minimum: 0, maximum: 2.5 },
              terrainMetalIntensity: { type: 'number', minimum: 0, maximum: 2 },
              terrainRoughnessIntensity: { type: 'number', minimum: 0, maximum: 2 },
              terrainAOIntensity: { type: 'number', minimum: 0, maximum: 2 },
            },
          },
          async execute(args = {}) {
            if (typeof args.regionSize === 'number') {
              terrain.setRegionSize(args.regionSize);
              player?.rebuildTerrainCollider?.();
            }
            if (typeof args.waterLevel === 'number') terrain.setWaterLevel(args.waterLevel);
            const nextHeights = {};
            for (const key of ['sandMax', 'grassStart', 'grassEnd', 'rockStart', 'snowStart']) {
              if (typeof args[key] === 'number') nextHeights[key] = args[key];
            }
            if (typeof args.blendWidth === 'number') {
              terrain.textureBlendWidth = args.blendWidth;
            }
            if (Object.keys(nextHeights).length > 0) {
              terrain.setTextureHeights(nextHeights);
            } else if (typeof args.blendWidth === 'number') {
              terrain.syncTextureHeightUniforms();
            }
            if (typeof args.textureDensity === 'number') terrain.setTextureDensity(args.textureDensity);
            if (typeof args.wetSandEnabled === 'boolean') terrain.setWetSandEnabled(args.wetSandEnabled);
            if (typeof args.wetSandHeight === 'number') terrain.setWetSandHeight(args.wetSandHeight);
            if (typeof args.normalStrength === 'number') terrain.setNormalStrength(args.normalStrength);
            if (typeof args.terrainMetalIntensity === 'number') {
              terrain.terrainMetalIntensity = args.terrainMetalIntensity;
              const u = terrain.terrainMesh?.material?.userData?.shader?.uniforms;
              if (u?.uTerrainMetalIntensity) u.uTerrainMetalIntensity.value = args.terrainMetalIntensity;
            }
            if (typeof args.terrainRoughnessIntensity === 'number') {
              terrain.terrainRoughnessIntensity = args.terrainRoughnessIntensity;
              const u = terrain.terrainMesh?.material?.userData?.shader?.uniforms;
              if (u?.uTerrainRoughnessIntensity) u.uTerrainRoughnessIntensity.value = args.terrainRoughnessIntensity;
            }
            if (typeof args.terrainAOIntensity === 'number') terrain.setTerrainAOIntensity(args.terrainAOIntensity);
            return mcpResult(getTerrainState());
          },
        },
        {
          name: 'terrain_generate',
          description: 'Regenerate the eroded procedural terrain from a seed, or flatten the entire region to levelHeight.',
          inputSchema: {
            type: 'object',
            properties: {
              seed: { type: 'integer', description: 'Deterministic seed for ridged hydraulic-erosion terrain.' },
              levelHeight: { type: 'number', description: 'If provided, flattens the entire terrain to this elevation instead of generating.' },
            },
          },
          async execute({ seed, levelHeight } = {}) {
            if (typeof levelHeight === 'number') {
              terrain.level(levelHeight);
            } else {
              terrain.randomize(typeof seed === 'number' ? seed : undefined);
            }
            player?.rebuildTerrainCollider?.();
            return mcpResult(getTerrainState());
          },
        },
      ],
    }),

    // --- Ocean Entity ---
    mcp.registerEntity('ocean', {
      type: 'ocean',
      description: 'Dual-cascade JONSWAP 2D FFT spectral ocean with Beer-Lambert absorption, chromatic Voronoi caustics, SSS, and horizon skirt.',
      getState: getOceanState,
      tools: [
        {
          name: 'ocean_set_state',
          description: 'Configure ocean optics, water level, clarity/darkness, refraction, IOR, colors, and wind-driven wave spectrum.',
          inputSchema: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              waterLevel: { type: 'number', minimum: -10, maximum: 48 },
              waterDarkness: { type: 'number', minimum: 0, maximum: 1, description: '0 = pristine turquoise, 0.45 = ocean, 1 = murky swamp.' },
              waterIOR: { type: 'number', minimum: 1.0, maximum: 1.55 },
              refractionEnabled: { type: 'boolean' },
              pbrEnabled: { type: 'boolean', description: 'Toggle optional water PBR normal overlay.' },
              windSpeed: { type: 'number', minimum: 0, maximum: 15, description: 'Ocean wind speed in m/s (0 calm .. 15 storm).' },
              windDirectionDeg: { type: 'number', minimum: 0, maximum: 360 },
              shallowColor: { type: 'string', description: 'Hex color string e.g. "#189db2".' },
              deepColor: { type: 'string', description: 'Hex color string e.g. "#03182c".' },
              foamColor: { type: 'string', description: 'Hex color string e.g. "#f2f9ff".' },
            },
          },
          async execute(args = {}) {
            if (typeof args.enabled === 'boolean') terrain.setWaterEnabled(args.enabled);
            if (typeof args.waterLevel === 'number') terrain.setWaterLevel(args.waterLevel);
            if (typeof args.waterDarkness === 'number') terrain.setWaterDarkness(args.waterDarkness);
            if (typeof args.waterIOR === 'number') terrain.setWaterIOR(args.waterIOR);
            if (typeof args.refractionEnabled === 'boolean') terrain.setRefractionEnabled(args.refractionEnabled);
            if (typeof args.pbrEnabled === 'boolean') terrain.setPBREnabled(args.pbrEnabled);
            if (typeof args.windDirectionDeg === 'number') {
              const rad = THREE.MathUtils.degToRad(args.windDirectionDeg);
              terrain.setWindDirection([Math.cos(rad), Math.sin(rad)]);
              syncWorldWind?.({ directionDeg: args.windDirectionDeg });
            }
            if (typeof args.windSpeed === 'number') {
              terrain.setWindSpeed(args.windSpeed);
            }
            if (args.shallowColor || args.deepColor || args.foamColor) {
              terrain.setWaterColors({
                shallowColor: args.shallowColor,
                deepColor: args.deepColor,
                foamColor: args.foamColor,
              });
            }
            return mcpResult(getOceanState());
          },
        },
      ],
    }),

    // --- Sky, Atmosphere, Clouds, Wind & Weather Entity ---
    mcp.registerEntity('sky', {
      type: 'sky',
      description: 'Physical Rayleigh/Mie/Ozone atmospheric sky, sun angle, IBL range, 3D volumetric clouds, world wind, and precipitation.',
      getState: getSkyState,
      tools: [
        {
          name: 'sky_set_state',
          description: 'Configure sun elevation/azimuth, Rayleigh/Mie/turbidity atmosphere, exposure, IBL min/max, volumetric clouds, world wind, or precipitation.',
          inputSchema: {
            type: 'object',
            properties: {
              elevation: { type: 'number', minimum: -20, maximum: 90 },
              azimuth: { type: 'number', minimum: -180, maximum: 180 },
              turbidity: { type: 'number', minimum: 0, maximum: 20 },
              rayleigh: { type: 'number', minimum: 0, maximum: 4 },
              mieCoefficient: { type: 'number', minimum: 0, maximum: 0.1 },
              mieDirectionalG: { type: 'number', minimum: 0, maximum: 1 },
              envIntensityMin: { type: 'number', minimum: 0, maximum: 2 },
              envIntensityMax: { type: 'number', minimum: 0, maximum: 2 },
              exposure: { type: 'number', minimum: 0.1, maximum: 2.0 },
              cloudsEnabled: { type: 'boolean' },
              cloudCoverage: { type: 'number', minimum: 0.0, maximum: 1.2 },
              cloudOpacity: { type: 'number', minimum: 0, maximum: 1 },
              cloudAltitude: { type: 'number', minimum: 55, maximum: 220 },
              cloudTile: { type: 'number', minimum: 2, maximum: 12 },
              cloudType: { type: 'number', minimum: 0, maximum: 1 },
              cloudBanks: { type: 'number', minimum: 0, maximum: 1 },
              cloudCirrus: { type: 'number', minimum: 0, maximum: 1 },
              cloudDarkness: { type: 'number', minimum: 0, maximum: 1 },
              cloudHoles: { type: 'number', minimum: 0, maximum: 1 },
              cloudNoiseScale: { type: 'number', minimum: 0.005, maximum: 0.08 },
              cloudDetailStrength: { type: 'number', minimum: 0, maximum: 1 },
              cloudSharpness: { type: 'number', minimum: 0, maximum: 1 },
              cloudWispiness: { type: 'number', minimum: 0, maximum: 1 },
              cloudDrawDistance: { type: 'number', minimum: 180, maximum: 900 },
              cloudAutoTint: { type: 'boolean' },
              cloudColor: { type: 'string', description: 'Hex color string e.g. "#f8fbff".' },
              windSpeed: { type: 'number', minimum: 0, maximum: 0.25, description: 'World wind speed (default 0.08; syncs clouds, ocean, vegetation, and rain).' },
              windDirectionDeg: { type: 'number', minimum: 0, maximum: 360 },
              precipitation: { type: 'string', enum: ['none', 'rain', 'snow', 'hail'] },
              precipitationIntensity: { type: 'number', minimum: 0, maximum: 3 },
              precipitationSpeed: { type: 'number', minimum: 0.1, maximum: 3 },
              precipitationSize: { type: 'number', minimum: 0.2, maximum: 3 },
              precipitationWindDrift: { type: 'number', minimum: 0, maximum: 2 },
            },
          },
          async execute(args = {}) {
            if (skyCtrl) {
              let sunDirty = false;
              if (typeof args.elevation === 'number') { skyCtrl.elevation = args.elevation; sunDirty = true; }
              if (typeof args.azimuth === 'number') { skyCtrl.azimuth = args.azimuth; sunDirty = true; }
              if (typeof args.envIntensityMin === 'number') { skyCtrl.envIntensityMin = args.envIntensityMin; sunDirty = true; }
              if (typeof args.envIntensityMax === 'number') { skyCtrl.envIntensityMax = args.envIntensityMax; sunDirty = true; }
              if (skyCtrl.u) {
                if (typeof args.turbidity === 'number') skyCtrl.u.turbidity.value = args.turbidity;
                if (typeof args.rayleigh === 'number') skyCtrl.u.rayleigh.value = args.rayleigh;
                if (typeof args.mieCoefficient === 'number') skyCtrl.u.mieCoefficient.value = args.mieCoefficient;
                if (typeof args.mieDirectionalG === 'number') skyCtrl.u.mieDirectionalG.value = args.mieDirectionalG;
              }
              if (sunDirty) skyCtrl._updateSun();
            }
            if (typeof args.exposure === 'number' && renderer) {
              renderer.toneMappingExposure = args.exposure;
            }
            if (clouds) {
              const cloudPatch = {};
              if (typeof args.cloudsEnabled === 'boolean') cloudPatch.cloudsEnabled = args.cloudsEnabled;
              if (typeof args.cloudAutoTint === 'boolean') cloudPatch.cloudAutoTint = args.cloudAutoTint;
              if (typeof args.cloudColor === 'string' || typeof args.cloudColor === 'number') {
                cloudPatch.cloudColor = args.cloudColor;
                if (typeof args.cloudAutoTint !== 'boolean') cloudPatch.cloudAutoTint = false;
              }
              for (const k of [
                'cloudCoverage', 'cloudOpacity', 'cloudAltitude', 'cloudTile', 'cloudType',
                'cloudBanks', 'cloudCirrus', 'cloudDarkness', 'cloudHoles', 'cloudNoiseScale',
                'cloudDetailStrength', 'cloudSharpness', 'cloudWispiness', 'cloudDrawDistance',
              ]) {
                if (typeof args[k] === 'number') cloudPatch[k] = args[k];
              }
              if (Object.keys(cloudPatch).length) clouds.applyAtmosphereSettings(cloudPatch);
            }
            if (typeof args.windSpeed === 'number' || typeof args.windDirectionDeg === 'number') {
              syncWorldWind?.({
                speed: typeof args.windSpeed === 'number' ? args.windSpeed : undefined,
                directionDeg: typeof args.windDirectionDeg === 'number' ? args.windDirectionDeg : undefined,
              });
            }
            if (precipitation) {
              const precipPatch = {};
              if (typeof args.precipitation === 'string') precipPatch.type = args.precipitation;
              if (typeof args.precipitationIntensity === 'number') precipPatch.intensity = args.precipitationIntensity;
              if (typeof args.precipitationSpeed === 'number') precipPatch.speed = args.precipitationSpeed;
              if (typeof args.precipitationSize === 'number') precipPatch.size = args.precipitationSize;
              if (typeof args.precipitationWindDrift === 'number') precipPatch.windDrift = args.precipitationWindDrift;
              if (Object.keys(precipPatch).length) precipitation.setPrecipitation(precipPatch);
            }
            return mcpResult(getSkyState());
          },
        },
      ],
    }),

    // --- Celestial Entity ---
    mcp.registerEntity('celestial', {
      type: 'celestial',
      description: 'Telescope-grade procedural Moon, Milky Way with Great Rift dust lanes, 15k twinkling stars, planets (Mars, Venus, Jupiter, ringed Saturn), meteors, and aurora.',
      getState: () => (celestialBodies ? { ...celestialBodies.settings } : null),
      tools: [
        {
          name: 'celestial_set_state',
          description: 'Configure Moon position/phase/size/glow, planets, twinkling stars, Milky Way intensity, shooting stars, and optional aurora.',
          inputSchema: {
            type: 'object',
            properties: {
              visible: { type: 'boolean' },
              moonPhase: { type: 'number', minimum: 0, maximum: 1, description: '0 = new, 0.25 = first quarter, 0.5 = full, 0.75 = last quarter.' },
              moonElevation: { type: 'number', minimum: -10, maximum: 85 },
              moonAzimuth: { type: 'number', minimum: -180, maximum: 180 },
              moonSize: { type: 'number', minimum: 6, maximum: 160 },
              moonGlow: { type: 'number', minimum: 0, maximum: 1.5 },
              moonHorizonBoost: { type: 'number', minimum: 0, maximum: 1.5 },
              sunElevation: { type: 'number', minimum: -10, maximum: 90, description: 'Override celestial lighting sun elevation for lunar/planet phase.' },
              sunAzimuth: { type: 'number', minimum: -180, maximum: 180 },
              planetsVisible: { type: 'boolean' },
              planetScale: { type: 'number', minimum: 0.25, maximum: 5 },
              planetGlow: { type: 'number', minimum: 0, maximum: 2 },
              starsVisible: { type: 'boolean' },
              starOpacity: { type: 'number', minimum: 0, maximum: 1.5 },
              starSize: { type: 'number', minimum: 0.15, maximum: 3 },
              milkyWayIntensity: { type: 'number', minimum: 0, maximum: 2.5 },
              meteorsEnabled: { type: 'boolean' },
              auroraIntensity: { type: 'number', minimum: 0, maximum: 2.0 },
            },
          },
          async execute(args = {}) {
            if (!celestialBodies) return mcpResult({ error: 'celestialBodies unavailable' });
            if (typeof args.visible === 'boolean') celestialBodies.setVisible(args.visible);
            if (typeof args.moonPhase === 'number') celestialBodies.setMoonPhase(args.moonPhase);
            const moonPatch = {};
            for (const k of ['moonElevation', 'moonAzimuth', 'moonSize', 'moonGlow', 'moonHorizonBoost']) {
              if (typeof args[k] === 'number') moonPatch[k] = args[k];
            }
            if (Object.keys(moonPatch).length) celestialBodies.setMoon(moonPatch);
            const sunPatch = {};
            if (typeof args.sunElevation === 'number') sunPatch.sunElevation = args.sunElevation;
            if (typeof args.sunAzimuth === 'number') sunPatch.sunAzimuth = args.sunAzimuth;
            if (Object.keys(sunPatch).length) celestialBodies.setSun(sunPatch);
            const planetPatch = {};
            if (typeof args.planetsVisible === 'boolean') planetPatch.planetsVisible = args.planetsVisible;
            if (typeof args.planetScale === 'number') planetPatch.planetScale = args.planetScale;
            if (typeof args.planetGlow === 'number') planetPatch.planetGlow = args.planetGlow;
            if (Object.keys(planetPatch).length) celestialBodies.setPlanets(planetPatch);
            const starPatch = {};
            if (typeof args.starsVisible === 'boolean') starPatch.starsVisible = args.starsVisible;
            if (typeof args.starOpacity === 'number') starPatch.starOpacity = args.starOpacity;
            if (typeof args.starSize === 'number') starPatch.starSize = args.starSize;
            if (Object.keys(starPatch).length) celestialBodies.setStars(starPatch);
            if (typeof args.milkyWayIntensity === 'number') celestialBodies.setMilkyWay(args.milkyWayIntensity);
            if (typeof args.meteorsEnabled === 'boolean') celestialBodies.setMeteors(args.meteorsEnabled);
            if (typeof args.auroraIntensity === 'number') celestialBodies.setAurora(args.auroraIntensity);
            return mcpResult({ ...celestialBodies.settings });
          },
        },
      ],
    }),

    // --- Vegetation Entity ---
    mcp.registerEntity('vegetation', {
      type: 'vegetation',
      description: 'First-principles opaque 3D botanical vegetation (arched grass carpets, coastal sea-oats, clustered wildflower drifts, rosette ferns, leafy shrubs) with traveling wind waves and avatar parting.',
      getState: () => (vegetation?.getStats ? { seed: vegetation.seed, ...vegetation.getStats() } : null),
      tools: [
        {
          name: 'vegetation_set_state',
          description: 'Toggle vegetation visibility, adjust instance density scale (0.1..1.0), scale traveling wind gust sway (0..3.0), or re-seed/rebuild placement on the terrain.',
          inputSchema: {
            type: 'object',
            properties: {
              visible: { type: 'boolean' },
              densityScale: { type: 'number', minimum: 0.1, maximum: 1.0 },
              windGustScale: { type: 'number', minimum: 0.0, maximum: 3.0 },
              seed: { type: 'integer', description: 'Optional seed to regenerate organic meadow/wildflower/shrub clustering.' },
              rebuild: { type: 'boolean', description: 'If true, resamples vegetation placement from the current terrain.' },
            },
          },
          async execute(args = {}) {
            if (!vegetation) return mcpResult({ error: 'vegetation unavailable' });
            if (typeof args.seed === 'number' || args.rebuild) {
              rebuildVegetation?.(typeof args.seed === 'number' ? args.seed : undefined);
            }
            if (typeof args.visible === 'boolean') vegetation.setVisible(args.visible);
            if (typeof args.densityScale === 'number') vegetation.setDensity(args.densityScale);
            if (typeof args.windGustScale === 'number') vegetation.setWindGust(args.windGustScale);
            return mcpResult({ seed: vegetation.seed, ...vegetation.getStats() });
          },
        },
      ],
    }),

    // --- Camera, Color, DOF, Filmic Compositing & AA Entity ---
    mcp.registerEntity('camera', {
      type: 'camera',
      description: 'Observer camera, tone mapping, exposure, FOV, depth of field, filmic compositing (bloom, vignette, grain), and MSAA.',
      getState: getCameraState,
      tools: [
        {
          name: 'camera_look_at',
          description: 'Position the camera at [x, y, z] focused on target [x, y, z], optionally setting FOV or depth of field.',
          inputSchema: {
            type: 'object',
            properties: {
              position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              fov: { type: 'number', minimum: 25, maximum: 95 },
              dofEnabled: { type: 'boolean' },
            },
            required: ['position', 'target'],
          },
          async execute({ position, target, fov, dofEnabled }) {
            const tgt = new THREE.Vector3(target[0], target[1], target[2]);
            player?.setFocusPoint?.(tgt);
            camera.position.set(position[0], position[1], position[2]);
            controls.target.copy(tgt);
            if (cameraState?.setState) {
              const patch = {};
              if (typeof fov === 'number') patch.fov = fov;
              if (typeof dofEnabled === 'boolean') patch.dofEnabled = dofEnabled;
              if (Object.keys(patch).length) cameraState.setState(patch);
            } else {
              if (typeof fov === 'number') {
                camera.fov = THREE.MathUtils.clamp(fov, 25, 95);
                camera.updateProjectionMatrix();
              }
              if (typeof dofEnabled === 'boolean') setDofEnabled?.(dofEnabled);
            }
            controls.update();
            return mcpResult(getCameraState());
          },
        },
        {
          name: 'camera_set_state',
          description: 'Configure camera tone mapping, exposure, FOV, depth of field, filmic compositing (grade, HDR bloom, vignette, film grain), MSAA samples, or recenter behind the avatar.',
          inputSchema: {
            type: 'object',
            properties: {
              toneMapping: { type: 'string', enum: ['none', 'linear', 'reinhard', 'cineon', 'aces', 'agx', 'neutral'] },
              exposure: { type: 'number', minimum: 0, maximum: 2 },
              fov: { type: 'number', minimum: 25, maximum: 95 },
              dofEnabled: { type: 'boolean' },
              dofAutoFocus: { type: 'boolean' },
              dofFocusDistance: { type: 'number', minimum: 1, maximum: 220 },
              dofFocusRange: { type: 'number', minimum: 2, maximum: 120 },
              dofBokehScale: { type: 'number', minimum: 0, maximum: 10 },
              filmicEnabled: { type: 'boolean' },
              bloomStrength: { type: 'number', minimum: 0, maximum: 0.6 },
              vignetteStrength: { type: 'number', minimum: 0, maximum: 0.45 },
              grainStrength: { type: 'number', minimum: 0, maximum: 0.03 },
              aaSamples: { type: 'integer', enum: [0, 2, 4, 8] },
              recenter: { type: 'boolean', description: 'If true, clears camera focus and recenters behind the player avatar.' },
            },
          },
          async execute(args = {}) {
            if (args.recenter) {
              if (!player?.clearFocus?.()) player?.recenterBehind?.();
            }
            if (cameraState?.setState) {
              cameraState.setState(args);
            }
            return mcpResult(getCameraState());
          },
        },
      ],
    }),
  ]);

  if (typeof document !== 'undefined' && typeof document.modelContext?.waitForToolsUntil === 'function') {
    document.modelContext.waitForToolsUntil(registerPromise);
  }
  await registerPromise;

  console.log(`[WebMCP] Registered ${mcp.tools.size} tools across ${mcp.entities.size} entities (${mcp.getBackend()}).`);
  return mcp;
}
