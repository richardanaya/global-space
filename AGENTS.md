# Metaverse World — Single-Project Agent Guide

`metaverse-world` is a zero-build, static-served browser virtual world combining Richard Anaya's live `metaverse-*` library stack in a single git repository under `packages/`.

## Repository Layout

```
metaverse-world/
├── index.html             # Main app entry + import map (WebGPURenderer + TSL)
├── playerController.js    # Rapier kinematic character controller + UAL1 locomotion
├── blocks.js              # BlockSummoner (buildable primitives + PBR faces)
├── worldEditor.js         # Blender-style G/R/S modal transforms + GLB import
├── terrainEditor.js       # Height/texture brush editor for TerrainRegion
├── avatarEditor.js        # Ruth2 shape sliders + skin/PBR material editor
├── animEditor.js          # FK + 2-bone IK keyframe editor + BVH export
├── skyEditor.js           # Atmosphere, clouds, wind, precipitation UI
├── multiplayer.js         # Serverless copy-paste SDP WebRTC star relay
├── worldIO.js             # JSON world entity import/export
├── metaverseGrass.js      # Local WebGPU/TSL ProceduralGrass stand-in
├── scriptWorker.js        # Web Worker sandbox for object onClick scripts
├── agentName.js           # Entity/agent naming helpers
├── panelFade.js           # Editor panel show/hide transitions
└── packages/              # In-repo libraries (imported with full git history)
    ├── terrain/           # metaverse-terrain
    ├── sky/               # metaverse-sky
    ├── celestial/         # metaverse-celestial
    ├── avatar/            # metaverse-avatar
    └── vegetation/        # metaverse-vegetation (WebGL, not yet ported)
```

There is **no `package.json` and no build step** at the repo root.

## In-Repo Packages (`packages/*`)

| Package Dir | `package.json` Name | Version | Exports Entry | Peer `three` | Renderer | Purpose |
|---|---|---|---|---|---|---|
| `packages/terrain` | `metaverse-terrain` | `0.4.1` | `./index.js` (`"."`, `"./texture/*"`) | `>=0.160.0` | WebGPU / TSL | Heightfield terrain, 5-layer PBR blending, TSL Gerstner water, brush sculpting |
| `packages/sky` | `metaverse-sky` | `0.2.1` | `./index.js` (`"."`) | `^0.185.0` | WebGPU / TSL | Analytic sky dome, sun helpers, IBL sync, 2.5D volume clouds, rain/snow/hail |
| `packages/celestial` | `metaverse-celestial` | `0.2.0` | `./index.js` (`"."`) | `>=0.160.0` | WebGPU / TSL | Procedural TSL sky-dome moon, planets, and twinkling stars (`NodeMaterial` + `PointsNodeMaterial`) |
| `packages/avatar` | `metaverse-avatar` | `0.2.0` | `./index.js` (`"."`, `"./Avatar"`) | `>=0.184.0` | WebGPU (`three/webgpu`) | Self-contained Ruth2 `Avatar`: shape sliders, BVH/glTF anims, PBR stacks, soft-body physics, lip-sync, blink, attachments |
| `packages/vegetation` | `metaverse-vegetation` | `0.1.0` | `./index.js` (`"."`) | `>=0.160.0` | **WebGL** (`onBeforeCompile`) | Point-based instanced sprite vegetation (15 kinds: grasses, flowers, shrubs, trees, pines, bamboo). Unported; not loaded by `index.html` yet |

Notes on packages:
- Each package retains its original `package.json` name, version, `exports`, `files`, and licenses intact so it can still be published to npm independently in the future.
- **License split:** authored JS/TS and textures are MIT; `packages/avatar/models/*.glb` (Ruth2 meshes) are **AGPL-3.0** (`packages/avatar/ASSET_LICENSES.md`, `packages/avatar/licenses/AGPL-3.0.txt`); `packages/avatar/anims/UAL1_Standard.glb` and `UAL2_Standard.glb` are CC0-1.0. Keep those license files intact.
- Sub-packages' own `example/` and `examples/` directories are preserved untouched for reference. They are not required for the world to run; their standalone HTML import maps still point `three` at jsDelivr CDN (unpinned or `three@0.184.0`).

