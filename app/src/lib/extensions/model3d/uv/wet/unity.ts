import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { Material } from "@babylonjs/core/Materials/material";
import type { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { Scene } from "@babylonjs/core/scene";
import { layeredPart } from "../layered_toon";
import type { TextureMeta } from "../types";
import type { Matrix } from "@babylonjs/core/Maths/math.vector";
import { getUnityToonMode, usesFaceShadowMap, type UnityMaterialInfo } from "../unity_toon";
import { computeWetClingFromPositions, sampleSkinColor } from "./cling";
import { createRain, WET_CLING_KIND, WetPlugin, type SurfaceMask } from "./plugin";
import { isHairMaterial, NON_CLOTH_MATERIAL, skinMaterialRole, tokenize, wetPattern, wetSettings, wordPattern, type Rgb, type WetSettings } from "./settings";

export type UnityWetRole = "skin" | "face" | "hair" | "cloth" | "mixed";

const DRY_WORD = wordPattern("eye|eyeball|eyebrow|eyelid|eyelash|eyeline|pupil|iris|cornea|lash|brow|mouth|teeth|tooth|tongue|highlight|shadow|outline|glass|lens");
const CLOTH_WORD = wordPattern("cloth|clothes|clothing|shirt|blouse|dress|skirt|coat|jacket|pants|trouser|vest|sweater|towel|uniform|outfit|costume");
const NON_CLOTH_MESH = wordPattern("face|head|hair|hat|helm|helmet|eye|weapon|prop|pet|mount");
const FRINGE_WORD = wordPattern("fringe");
const MIXED_STAIN = 0.16;

const WORD_END = /[a-z0-9]$/i;

export const withoutShaderSuffix = ({ name, shaderName }: Pick<UnityMaterialInfo, "name" | "shaderName">): string => {
  const suffix = shaderName?.split("/").pop()?.toLowerCase() ?? "";
  if (!suffix || !name.toLowerCase().endsWith(suffix)) return name;
  const rest = name.slice(0, -suffix.length);
  return WORD_END.test(rest) ? rest : name;
};

export const unityWetRole = (info: UnityMaterialInfo): UnityWetRole | null => {
  const mode = getUnityToonMode(info);
  if (mode === "additive" || mode === "multiply" || info.onlyGlows) return null;
  const ownName = withoutShaderSuffix(info);
  const name = tokenize(ownName);
  const part = layeredPart(info);
  if (part) return part === "eye" ? null : part;
  if (DRY_WORD.test(name)) return null;
  if (usesFaceShadowMap(info)) return "face";
  if (isHairMaterial(ownName, null, null) || FRINGE_WORD.test(name)) return "hair";
  return skinMaterialRole(ownName, null, null) ?? (CLOTH_WORD.test(name) ? "cloth" : "mixed");
};

export const unityWetSettings = (role: UnityWetRole): WetSettings => {
  const skin = role === "skin" || role === "face" ? role : null;
  const settings = wetSettings(skin !== null || role === "hair", wetPattern(skin, role === "hair"));
  if (role === "mixed") {
    settings.ink[3] = MIXED_STAIN;
    settings.film[3] = 1.08;
  }
  return settings;
};

const MASK_SIZE = 512;
const SKIN_MIN_SHARE = 0.001;
const SKIN_CHANNEL = 3;
const LAYERED_METAL_CHANNEL = 2;
const METALLIC_CHANNEL = 0;
const FITTING_BEADS = 3;

export interface MaskSlot {
  meta: TextureMeta;
  channel: number;
  alpha: boolean;
}

export interface MaskSource {
  texture: BaseTexture;
  rgba: Uint8Array;
  width: number;
  height: number;
  channel: number;
}

export interface WetMasks {
  skin?: MaskSource | null;
  metal?: MaskSource | null;
}

const slot = (meta: TextureMeta | null | undefined, channel: number, alpha: boolean): MaskSlot | null => (meta ? { meta, channel, alpha } : null);

export const wetMaskSlots = (info: UnityMaterialInfo): { skin: MaskSlot | null; metal: MaskSlot | null } => {
  const role = unityWetRole(info);
  const clothed = role === "mixed" || role === "cloth";
  const { layered } = info;
  return {
    skin: clothed && layered ? slot(layered.shade, SKIN_CHANNEL, true) : null,
    metal: !clothed && role !== "hair" ? null : layered ? slot(layered.def, LAYERED_METAL_CHANNEL, true) : slot(info.metallic, METALLIC_CHANNEL, false),
  };
};

const buildMask = ({ texture, rgba, width, height, channel }: MaskSource, base: BaseTexture | null): { mask: SurfaceMask; share: number } => {
  const w = Math.min(width, MASK_SIZE);
  const h = Math.min(height, MASK_SIZE);
  const values = new Uint8Array(w * h);
  let covered = 0;
  for (let y = 0; y < h; y++) {
    const top = Math.floor((y * height) / h);
    const bottom = Math.floor(((y + 1) * height) / h);
    for (let x = 0; x < w; x++) {
      const left = Math.floor((x * width) / w);
      const right = Math.floor(((x + 1) * width) / w);
      let sum = 0;
      for (let j = top; j < bottom; j++) for (let i = left; i < right; i++) sum += rgba[(j * width + i) * 4 + channel];
      const value = sum / ((bottom - top) * (right - left));
      values[y * w + x] = value;
      if (value > 127) covered++;
    }
  }
  const at = (u: number, v: number): number => {
    const m = base?.getTextureMatrix()?.m;
    const s = m ? u * m[0] + v * m[4] + m[8] : u;
    const t = m ? u * m[1] + v * m[5] + m[9] : v;
    const x = Math.min(w - 1, Math.floor((s - Math.floor(s)) * w));
    const y = Math.min(h - 1, Math.floor((t - Math.floor(t)) * h));
    return values[y * w + x] / 255;
  };
  return { mask: { texture, channel, at }, share: covered / values.length };
};

export const buildSkinMask = (source: MaskSource, base: BaseTexture | null): SurfaceMask | null => {
  const { mask, share } = buildMask(source, base);
  return share >= SKIN_MIN_SHARE && share <= 1 - SKIN_MIN_SHARE ? mask : null;
};

export const buildMetalMask = (source: MaskSource, base: BaseTexture | null): SurfaceMask | null => {
  const { mask, share } = buildMask(source, base);
  return share > 0 ? mask : null;
};

export const isUnityClothWetTarget = (info: UnityMaterialInfo, role: UnityWetRole | null = unityWetRole(info)): boolean => {
  if (role !== "cloth" && role !== "mixed") return false;
  return !NON_CLOTH_MATERIAL.test(tokenize(info.name));
};

interface SceneSkinState {
  skin: Rgb | null;
  fallback: Rgb | null;
  targets: Set<WetPlugin>;
}

const skinStateOf = new WeakMap<Scene, SceneSkinState>();
const clothPlugins = new WeakSet<WetPlugin>();

const getSkinState = (scene: Scene): SceneSkinState => {
  let entry = skinStateOf.get(scene);
  if (!entry) {
    entry = { skin: null, fallback: null, targets: new Set() };
    skinStateOf.set(scene, entry);
  }
  return entry;
};

export const currentUnitySkinColor = (scene: Scene): Rgb | null => {
  const entry = skinStateOf.get(scene);
  return entry ? (entry.skin ?? entry.fallback) : null;
};

export const registerUnitySkinColor = (scene: Scene, color: Rgb, kind: "skin" | "face" = "skin"): void => {
  const entry = getSkinState(scene);
  if (kind === "skin") {
    if (entry.skin) return;
    entry.skin = color;
    for (const plugin of entry.targets) plugin.setSkin(color);
  } else if (!entry.fallback) {
    entry.fallback = color;
    if (!entry.skin) {
      for (const plugin of entry.targets) plugin.setSkin(color);
    }
  }
};

export const computeSkeletonWetCling = (mesh: Mesh): Float32Array | null => {
  const skeleton = mesh.skeleton;
  if (!skeleton || skeleton.bones.length === 0) return null;
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind);
  const skinIndices = mesh.getVerticesData(VertexBuffer.MatricesIndicesKind);
  const skinWeights = mesh.getVerticesData(VertexBuffer.MatricesWeightsKind);
  if (!positions || !skinIndices || !skinWeights) return null;
  const bones = skeleton.bones;
  const indexOf = new Map(bones.map((bone, i) => [bone, i]));
  const boneNames = bones.map((bone) => bone.name);
  const boneParents = bones.map((bone) => {
    const parent = bone.getParent();
    return parent ? (indexOf.get(parent) ?? -1) : -1;
  });
  const resolved: Array<Matrix | null> = bones.map(() => null);
  const resolve = (index: number, depth = 0): Matrix => {
    const cached = resolved[index];
    if (cached) return cached;
    const local = bones[index].getBindPose();
    const parent = boneParents[index];
    const world = parent >= 0 && parent < bones.length && depth < bones.length ? local.multiply(resolve(parent, depth + 1)) : local.clone();
    resolved[index] = world;
    return world;
  };
  const bonePos = new Float32Array(bones.length * 3);
  for (let i = 0; i < bones.length; i++) {
    const m = resolve(i).m;
    bonePos[i * 3] = m[12];
    bonePos[i * 3 + 1] = m[13];
    bonePos[i * 3 + 2] = m[14];
  }
  return computeWetClingFromPositions(boneNames, boneParents, bonePos, positions, skinIndices, skinWeights);
};

