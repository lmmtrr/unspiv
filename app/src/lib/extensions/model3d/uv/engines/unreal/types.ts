export interface UnrealBone {
  name: string;
  parent?: number;
  rotation: [number, number, number, number];
  translation: [number, number, number];
  scale: [number, number, number];
}
export type UnrealSocket = UnrealBone & { bone: string };
export interface UnrealMaterialInfo {
  name: string;
  parents: string[];
  textures: Array<{ name: string; texture: string }>;
  scalars: Array<{ name: string; value: number }>;
  vectors: Array<{ name: string; value: [number, number, number, number] }>;
  blend_mode: string | null;
  two_sided: boolean | null;
  shading_model: string | null;
  opacity_mask_clip_value: number | null;
}
export interface GlowLayer {
  texture: string;
  tiling: [number, number, number, number];
  color: [number, number, number];
  power: number;
}
export interface UnrealMaterialSlot {
  slot_name: string;
  material: string | null;
  info?: UnrealMaterialInfo | null;
  baseColor?: string | null;
  lineColor?: string | null;
  surface?: string | null;
  cutout?: string | null;
  glows?: GlowLayer[];
}
export interface UnrealBlendAxis {
  name: string;
  min: number;
  max: number;
}
export interface UnrealChoice {
  name: "section" | "slot";
  options: string[];
}
export interface UnrealAnimationEntry {
  path: string;
  name: string;
  skeleton: string | null;
  num_frames: number;
  length: number;
  hasBoneTracks: boolean;
  curves: string[];
  additive: string | null;
  axes?: UnrealBlendAxis[];
  choices?: UnrealChoice[];
}
export interface UnrealRetarget {
  mode: number;
  source: number[];
}
export interface UnrealAnimationSamples {
  name: string;
  num_frames: number;
  length: number;
  bones: string[];
  channels: Array<[boolean, boolean, boolean]>;
  curves: string[];
  loop_frame?: number | null;
  retargets?: Array<UnrealRetarget | null>;
  samples: Float32Array;
}
export interface UnrealTexture {
  path: string;
  width: number;
  height: number;
  format: string;
  pixels: Uint8Array;
}
export interface UnrealPlacement {
  host: string | null;
  bone: string | null;
  translation: [number, number, number];
  rotation: [number, number, number, number];
  scale: [number, number, number];
}
export interface UnrealLight {
  kind: "directional" | "point" | "spot" | "sky";
  position: [number, number, number];
  direction: [number, number, number];
  color: [number, number, number];
  range: number;
  exponent: number;
  cone: [number, number];
  channels: number;
  sky: Record<"up" | "side" | "down", [number, number, number]> | null;
}
export interface UnrealFog {
  layers: [UnrealFogLayer, UnrealFogLayer];
  color: [number, number, number];
  opacity: number;
  start: number;
  cutoff: number;
  glow: [number, number, number];
  glow_exponent: number;
  glow_start: number;
}
export interface UnrealFogLayer {
  density: number;
  falloff: number;
  height: number;
}
export interface UnrealMesh {
  id: string;
  isStatic: boolean;
  name: string;
  path: string;
  placement?: UnrealPlacement | null;
  copies?: number[];
  channels?: number | null;
  version: string;
  skeleton: string | null;
  sockets: UnrealSocket[];
  physicsBones: string[];
  bones: UnrealBone[];
  materials: UnrealMaterialSlot[];
  sections: Array<{ material_index: number; first_index: number; index_count: number }>;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  uvs2?: Float32Array;
  indices: Uint32Array;
  skinIndices: Uint32Array;
  skinWeights: Float32Array;
  morphNames: string[];
  morphCounts: number[];
  morphData: Float32Array;
}
export interface UnrealLoadResult {
  envId: number;
  meshes: UnrealMesh[];
  lights?: UnrealLight[];
  fog?: UnrealFog | null;
  sockets: UnrealSocket[];
  textures: UnrealTexture[];
  animations: UnrealAnimationEntry[];
  errors: string[];
  needsMappings: boolean;
}
export interface UnrealFileData {
  envId: number;
  meshes: UnrealMesh[];
  lights?: UnrealLight[];
  fog?: UnrealFog | null;
  sockets: UnrealSocket[];
  textures: UnrealTexture[];
  animations: UnrealAnimationEntry[];
}