## Module Resolution, Asset URLs & Three.js Pin

`index.html` resolves all bare package specifiers through its native `<script type="importmap">`:

- **Local in-repo packages:**
  - `"metaverse-avatar"` → `"./packages/avatar/index.js"`
  - `"metaverse-terrain"` → `"./packages/terrain/index.js"`
  - `"metaverse-sky"` → `"./packages/sky/index.js"`
  - `"metaverse-celestial"` → `"./packages/celestial/index.js"`
  - `"metaverse-vegetation"` → `"./packages/vegetation/index.js"`
- **CDN pins (jsDelivr):**
  - `"three"` → `https://cdn.jsdelivr.net/npm/three@0.185.0/build/three.webgpu.js`
  - `"three/webgpu"` → `https://cdn.jsdelivr.net/npm/three@0.185.0/build/three.webgpu.js`
  - `"three/tsl"` → `https://cdn.jsdelivr.net/npm/three@0.185.0/build/three.tsl.js`
  - `"three/addons/"` → `https://cdn.jsdelivr.net/npm/three@0.185.0/examples/jsm/`
  - `"@dimforge/rapier3d-compat"` → `https://cdn.jsdelivr.net/npm/@dimforge/rapier3d-compat@0.19.3/rapier.mjs`

Why `"three"` itself maps to `three.webgpu.js`: modules importing `'three'` and modules importing `'three/webgpu'` must share a single `THREE` runtime instance. Pinning `0.185.0` satisfies every package's peer dependency range (including `metaverse-sky`'s `^0.185.0` and `metaverse-avatar`'s `>=0.184.0`).

**Local asset paths used by the world:**
- `index.html`: `AVATAR_MODELS = './packages/avatar/models/'`, `TEXTURE_BASE = './packages/terrain/texture'`, `SKY_TEXTURE_BASE = './packages/sky/textures'`
- `playerController.js`, `multiplayer.js`, `worldIO.js`: `LOCO_GLB = new URL('./packages/avatar/anims/UAL1_Standard.glb', import.meta.url).href`

## Running Locally

