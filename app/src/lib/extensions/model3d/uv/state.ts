import { Observer } from "@babylonjs/core/Misc/observable";
import { Scene } from "@babylonjs/core/scene";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Material } from "@babylonjs/core/Materials/material";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type {
  LoadedFile as LoadedFileType,
  ViewerState,
  AnimationData,
  UnityObject,
  AnimationClipItem,
} from "./types";
import type { GenericPartAttachment } from "./bone_system";
import type { Constraint } from "./constraints";
import type { DynamicBoneSystem } from "./dynamic_bone";
import type { SpriteLayer } from "./sprites";
export interface LoadedFile extends LoadedFileType {}
export const state: ViewerState = {
  loadedFiles: [] as LoadedFile[],
  allObjects: [] as UnityObject[],
  allObjectHash: new Map<string, string>(),
  currentAnimationData: null as AnimationData | null,
  animationClips: [] as AnimationClipItem[],
  animationPlaying: false,
  animationObserver: null as Observer<Scene> | null,
  animationLoop: true,
  animationSpeed: 1.0,
  createdMeshes: [] as Mesh[],
  genericPartAttachments: [] as GenericPartAttachment[],
  animatorsByGameObjectId: new Map<string, UnityObject>(),
  avatarsByPathId: new Map<string, UnityObject>(),
  morphFieldNames: new Map<number, string>(),
  transformsByGameObjectId: new Map<string, UnityObject>(),
  transformsByPathId: new Map<string, UnityObject>(),
  transformNodesByPathId: new Map<string, TransformNode>(),
  showSkeletons: false,
  showOutlines: false,
  wetness: 0,
  showerOn: false,
  shaderStyle: "original",
  wetClock: null as number | null,
  skeletonViewers: [] as Array<{ dispose: () => void }>,
  dynamicBonesEnabled: true,
  footIk: false,
  shotCameraEnabled: false,
  cameraFollow: "auto",
  followOffset: new Vector3(),
  shotMargin: 1,
  shotObserver: null as Observer<Scene> | null,
  shotRestoreObserver: null as Observer<Scene> | null,
  constraints: [] as Constraint[],
  constraintObserver: null as Observer<Scene> | null,
  sprites: [] as SpriteLayer[],
  levelLightsEnabled: true,
  levelFogEnabled: true,
  dynamicBones: [] as DynamicBoneSystem[],
  cloths: [] as DynamicBoneSystem[],
  dynamicBoneObserver: null as Observer<Scene> | null,
  dynamicBoneResetObserver: null as Observer<Scene> | null,
  morphOverrides: new Set(),
  morphRestInfluences: new Map(),
  materialCache: new Map<string, Material>(),
  textureCache: new Map<string, Texture>(),
  rawTextureCache: new Map<string, Promise<Uint8Array | null>>(),
  _warnedEmptyAnim: false,

  clearState() {
    this.materialCache.clear();
    this.textureCache.clear();
    this.rawTextureCache.clear();
    this.allObjects = [];
    this.allObjectHash.clear();
    this.currentAnimationData = null;
    this.animatorsByGameObjectId.clear();
    this.avatarsByPathId?.clear();
    this.morphFieldNames.clear();
    this.transformsByGameObjectId.clear();
    this.transformsByPathId.clear();
    this.transformNodesByPathId.clear();
    if (this.skeletonViewers) {
      this.skeletonViewers.forEach((v: { dispose: () => void }) => v.dispose());
    }
    this.skeletonViewers = [];
    this.animationObserver = null;
    this.constraints = [];
    this.constraintObserver = null;
    this.shotObserver = null;
    this.shotRestoreObserver = null;
    this.shotMargin = 1;
    this.followOffset = new Vector3();
    this.dynamicBones = [];
    this.cloths = [];
    this.dynamicBoneObserver = null;
    this.dynamicBoneResetObserver = null;
    this.animationClips = [];
    this.createdMeshes = [];
    this.sprites = [];
    this.genericPartAttachments = [];
    this.morphOverrides.clear();
    this.morphRestInfluences.clear();
    this.animationPlaying = false;
    this._warnedEmptyAnim = false;
  },
};

export const findSourceFile = (data: {
  sourceFileName?: string;
  sourceFileIndex?: number;
}): LoadedFile | undefined =>
  (data.sourceFileIndex !== undefined
    ? state.loadedFiles.find((f) => f.fileIndex === data.sourceFileIndex)
    : undefined) ?? state.loadedFiles.find((f) => f.name === data.sourceFileName);
