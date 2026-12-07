# Global Space — Single-Project Agent Guide

`global-space` is a zero-build, static-served browser virtual world combining Richard Anaya's live `metaverse-*` library stack, rebranded here as `global-space-*`, in a single git repository under `packages/`.

## Repository Layout

```
global-space/
├── index.html             # Main app entry + import map (WebGPURenderer + TSL)
├── playerController.js    # Rapier kinematic character controller + UAL1 locomotion
├── blocks.js              # BlockSummoner (buildable primitives + PBR faces)
├── worldEditor.js         # Blender-style G/R/S modal transforms + GLB import
├── avatarEditor.js        # Ruth2 shape sliders + skin/PBR material editor
├── animEditor.js          # FK + 2-bone IK keyframe editor + BVH export
├── xrTeleport.js          # WebXR parabolic arc teleporter (aim, landing ring, comfort fade)
├── webmcp.js              # W3C WebMCP tools for terrain, water, sky, clouds, celestials, vegetation & entities
├── multiplayer.js         # Serverless copy-paste SDP WebRTC star relay
├── worldIO.js             # JSON world entity import/export
├── scriptWorker.js        # Web Worker sandbox for object onClick scripts
├── agentName.js           # Entity/agent naming helpers
├── panelFade.js           # Editor panel show/hide transitions
└── packages/              # In-repo libraries (imported with full git history)
    ├── terrain/           # global-space-terrain
    ├── sky/               # global-space-sky
    ├── celestial/         # global-space-celestial
    ├── avatar/            # global-space-avatar
    └── vegetation/        # global-space-vegetation (WebGPU / TSL)
```

There is **no `package.json` and no build step** at the repo root.

## In-Repo Packages (`packages/*`)

| Package Dir | `package.json` Name | Version | Exports Entry | Peer `three` | Renderer | Purpose |
|---|---|---|---|---|---|---|
| `packages/terrain` | `global-space-terrain` | `0.4.1` | `./index.js` (`"."`, `"./texture/*"`) | `>=0.160.0` | WebGPU / TSL | Heightfield terrain, 5-layer PBR blending, TSL Gerstner water, brush sculpting |
| `packages/sky` | `global-space-sky` | `0.2.1` | `./index.js` (`"."`) | `^0.185.0` | WebGPU / TSL | Analytic sky dome, sun helpers, IBL sync, 2.5D volume clouds, rain/snow/hail |
| `packages/celestial` | `global-space-celestial` | `0.2.0` | `./index.js` (`"."`) | `>=0.160.0` | WebGPU / TSL | Procedural TSL sky-dome moon, planets, and twinkling stars (`NodeMaterial` + `PointsNodeMaterial`) |
| `packages/avatar` | `global-space-avatar` | `0.2.0` | `./index.js` (`"."`, `"./Avatar"`) | `>=0.184.0` | WebGPU (`three/webgpu`) | Self-contained Ruth2 `Avatar`: shape sliders, BVH/glTF anims, PBR stacks, soft-body physics, lip-sync, blink, attachments |
| `packages/vegetation` | `global-space-vegetation` | `0.2.0` | `./index.js` (`"."`) | `^0.185.0` | WebGPU / TSL | Point-based instanced sprite vegetation (15 kinds: grasses, flowers, ferns, shrubs, bushes, trees, pines, bamboo) |

Notes on packages:
- Each package keeps its `version`, `exports`, `files`, licenses, and published API intact; only the npm `name` is rebranded (`metaverse-*` → `global-space-*`) so it can still be published to npm independently in the future.
- **License split:** authored JS/TS and textures are MIT; `packages/avatar/models/*.glb` (Ruth2 meshes) are **AGPL-3.0** (`packages/avatar/ASSET_LICENSES.md`, `packages/avatar/licenses/AGPL-3.0.txt`); `packages/avatar/anims/UAL1_Standard.glb` and `UAL2_Standard.glb` are CC0-1.0. Keep those license files intact.
- Sub-packages' own `example/` and `examples/` directories are preserved for reference. They are not required for the world to run; `packages/vegetation/example/{simple,editor}` have been updated to `WebGPURenderer` at `three@0.185.0`, while other sub-packages' standalone HTML import maps still point `three` at jsDelivr CDN (unpinned or `three@0.184.0`).

## Module Resolution, Asset URLs & Three.js Pin

`index.html` resolves all bare package specifiers through its native `<script type="importmap">`:

- **Local in-repo packages:**
  - `"global-space-avatar"` → `"./packages/avatar/index.js"`
  - `"global-space-terrain"` → `"./packages/terrain/index.js"`
  - `"global-space-sky"` → `"./packages/sky/index.js"`
  - `"global-space-celestial"` → `"./packages/celestial/index.js"`
  - `"global-space-vegetation"` → `"./packages/vegetation/index.js"`
- **CDN pins (jsDelivr):**
  - `"three"` → `https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.webgpu.js`
  - `"three/webgpu"` → `https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.webgpu.js`
  - `"three/tsl"` → `https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.tsl.js`
  - `"three/addons/"` → `https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/`
  - `"@dimforge/rapier3d-compat"` → `https://cdn.jsdelivr.net/npm/@dimforge/rapier3d-compat@0.19.3/rapier.mjs`

Why `"three"` itself maps to `three.webgpu.js`: modules importing `'three'` and modules importing `'three/webgpu'` must share a single `THREE` runtime instance. Pinning `0.185.0` satisfies every package's peer dependency range (including `global-space-sky`'s `^0.185.0` and `global-space-avatar`'s `>=0.184.0`).