export const registerUnitySkinFromTexture = (
  scene: Scene,
  info: UnityMaterialInfo,
  rgba: Uint8Array,
  width: number,
  height: number,
  skinMask: SurfaceMask | null = null,
): Rgb | null => {
  const role = unityWetRole(info);
  if (role === "skin" || role === "face") {
    const color = sampleSkinColor(rgba);
    if (color) registerUnitySkinColor(scene, color, role);
    return color;
  }
  if ((role === "cloth" || role === "mixed") && skinMask && width > 0 && height > 0) {
    const color = sampleSkinColor(rgba, (pixelIndex) => {
      const x = pixelIndex % width;
      const y = Math.floor(pixelIndex / width);
      return skinMask.at((x + 0.5) / width, (y + 0.5) / height) > 0.5;
    });
    if (color) registerUnitySkinColor(scene, color, "skin");
    return color;
  }
  return null;
};

export const addUnityWet = (material: StandardMaterial, info: UnityMaterialInfo, { skin, metal }: WetMasks = {}): void => {
  const isSeeThrough = material.transparencyMode === Material.MATERIAL_ALPHABLEND && !material.forceDepthWrite;
  if (isSeeThrough || material.alpha < 1 || !material.diffuseTexture) return;
  const role = unityWetRole(info);
  if (!role) return;
  const skinMask = skin ? buildSkinMask(skin, material.diffuseTexture) : null;
  const metalMask = metal ? buildMetalMask(metal, material.diffuseTexture) : null;
  const settings = unityWetSettings(skinMask ? "cloth" : role);
  if (metalMask) settings.trailShape[3] = FITTING_BEADS;
  const clothTarget = isUnityClothWetTarget(info, role);
  const scene = material.getScene();
  const initialSkin = clothTarget ? currentUnitySkinColor(scene) : null;
  const plugin = new WetPlugin(material, settings, { skinnedOnly: true, toon: true, skin: initialSkin, skinMask, metalMask });
  if (clothTarget) {
    clothPlugins.add(plugin);
    const entry = getSkinState(scene);
    entry.targets.add(plugin);
    material.onDisposeObservable.addOnce(() => entry.targets.delete(plugin));
  }
};

