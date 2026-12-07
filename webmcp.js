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
  player,
  camera,
  controls,
  skyEditor,
  celestialBodies,
  clouds,
  precipitation,
  renderer,
  dofPass,
  setDofEnabled,
  syncWorldWind,
}) {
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
    terrainRoughnessIntensity: terrain.terrainRoughnessIntensity,
  });

  const getOceanState = () => ({
    enabled: terrain.waterEnabled,
    waterLevel: terrain.waterLevel,
    waterDarkness: terrain.waterDarkness,
    waterIOR: terrain.waterMesh?.material?.uniforms?.uWaterIOR?.value ?? 1.333,
    refractionEnabled: terrain.refractionEnabled,
    windSpeed: terrain.windSpeed,
    windDirection: [...terrain.windDirection],
    hasOceanSkirt: Boolean(terrain.oceanSkirtMesh),
  });

  const registerPromise = Promise.all([
    // --- World Registry Entity ---
    mcp.registerEntity('world', {
      type: 'world',
      description: 'Top-level metaverse entity directory.',
      getState: () => ({ backend: mcp.getBackend(), entityCount: mcp.entities.size }),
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
          description: 'Update terrain elevation thresholds (water, sand, grass, rock, snow), blend width, or wet sand height.',
          inputSchema: {
            type: 'object',
            properties: {
              waterLevel: { type: 'number', minimum: -10, maximum: 48 },
              sandMax: { type: 'number', minimum: 0, maximum: 48 },
              grassStart: { type: 'number', minimum: 0, maximum: 48 },
              grassEnd: { type: 'number', minimum: 0, maximum: 48 },
              rockStart: { type: 'number', minimum: 0, maximum: 48 },
              snowStart: { type: 'number', minimum: 0, maximum: 48 },
              blendWidth: { type: 'number', minimum: 0.5, maximum: 12 },
              wetSandHeight: { type: 'number', minimum: 0, maximum: 4 },
              normalStrength: { type: 'number', minimum: 0, maximum: 2.5 },
            },
          },
          async execute(args = {}) {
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
            if (typeof args.wetSandHeight === 'number') terrain.setWetSandHeight(args.wetSandHeight);
            if (typeof args.normalStrength === 'number') terrain.setNormalStrength(args.normalStrength);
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

    // --- Sky Entity ---
    mcp.registerEntity('sky', {
      type: 'sky',
      description: 'Physical Rayleigh/Mie/Ozone atmospheric sky, sun angle, 3D volumetric clouds (ground-view & fly-through), and precipitation.',
      getState: () => ({
        elevation: skyEditor?.elevation ?? null,
        azimuth: skyEditor?.azimuth ?? null,
        exposure: renderer?.toneMappingExposure ?? null,
        clouds: clouds ? clouds.getAtmosphereSettings() : null,
        precipitation: precipitation?.params?.type ?? 'none',
      }),
      tools: [
        {
          name: 'sky_set_state',
          description: 'Set sun elevation/azimuth, exposure, volumetric cloud parameters (coverage, altitude, type, cirrus, darkness, opacity), or weather precipitation.',
          inputSchema: {
            type: 'object',
            properties: {
              elevation: { type: 'number', minimum: -20, maximum: 90 },
              azimuth: { type: 'number', minimum: -180, maximum: 180 },
              exposure: { type: 'number', minimum: 0.1, maximum: 2.0 },
              cloudsEnabled: { type: 'boolean' },
              cloudCoverage: { type: 'number', minimum: 0.0, maximum: 1.2 },
              cloudOpacity: { type: 'number', minimum: 0, maximum: 1 },
              cloudAltitude: { type: 'number', minimum: 55, maximum: 220 },
              cloudType: { type: 'number', minimum: 0, maximum: 1 },
              cloudBanks: { type: 'number', minimum: 0, maximum: 1 },
              cloudCirrus: { type: 'number', minimum: 0, maximum: 1 },
              cloudDarkness: { type: 'number', minimum: 0, maximum: 1 },
              cloudHoles: { type: 'number', minimum: 0, maximum: 1 },
              cloudDrawDistance: { type: 'number', minimum: 180, maximum: 900 },
              precipitation: { type: 'string', enum: ['none', 'rain', 'snow', 'hail'] },
            },
          },
          async execute(args = {}) {
            if (skyEditor) {
              let sunDirty = false;
              if (typeof args.elevation === 'number') { skyEditor.elevation = args.elevation; sunDirty = true; }
              if (typeof args.azimuth === 'number') { skyEditor.azimuth = args.azimuth; sunDirty = true; }
              if (sunDirty) skyEditor._updateSun();
            }
            if (typeof args.exposure === 'number' && renderer) {
              renderer.toneMappingExposure = args.exposure;
            }
            if (clouds) {
              const cloudPatch = {};
              if (typeof args.cloudsEnabled === 'boolean') cloudPatch.cloudsEnabled = args.cloudsEnabled;
              for (const k of ['cloudCoverage', 'cloudOpacity', 'cloudAltitude', 'cloudType', 'cloudBanks', 'cloudCirrus', 'cloudDarkness', 'cloudHoles', 'cloudDrawDistance']) {
                if (typeof args[k] === 'number') cloudPatch[k] = args[k];
              }
              if (Object.keys(cloudPatch).length) clouds.applyAtmosphereSettings(cloudPatch);
            }
            if (typeof args.precipitation === 'string' && precipitation) {
              precipitation.setPrecipitation({ type: args.precipitation });
            }
            return mcpResult({
              elevation: skyEditor?.elevation,
              azimuth: skyEditor?.azimuth,
              exposure: renderer?.toneMappingExposure,
              clouds: clouds ? clouds.getAtmosphereSettings() : null,
              precipitation: precipitation?.params?.type,
            });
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
      description: 'First-principles opaque 3D botanical vegetation (arched grass carpets, coastal sea-oats, clustered wildflower drifts, rosette ferns, sculpted shrubs) with traveling wind waves and avatar parting.',
      getState: () => (vegetation?.getStats ? vegetation.getStats() : null),
      tools: [
        {
          name: 'vegetation_set_state',
          description: 'Toggle vegetation visibility, adjust instance density scale (0.1..1.0), or scale traveling wind gust sway (0..3.0).',
          inputSchema: {
            type: 'object',
            properties: {
              visible: { type: 'boolean' },
              densityScale: { type: 'number', minimum: 0.1, maximum: 1.0 },
              windGustScale: { type: 'number', minimum: 0.0, maximum: 3.0 },
            },
          },
          async execute(args = {}) {
            if (!vegetation) return mcpResult({ error: 'vegetation unavailable' });
            if (typeof args.visible === 'boolean') vegetation.setVisible(args.visible);
            if (typeof args.densityScale === 'number') vegetation.setDensity(args.densityScale);
            if (typeof args.windGustScale === 'number') vegetation.setWindGust(args.windGustScale);
            return mcpResult(vegetation.getStats());
          },
        },
      ],
    }),

    // --- Camera Entity ---
    mcp.registerEntity('camera', {
      type: 'camera',
      description: 'World observer camera and depth-of-field control.',
      getState: () => ({
        position: camera.position.toArray(),
        target: controls.target.toArray(),
        fov: camera.fov,
        dofEnabled: Boolean(dofPass?.enabled),
      }),
      tools: [
        {
          name: 'camera_look_at',
          description: 'Position the camera at [x, y, z] focused on target [x, y, z], optionally toggling depth of field.',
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
            if (typeof fov === 'number') {
              camera.fov = THREE.MathUtils.clamp(fov, 25, 95);
              camera.updateProjectionMatrix();
            }
            if (typeof dofEnabled === 'boolean') {
              setDofEnabled?.(dofEnabled);
            }
            controls.update();
            return mcpResult({
              position: camera.position.toArray(),
              target: controls.target.toArray(),
              fov: camera.fov,
              dofEnabled: Boolean(dofPass?.enabled),
            });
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