**Local asset paths used by the world:**
- `index.html`: `AVATAR_MODELS = './packages/avatar/models/'`, `TEXTURE_BASE = './packages/terrain/texture'`, `SKY_TEXTURE_BASE = './packages/sky/textures'`
- `packages/vegetation/index.js`: `DEFAULT_TEXTURE_URLS` resolves `./textures/*.png` via `new URL(..., import.meta.url).href` and lazily loads only textures referenced by active vegetation buckets
- `playerController.js`, `multiplayer.js`, `worldIO.js`: `LOCO_GLB = new URL('./packages/avatar/anims/UAL1_Standard.glb', import.meta.url).href`

## Running Locally

Serve the repository root over HTTP (ES modules and asset fetches fail on `file://`):

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080/` in a WebGPU-capable browser.

- **Immediate edits:** Because there is no build or bundling step, editing any file in the root or inside `packages/*` takes effect immediately on browser reload.
- **Slow framerate tip:** If WebGPU performance is poor in Chrome, enable **"Use graphics acceleration when available"** in `chrome://settings/system` and restart Chrome.

## WebXR (Immersive VR)

`index.html` drives VR through WebGPURenderer's XR manager. The top-right orbital menu shows **Enter WebXR** when `navigator.xr.isSessionSupported('immersive-vr')` is true (HTTPS or `localhost` is required). A `local-floor` session is requested, the camera is parented to an XR rig that follows the player capsule, and the post-processing pipeline is bypassed while presenting so each eye gets a direct stereo render.

Controls in VR:
- **Trigger** — hold to aim the parabolic arc teleporter, release to land. The beam raycasts the live Rapier world, so terrain, the science-platform deck, and built blocks are all valid surfaces. Aim at a walkable spot (cyan ring) to teleport; water, steep walls, out-of-range, and off-map targets glow red and are rejected. A landing ripple, comfort fade, and controller haptics fire on success.
- **Grip** — run.
- **A/X** — jump; hold to take off into flight.
- **Left stick** — move/turn; **right stick** — snap turn (up/down while flying).
- **B/Y** — exit the session; **thumbstick press** — toggle flight.
- The local avatar body, DOM HUD, and menu are hidden while presenting; remote avatars and the world stay live.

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

The original five standalone GitHub repositories (`richardanaya/metaverse-terrain`, `richardanaya/metaverse-sky`, `richardanaya/metaverse-celestial`, `richardanaya/metaverse-avatar`, `richardanaya/metaverse-vegetation`) and their sibling checkouts in `/workspace/metaverse/` still exist as upstream/source copies, but active development now happens inside `global-space/packages/*` under the rebranded local package names (`global-space-terrain`, `global-space-sky`, `global-space-celestial`, `global-space-avatar`, `global-space-vegetation`). Because full subtree history was preserved without squashing, `git subtree split` remains available if changes ever need to be exported back to a standalone repo. Each package's `package.json` `repository`/`homepage`/`bugs` URLs still point at the original upstream GitHub repositories.

## Vegetation (WebGPU/TSL) & World Integration

`packages/vegetation` (`global-space-vegetation` `0.2.0`) is ported to Three.js `0.185.0` WebGPU/TSL and used directly by `index.html` (the former local stand-in `globalSpaceGrass.js` has been removed):
- **Renderer & materials:** Uses `THREE.MeshStandardNodeMaterial` (`three/webgpu` + `three/tsl`) with `alphaTest: 0.42`, `DoubleSide`, and lazy on-demand texture loading resolved via `import.meta.url`. Runs identically under `WebGPURenderer`'s WebGPU and WebGL2 fallback backends.
- **Instancing & wind sway (`positionNode`):** Each `(kind, role, texture, dimensions)` bucket builds one `THREE.InstancedMesh` with `instanceMatrix`, jittered `instanceColor`, and an `InstancedBufferAttribute` (`aInstanceOrigin`, vec3) read via `instancedBufferAttribute(...)`. Because `InstancedMesh` transforms `positionLocal` before `material.positionNode` runs in Three.js 0.185, `positionNode` computes height above each plant's root (`max(positionLocal.y - aOrigin.y, 0)`) and spatial sway phase from `aOrigin.xz`, displacing `positionLocal.xz` along layer-level TSL uniforms (`uTime`, `uWindDirection`, `uWindSpeed`, with `0.25×` damping on `'branch'` roles).
- **Sun lighting & alpha cutout (`colorNode`):** Samples `texture(map, uv())` and applies half-Lambert wrap tinting (`mix(0.72, 1.12, saturate(dot(normalize(normalWorld), normalize(uSunDirection)) * 0.5 + 0.5))`); `MeshStandardNodeMaterial` automatically multiplies `mesh.instanceColor` and discards fragments with `alpha <= alphaTest`.
- **World scatter & terrain-edit regeneration:** `index.html` scatters a meadow mix (`grass`, `meadowGrass`, `fern`, `flower`, `whiteFlower`, `purpleFlower`, `bush`, `shrub`, seed `42`, 32,000 candidates) via `createVegetationPointsFromHeightMap`, filtered strictly to `terrain.textureHeights.grassStart..grassEnd`, above `terrain.waterLevel + 0.08`, and `slopeNormalY >= 0.80`. Both `terrain.emitHeightmapChange` and `terrain.setTextureHeights` are wrapped with an 80ms debounced `scheduleVegetationRebuild()` hook so sculpting, water/layer slider drags in `TerrainEditor`, and `WorldIO` imports automatically regenerate vegetation. Sun direction and wind are synced via `syncEnvironmentLighting()` and `syncWorldWind()`, and `vegetation.update(clock.elapsedTime)` runs each frame.