Serve the repository root over HTTP (ES modules and asset fetches fail on `file://`):

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080/` in a WebGPU-capable browser.

- **Immediate edits:** Because there is no build or bundling step, editing any file in the root or inside `packages/*` takes effect immediately on browser reload.
- **Slow framerate tip:** If WebGPU performance is poor in Chrome, enable **"Use graphics acceleration when available"** in `chrome://settings/system` and restart Chrome.

## Git History (`git subtree`)

All five libraries were imported from their local sibling repositories using `git subtree add --prefix=packages/<name> <source> <branch>` **without** `--squash`, preserving every original commit (SHA, author, date, message):

| Package | Upstream Commits | Subtree Merge Commit |
|---|---|---|
| `packages/terrain` | 32 | `d8ecae9` |
| `packages/sky` | 22 | `23d0fb7` |
| `packages/celestial` | 7 | `b42802f` |
| `packages/avatar` | 7 | `de0d1ad` |
| `packages/vegetation` | 1 | `e6f1dfa` |

How to inspect package history:
- Commits touching `packages/<name>/` in this repo (including the subtree import and any future monorepo edits):
  ```bash
  git log --oneline -- packages/terrain
  ```
- Full pre-import upstream history (with original root-level commit SHAs preserved on the subtree merge's 2nd parent):
  ```bash
  git log --oneline d8ecae9^2          # terrain (32 commits)
  git log --oneline 23d0fb7^2          # sky (22 commits)
  git log --oneline b42802f^2          # celestial (7 commits)
  git log --oneline de0d1ad^2          # avatar (7 commits)
  git log --oneline e6f1dfa^2          # vegetation (1 commit)
  ```
- Follow a single file across the subtree boundary into its original repo history:
  ```bash
  git log -m --follow --oneline -- packages/terrain/index.js
  ```
- View the combined DAG:
  ```bash
  git log --oneline --graph
  ```

## Standalone Upstream Repos

The original five standalone GitHub repositories (`richardanaya/metaverse-terrain`, `metaverse-sky`, `metaverse-celestial`, `metaverse-avatar`, `metaverse-vegetation`) and their sibling checkouts in `/workspace/metaverse/` still exist as upstream/source copies, but active development now happens inside `metaverse-world/packages/*`. Because full subtree history was preserved without squashing, `git subtree split` remains available if changes ever need to be exported back to a standalone repo.

## Vegetation Status & WebGPU/TSL Port Plan

`metaverse-world` currently renders grass using its local WebGPU/TSL stand-in `./metaverseGrass.js` (`ProceduralGrass`), scattering instanced cross-blade tufts across `metaverse-terrain`'s `textureHeights.grassStart..grassEnd` band.

`packages/vegetation/index.js` (`metaverse-vegetation` `0.1.0`) is brought into the repo unmodified and is **still WebGL-only**:
- It imports `THREE` from `'three'` and `mergeGeometries` from `'three/addons/utils/BufferGeometryUtils.js'`.
- `VegetationLayer._build()` groups input `VegetationPoint[]` records by `(kind, role, texture, dimensions)` across 15 `VEGETATION_KINDS`, builds merged crossed `PlaneGeometry` sprite cards (`crossedPlaneGeometry`), and creates one `THREE.InstancedMesh` per bucket with per-instance matrices (`setMatrixAt`) and jittered per-instance colors (`setColorAt`).
- `makeMaterial()` creates a `THREE.MeshStandardMaterial` (`alphaTest: 0.42`, `DoubleSide`) and patches it via **`onBeforeCompile` GLSL**:
  - Vertex (`#include <begin_vertex>`): uniforms `uTime`, `uWindDirection`, `uWindSpeed` drive `sway = sin(uTime * 1.7 + instanceMatrix[3].x * 0.31 + instanceMatrix[3].z * 0.23)` and displace `transformed.xz += normalize(uWindDirection) * sway * uWindSpeed * position.y` (with `0.25×` damping on `'branch'` roles).
  - Fragment (`#include <color_fragment>`): uniform `uSunDirection` tints `diffuseColor.rgb *= mix(0.72, 1.12, clamp(dot(normalize(vNormal), normalize(uSunDirection)) * 0.5 + 0.5, 0.0, 1.0))`.
  - Runtime setters (`update`, `setSunDirection`, `setWindDirection`, `setWindSpeed`) mutate `material.userData.shader.uniforms.*`, which `WebGPURenderer` does not execute.

### What a WebGPU/TSL Port Will Take
1. **Imports & material:** Switch `packages/vegetation/index.js` to import from `'three/webgpu'` and `'three/tsl'`, replacing `MeshStandardMaterial` + `onBeforeCompile` with `THREE.MeshStandardNodeMaterial`.
2. **TSL uniforms:** Create TSL `uniform()` nodes (`uTime`, `uWindDirection`, `uWindSpeed`, `uSunDirection`) stored directly on the material/layer so `update()` and setters update `.value` without waiting for `onBeforeCompile`.
3. **Wind sway in `positionNode`:** Compute the sinusoidal sway in TSL using world/instance translation (from `instanceMatrix` / `modelWorldMatrix` or an instanced attribute) scaled by `positionLocal.y` and per-role wind factor (`0.25` for branches), adding to `positionLocal.xz`.
4. **Sun wrap lighting & instanced colors in `colorNode`:** Sample the sprite `texture(map)`, preserve `alphaTest` cutout and `instanceColor` tinting, and apply the half-Lambert `mix(0.72, 1.12, saturate(dot(normalWorld, normalize(uSunDirection)).mul(0.5).add(0.5)))` modulation via TSL nodes.
5. **Asset URLs:** Resolve `DEFAULT_TEXTURE_URLS` via `new URL('./textures/...', import.meta.url).href` (or pass a `textureUrls` map from `index.html` pointing to `./packages/vegetation/textures/...`) so sprite PNGs load cleanly from the world root.
6. **World integration:** Replace `./metaverseGrass.js` (`ProceduralGrass`) in `index.html` with `VegetationLayer` + `createVegetationPointsFromHeightMap` driven by `TerrainRegion`'s heightmap, `textureHeights`, sun direction, and `metaverse-sky` wind settings.
