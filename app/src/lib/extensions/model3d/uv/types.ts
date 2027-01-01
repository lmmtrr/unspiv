import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { MaterialTrack, VisibilityTrack, PropertyBinding } from "./property_tracks";
import type { CameraPose } from "./shot_camera";
import type { FollowMode } from "./camera_follow";
import type { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { ShaderStyle } from "./shader_style";
import type { StatePlayer } from "./state_machine";
import type { LoadedTimeline } from "./timeline";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { Material } from "@babylonjs/core/Materials/material";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { Observer } from "@babylonjs/core/Misc/observable";
import type { Scene } from "@babylonjs/core/scene";
import type { Bone } from "@babylonjs/core/Bones/bone";
import type { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import type { GenericPartAttachment } from "./bone_system";
import type { Constraint, ConstraintTrack } from "./constraints";
import type { SpriteLayer, SpriteTrack } from "./sprites";
import type { DynamicBoneSystem } from "./dynamic_bone";
export type PathId = string;
export type JSONValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | JSONValue[]
  | { [key: string]: JSONValue };
export type UnityObject = Record<string, JSONValue>;
export interface MeshResponse {
  vertices?: Float32Array | null;
  normals?: Float32Array | null;
  uv0?: Float32Array | null;
  uv1?: Float32Array | null;
  indices?: Uint32Array | null;
  skinIndices?: Uint32Array | null;
  skinWeights?: Float32Array | null;
  shapeVertices?: Float32Array | null;
  colors?: Float32Array | null;
  tangents?: Float32Array | null;
}
export interface TextureMeta {
  path_id?: string | null;
  raw_path_id?: string | null;
  m_Width?: number;
  m_Height?: number;
  m_ColorSpace?: number;
  image_data?: string | Uint8Array | null;
  sourceFileName?: string;
  sourceFileIndex?: number;
  name?: string;
  m_Name?: string;
}
export interface MeshMeta {
  path_id?: string | null;
  raw_path_id?: string | null;
  m_VertexCount?: number;
  m_Vertices?: Float32Array | number[] | null;
  m_Normals?: Float32Array | number[] | null;
  m_Indices?: Uint32Array | number[] | null;
  m_UV0?: Float32Array | number[] | null;
  m_UV1?: Float32Array | number[] | null;
  m_Colors?: Float32Array | null;
  m_Tangents?: Float32Array | null;
  m_Skin?: Array<{
    boneIndex: [number, number, number, number];
    weight: [number, number, number, number];
  }> | null;
  m_BindPose?: Array<{ m?: number[] } | number[]> | null;
  m_BoneNameHashes?: number[] | null;
  m_IndexFormat?: number;
  m_Shapes?: {
    shapes?: Array<{
      vertexCount?: number;
      firstVertex?: number;
      hasNormals?: boolean | number;
      vertices?: Array<{
        vertex?: { x: number; y: number; z: number };
        normal?: { x: number; y: number; z: number };
      }>;
    }>;
    channels?: Array<{
      name?: string;
      nameHash?: number;
      frameIndex?: number;
      frameCount?: number;
    }>;
  } | null;
  m_ShapeVertices?: Float32Array | null;
  skinBones?: Uint32Array | null;
  skinWeights255?: Float32Array | null;
  m_SubMeshes?: Array<{
    firstByte?: number;
    indexCount?: number;
    topology?: number;
    baseVertex?: number;
    firstVertex?: number;
    vertexCount?: number;
    localAABB?: {
      m_Center?: { x: number; y: number; z: number };
      m_Extent?: { x: number; y: number; z: number };
    };
  }> | null;
  sourceFileName?: string;
  sourceFileIndex?: number;
  name?: string;
}
export interface AssetInfo {
  assets: Record<string, string[]>;
  object_assets: Record<string, string>;
}
export interface LoadedFile {
  fileIndex?: number;
  name?: string;
  engine: string;
  engineData?: unknown;
  objects: UnityObject[];
  hash?: Record<string, string>;
  assetInfo?: AssetInfo | null;
  idSuffix?: string;
  isExpanded?: boolean;
  part?: boolean;
  referenced?: string[];
  modelFileObjects?: string[];
  bundleObjects?: string[];
}
export interface AnimationClipItem {
  name: string;
  engine: string;
  clipData: UnityObject;
  companions?: AnimationClipItem[];
  timeline?: LoadedTimeline;
  player?: StatePlayer;
}
export interface ViewerState {
  loadedFiles: LoadedFile[];
  allObjects: UnityObject[];
  allObjectHash: Map<string, string>;
  currentAnimationData: AnimationData | null;
  animationClips: AnimationClipItem[];
  animationPlaying: boolean;
  animationObserver: Observer<Scene> | null;
  animationLoop: boolean;
  animationSpeed: number;
  createdMeshes: Mesh[];
  genericPartAttachments: GenericPartAttachment[];
  animatorsByGameObjectId: Map<string, UnityObject>;
  avatarsByPathId: Map<string, UnityObject>;
  morphFieldNames: Map<number, string>;
  transformsByGameObjectId: Map<string, UnityObject>;
  transformsByPathId: Map<string, UnityObject>;
  transformNodesByPathId: Map<string, TransformNode>;
  showSkeletons: boolean;
  showOutlines: boolean;
  skeletonViewers: Array<{ dispose: () => void }>;
  dynamicBonesEnabled: boolean;
  footIk: boolean;
  shotCameraEnabled: boolean;
  cameraFollow: FollowMode;
  followOffset: Vector3;
  shotMargin: number;
  shotObserver: Observer<Scene> | null;
  shotRestoreObserver: Observer<Scene> | null;
  constraints: Constraint[];
  sprites: SpriteLayer[];
  constraintObserver: Observer<Scene> | null;
  levelLightsEnabled: boolean;
  levelFogEnabled: boolean;
  wetness: number;
  showerOn: boolean;
  shaderStyle: ShaderStyle;
  wetClock: number | null;
  dynamicBones: DynamicBoneSystem[];
  cloths: DynamicBoneSystem[];
  dynamicBoneObserver: Observer<Scene> | null;
  dynamicBoneResetObserver: Observer<Scene> | null;
  morphOverrides: Set<MorphTarget>;
  morphRestInfluences: Map<MorphTarget, number>;
  materialCache: Map<string, Material>;
  textureCache: Map<string, Texture>;
  rawTextureCache: Map<string, Promise<Uint8Array | null>>;
  _warnedEmptyAnim?: boolean;
  clearState(): void;
}
export interface AnimationCurveKey {
  time: number;
  frame: number;
  value: number;
  cubic?: [number, number, number];
  bezier?: [number, number, number, number];
}
export interface MuscleCurveItem {
  axis: string;
  curve: AnimationCurveKey[];
  humanBoneIndex: number;
}
export interface AnimationBoneData {
  position: Record<string, AnimationCurveKey[]>;
  rotation: Record<string, AnimationCurveKey[]>;
  eulerOrder?: number;
  scale: Record<string, AnimationCurveKey[]>;
  initialPos?: { x: number; y: number; z: number };
  initialRot?: any;
  space?: TransformNode;
  isRoot?: boolean;
  initialScale?: { x: number; y: number; z: number };
}
export interface AnimationData {
  name?: string;
  startTime?: number;
  frameRate?: number;
  curvesData?: Record<number, AnimationCurveKey[]>;
  bones: Map<Bone | TransformNode, AnimationBoneData>;
  muscles: Map<Bone | TransformNode, MuscleCurveItem[]>;
  morphs: Map<MorphTarget, AnimationCurveKey[]>;
  visibility?: Map<Mesh, VisibilityTrack>;
  materials?: Map<StandardMaterial, MaterialTrack>;
  constraints?: ConstraintTrack[];
  sprites?: Map<SpriteLayer, SpriteTrack>;
  properties?: PropertyBinding[];
  maxFrame: number;
  loopFrame?: number;
  camera?: (seconds: number, aspect: number) => CameraPose | null;
  avatar?: UnityObject | null;
  lastUpdateTime?: number;
  accumulatedTime?: number;
}
declare global {
  interface Window {
    state?: ViewerState;
    _animationPlayed?: boolean;
    _missingBones?: Set<string | number>;
  }
}