export const addUnityRain = (mesh: Mesh, scene: Scene): void => {
  if (!mesh.skeleton) return;
  const multi = (mesh.material as MultiMaterial | null)?.subMaterials !== undefined;
  const materials = multi ? ((mesh.material as MultiMaterial).subMaterials ?? []) : [mesh.material];
  const hasClothTarget = materials.some((m) => {
    const plugin = m?.pluginManager?.getPlugin<WetPlugin>("ModelWet");
    return !!plugin && clothPlugins.has(plugin);
  });
  if (hasClothTarget && !NON_CLOTH_MESH.test(tokenize(mesh.name))) {
    const cling = computeSkeletonWetCling(mesh);
    if (cling) mesh.setVerticesData(WET_CLING_KIND, cling, false, 1);
  }
  const sections = mesh.subMeshes.map((s) => ({ material_index: multi ? s.materialIndex : 0, first_index: s.indexStart, index_count: s.indexCount }));
  const read = () => {
    const uvs = mesh.getVerticesData(VertexBuffer.UVKind);
    return {
      positions: Float32Array.from(mesh.getVerticesData(VertexBuffer.PositionKind) ?? []),
      normals: Float32Array.from(mesh.getVerticesData(VertexBuffer.NormalKind) ?? []),
      uvs: uvs ? Float32Array.from(uvs) : null,
      indices: Uint32Array.from(mesh.getIndices() ?? []),
      skinIndices: mesh.getVerticesData(VertexBuffer.MatricesIndicesKind),
      sections,
    };
  };
  const rain = createRain(mesh, read, scene);
  if (rain) mesh.onDisposeObservable.addOnce(() => rain.dispose());
};
