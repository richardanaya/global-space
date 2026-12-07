/**
 * global-space-vegetation — WebGPU/TSL point-based instanced vegetation rendering for Three.js.
 * Requires `WebGPURenderer` from `'three/webgpu'` (auto-falls back to WebGL2).
 */
import type * as THREE from 'three';

export type VegetationKind =
  | 'grass' | 'meadowGrass' | 'dryGrass' | 'fern'
  | 'flower' | 'whiteFlower' | 'purpleFlower'
  | 'bush' | 'shrub' | 'berryBush'
  | 'tree' | 'broadleaf' | 'autumnTree' | 'pine' | 'bamboo'
  | string;

export interface VegetationPoint {
  x?: number;
  y?: number;
  z?: number;
  position?: [number, number, number];
  kind?: VegetationKind;
  scale?: number;
  height?: number;
  width?: number;
  rotation?: number;
  lean?: number;
  leanX?: number;
  leanZ?: number;
  color?: THREE.ColorRepresentation;
}

export interface VegetationMixItem {
  kind: VegetationKind;
  weight?: number;
  density?: number;
  scale?: number | [number, number];
  height?: number | [number, number];
  width?: number | [number, number];
  lean?: number | [number, number];
  color?: THREE.ColorRepresentation;
}

export interface VegetationRole {
  role: string;
  texture: string;
  width: number;
  height: number;
  y?: number;
  planes?: number;
  scale?: number;
  /** Approximate transparent padding from plane bottom to visible pixels, in role-local units. */
  anchorBottom?: number;
}

export interface VegetationKindDefinition {
  label?: string;
  roles: VegetationRole[];
  color?: THREE.ColorRepresentation;
  trunk?: THREE.ColorRepresentation;
  accent?: THREE.ColorRepresentation;
  scale?: [number, number];
  castShadow?: boolean;
}

export const DEFAULT_TEXTURE_URLS: Readonly<Record<string, string>>;
export const DEFAULT_VEGETATION_OPTIONS: Readonly<{
  seed: number;
  textureUrls: typeof DEFAULT_TEXTURE_URLS;
  alphaTest: number;
  sunDirection: [number, number, number];
  windDirection: [number, number];
  windSpeed: number;
  material: {
    roughness: number;
    metalness: number;
    envMapIntensity: number;
  };
  textureFiltering: 'cutout' | 'mipmap';
}>;
export const VEGETATION_KINDS: Readonly<Record<string, VegetationKindDefinition>>;

export interface CreateVegetationPointsOptions {
  count?: number;
  area?: number;
  seed?: number;
  kinds?: VegetationKind[];
  mix?: VegetationMixItem[] | null;
  sample?: ((x: number, z: number, index: number, mixItem: VegetationMixItem) => Partial<VegetationPoint> & { kind?: VegetationKind | null | false }) | null;
}

export function createVegetationPoints(options?: CreateVegetationPointsOptions): VegetationPoint[];

export interface CreateVegetationPointsFromHeightMapOptions {
  heightMap: Float32Array | number[];
  samples: number;
  regionSize: number;
  count?: number;
  seed?: number;
  kinds?: VegetationKind[];
  mix?: VegetationMixItem[] | null;
  filter?: ((point: { x: number; y: number; z: number; index: number; mixItem: VegetationMixItem }) => boolean) | null;
}

export function createVegetationPointsFromHeightMap(options: CreateVegetationPointsFromHeightMapOptions): VegetationPoint[];

export interface VegetationLayerOptions {
  scene?: THREE.Scene | null;
  points?: Array<VegetationPoint | [number, number, number]>;
  kinds?: Record<string, VegetationKindDefinition>;
  textureUrls?: Partial<Record<string, string>>;
  textures?: Record<string, THREE.Texture> | null;
  seed?: number;
  alphaTest?: number;
  sunDirection?: [number, number, number] | THREE.Vector3;
  windDirection?: [number, number] | THREE.Vector2;
  windSpeed?: number;
  /** Deprecated alias for windSpeed. */
  windStrength?: number;
  material?: Partial<{
    roughness: number;
    metalness: number;
    envMapIntensity: number;
  }>;
  textureFiltering?: 'cutout' | 'mipmap';
  onMesh?: ((mesh: THREE.InstancedMesh) => void) | null;
}

export class VegetationLayer {
  scene: THREE.Scene | null;
  points: VegetationPoint[];
  kinds: Record<string, VegetationKindDefinition>;
  textureUrls: Record<string, string>;
  textures: Record<string, THREE.Texture> | null;
  seed: number;
  alphaTest: number;
  sunDirection: THREE.Vector3;
  windDirection: THREE.Vector2;
  windSpeed: number;
  materialOptions: { roughness: number; metalness: number; envMapIntensity: number };
  textureFiltering: 'cutout' | 'mipmap';
  group: THREE.Group;
  constructor(options?: VegetationLayerOptions);
  setPoints(points: Array<VegetationPoint | [number, number, number]>): this;
  addPoints(points: Array<VegetationPoint | [number, number, number]>): this;
  init(): this;
  rebuild(): this;
  update(time?: number): this;
  setSunDirection(direction: [number, number, number] | THREE.Vector3): this;
  setWind(directionOrAngle: number | [number, number] | THREE.Vector2, speed?: number): this;
  setWindDirection(direction: [number, number] | THREE.Vector2): this;
  setWindSpeed(speed: number): this;
  dispose(): void;
}
