import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { Scene } from '@babylonjs/core/scene';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { Material } from '@babylonjs/core/Materials/material';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import type { MorphTarget } from '@babylonjs/core/Morph/morphTarget';
import type { LoadedModelFile } from './fileModel';
import type { UnityOutline } from './uv/outline';
import { addLilToon, lilOutline, lilQueue, lilTextureNames, lilVariant, type LilVariant } from './lilToon';
import { addUts, isUtsShader, utsQueue, utsStencil, utsTextureNames, utsVariant, type UtsVariant } from './uts';
import type { ToonTexture, Vec4 } from './toonPlugin';
import { applyBlending, applyCulling, applyStencil, compareUnityQueue, needsStencilWriter, writesStencil, type UnityStencil } from './unityState';
import { UnityClipMotion, canPlay, isSamePath, nodeChain, type UnityCurve, type UnityCurveTarget } from './unityClip';

interface UnityTexture {
  path: string;
  scale: [number, number];
  offset: [number, number];
  srgb: boolean;
  max_size: number;
  size: number | null;
}

interface UnityMaterial {
  name: string;
  shader: string;
  render_queue: number;
  keywords: string[];
  floats: Record<string, number>;
  colors: Record<string, Vec4>;
  textures: Record<string, UnityTexture>;
}

interface UnityModel {
  materials: UnityMaterial[];
  renderers: Array<{ path: string; active: boolean; weights: number[]; materials: Array<number | null> }>;
  clips: Array<{ name: string; path: string; targets: UnityCurveTarget[] }>;
}

interface NamedMaterials {
  materials: UnityMaterial[];
  named: Record<string, number>;
}

type BuiltMaterials = Promise<Array<StandardMaterial | null>>;

export interface LoadedUnityModel {
  model: UnityModel;
  built: BuiltMaterials;
}

const BROWSER_IMAGES = /\.(png|jpe?g|bmp)$/i;
const DECODE_COST = 0.25;
const MAIN_TEXTURES = ['_MainTex', '_BaseMap', '_BaseColorMap'];

const subMaterialsOf = (mesh: Mesh): Array<Material | null> => (mesh.material instanceof MultiMaterial ? mesh.material.subMaterials : [mesh.material]);

export function unityMaterialSlots(mesh: Mesh): number[] {
  const indices = mesh.getIndices();
  if (!(mesh.material instanceof MultiMaterial) || !indices) return [0];
  const firstVertex = new Map<number, number>();
  for (const sub of mesh.subMeshes) {
    let first = firstVertex.get(sub.materialIndex) ?? Infinity;
    for (let i = sub.indexStart; i < sub.indexStart + sub.indexCount; i++) first = Math.min(first, indices[i]);
    firstVertex.set(sub.materialIndex, first);
  }
  return [...firstVertex].sort((a, b) => a[1] - b[1]).map(([slot]) => slot);
}

function setMaterials(mesh: Mesh, replacements: Map<number, Material>) {
  if (replacements.size === 0) return;
  if (mesh.material instanceof MultiMaterial) {
    const multi = new MultiMaterial(mesh.material.name, mesh.getScene());
    multi.subMaterials = mesh.material.subMaterials.map((material, slot) => replacements.get(slot) ?? material);
    mesh.material = multi;
  } else {
    mesh.material = replacements.get(0) ?? mesh.material;
  }
  mesh.hasVertexAlpha = false;
}

export async function decodeTexture(scene: Scene, path: string, maxSize: number): Promise<Texture | null> {
  const bytes = await invoke<ArrayBuffer>('image_decode', { path, maxSize }).catch(() => null);
  if (!bytes || scene.isDisposed) return null;
  const view = new DataView(bytes);
  const texture = RawTexture.CreateRGBATexture(new Uint8Array(bytes, 8), view.getUint32(0, true), view.getUint32(4, true), scene, true, true, Texture.TRILINEAR_SAMPLINGMODE);
  texture.wrapU = texture.wrapV = Texture.WRAP_ADDRESSMODE;
  return texture;
}

function textureCost({ size, max_size }: UnityTexture): number {
  const source = size ?? max_size;
  return Math.min(source, max_size) ** 2 + source ** 2 * DECODE_COST;
}

async function loadTexture(scene: Scene, { path, size, max_size }: UnityTexture): Promise<Texture | null> {
  const isFitting = size !== null && size <= max_size && BROWSER_IMAGES.test(path);
  try {
    const decoded = isFitting ? null : await decodeTexture(scene, path, max_size);
    if (decoded || scene.isDisposed) return decoded;
    return await new Promise((resolve, reject) => {
      const texture: Texture = new Texture(convertFileSrc(path), scene, false, true, Texture.TRILINEAR_SAMPLINGMODE, () => resolve(texture), (message) => {
        texture.dispose();
        reject(new Error(message));
      });
    });
  } catch (e) {
    window.__UNSPIV_LOG__?.('warn', `texture ${path}: ${e}`);
    return null;
  }
}

function utsOutline({ floats, colors }: UnityMaterial, textures: Record<string, ToonTexture>, { mode }: UtsVariant): UnityOutline {
  const [r, g, b] = colors._Outline_Color ?? [0.5, 0.5, 0.5, 1];
  const base = colors._BaseColor ?? [1, 1, 1, 1];
  const isPainted = floats._Is_OutlineTex > 0.5;
  const isTinted = !isPainted && floats._Is_BlendBaseColor > 0.5;
  const isClipped = isTinted && mode === 'transparent' && floats._IsBaseMapAlphaAsClippingMask > 0.5 && !(floats._Inverse_Clipping > 0.5);
  return {
    unit: 'object',
    width: (floats._Outline_Width ?? 0) * 0.001,
    color: isTinted ? new Color3(r * base[0] ** 2, g * base[1] ** 2, b * base[2] ** 2) : new Color3(r, g, b),
    texture: (isPainted ? textures._OutlineTex : isTinted ? textures._MainTex : undefined)?.texture as Texture | undefined,
    isTextureSquared: isTinted,
    widthMask: textures._Outline_Sampler?.texture as Texture | undefined,
    cutoff: isClipped ? 0.5 - (floats._Clipping_Level ?? 0) : undefined,
  };
}

function whiteTexture(scene: Scene): Texture {
  return RawTexture.CreateRGBATexture(new Uint8Array([255, 255, 255, 255]), 1, 1, scene, false, false, Texture.NEAREST_SAMPLINGMODE);
}

type ToonKind = { kind: 'lil'; variant: LilVariant } | { kind: 'uts'; variant: UtsVariant };

function toonKind({ shader, floats }: UnityMaterial): ToonKind | null {
  const lil = isUtsShader(shader) ? null : lilVariant(shader, floats);
  if (lil) return { kind: 'lil', variant: lil };
  const uts = utsVariant(shader, floats);
  return uts && { kind: 'uts', variant: uts };
}

function isUsable(source: UnityMaterial): boolean {
  return toonKind(source) !== null || MAIN_TEXTURES.some((name) => source.textures[name]);
}

function stencilOf(source: UnityMaterial): UnityStencil | null {
  const { shader, floats } = source;
  const toon = toonKind(source);
  if (toon?.kind !== 'lil') return toon && utsStencil(shader, floats);
  return {
    ref: floats._StencilRef ?? 0,
    compare: floats._StencilComp ?? 8,
    pass: floats._StencilPass ?? 0,
    fail: floats._StencilFail ?? 0,
    depthFail: floats._StencilZFail,
    readMask: floats._StencilReadMask,
    writeMask: floats._StencilWriteMask,
  };
}

export function usableStencil(source: UnityMaterial, users: UnityMaterial[]): UnityStencil | null {
  const stencil = stencilOf(source);
  if (!stencil || !needsStencilWriter(stencil)) return stencil;
  const isWritten = users.map(stencilOf).some((other) => other !== null && writesStencil(other));
  return isWritten ? stencil : null;
}

function buildMaterial(scene: Scene, source: UnityMaterial, textures: Record<string, ToonTexture>, stencil: UnityStencil | null): StandardMaterial {
  const { floats, colors, keywords } = source;
  const toon = toonKind(source);
  const main = MAIN_TEXTURES.map((name) => textures[name]).find(Boolean);
  const material = new StandardMaterial(source.name, scene);
  material.specularColor = Color3.Black();
  applyCulling(material, (toon?.kind === 'uts' ? floats._CullMode : floats._Cull) ?? 2);
  if (toon) material.diffuseTexture = textures._MainTex?.texture ?? whiteTexture(scene);
  const queue = (fallback: number) => (source.render_queue < 0 ? fallback : source.render_queue);
  if (toon?.kind === 'uts') {
    const { variant } = toon;
    material.metadata = { unityQueue: queue(utsQueue(source.shader, variant)) };
    addUts(material, source, textures, variant);
    if (variant.mode === 'transparent') applyBlending(material, {});
    if (variant.outline && floats._Outline_Width > 0) material.metadata.unityOutline = utsOutline(source, textures, variant);
    if (stencil) applyStencil(material, stencil);
    return material;
  }
  if (toon) {
    const { variant } = toon;
    material.metadata = { unityQueue: queue(lilQueue(source.shader, variant)) };
    addLilToon(material, source, textures, variant);
    if (variant.mode === 'transparent') applyBlending(material, floats);
    if (variant.outline) material.metadata.unityOutline = lilOutline(source, textures, variant);
    if (stencil) applyStencil(material, stencil);
    return material;
  }
  for (const { texture, transform } of Object.values(textures)) {
    const placed = texture as Texture;
    [placed.uScale, placed.vScale, placed.uOffset, placed.vOffset] = transform;
    placed.uRotationCenter = placed.vRotationCenter = 0;
  }
  const texture = (main?.texture as Texture | undefined) ?? whiteTexture(scene);
  const [r, g, b, a] = colors._BaseColor ?? colors._Color ?? [1, 1, 1, 1];
  material.diffuseTexture = texture;
  material.diffuseColor = new Color3(r, g, b);
  if (textures._BumpMap) material.bumpTexture = textures._BumpMap.texture;
  if (keywords.includes('_ALPHATEST_ON')) {
    texture.hasAlpha = true;
    material.alphaCutOff = floats._Cutoff ?? 0.5;
    material.transparencyMode = StandardMaterial.MATERIAL_ALPHATEST;
  } else if (floats._DstBlend === 10 || floats._DstBlend === 1) {
    texture.hasAlpha = true;
    material.useAlphaFromDiffuseTexture = true;
    material.alpha = a;
    applyBlending(material, floats);
  }
  return material;
}

function buildMaterials(scene: Scene, sources: UnityMaterial[], pickStencil: (source: UnityMaterial) => UnityStencil | null, onProgress?: (ratio: number) => void): BuiltMaterials {
  const loading = new Map<string, Promise<Texture | null>>();
  const costs = new Map<string, number>();
  const load = (source: UnityTexture, owner: string) => {
    const key = `${owner}|${source.path}`;
    if (!loading.has(key)) {
      loading.set(key, loadTexture(scene, source));
      costs.set(key, textureCost(source));
    }
    return loading.get(key)!;
  };
  const build = async (source: UnityMaterial, index: number) => {
    const toon = toonKind(source);
    const owner = toon ? '' : `${index}`;
    const names = toon?.kind === 'lil' ? lilTextureNames(source, toon.variant) : toon ? utsTextureNames(source, toon.variant) : [...MAIN_TEXTURES, '_BumpMap'];
    const used = new Set<string>(names);
    const entries = await Promise.all(
      Object.entries(source.textures).filter(([name]) => used.has(name)).map(async ([name, entry]) => {
        const { scale, offset, srgb } = entry;
        const texture = await load(entry, owner);
        return texture ? ([name, { texture, transform: [...scale, ...offset] as Vec4, srgb }] as const) : null;
      }),
    );
    return scene.isDisposed || !isUsable(source) ? null : buildMaterial(scene, source, Object.fromEntries(entries.filter((entry) => entry !== null)), pickStencil(source));
  };
  const building = sources.map(build);
  const total = [...costs.values()].reduce((sum, cost) => sum + cost, 0);
  let done = 0;
  for (const [key, texture] of loading) {
    void texture.then(() => {
      done += costs.get(key)!;
      if (total > 0) onProgress?.(done / total);
    });
  }
  if (loading.size === 0) onProgress?.(1);
  return Promise.all(building);
}

function applyWeights(mesh: Mesh, weights: number[]) {
  const manager = mesh.morphTargetManager;
  const channels = mesh.metadata?.fbxBlendShapeChannelIds as Map<unknown, number> | undefined;
  if (!manager || channels?.size !== manager.numTargets || weights.length > manager.numTargets) return;
  for (let i = 0; i < manager.numTargets; i++) manager.getTarget(i).influence = Math.max(0, Math.min(1, (weights[i] ?? 0) / 100));
}

function releaseTextures(file: LoadedModelFile, replaced: Set<Material>) {
  const kept = file.meshes.flatMap(subMaterialsOf).filter((material) => material !== null && !replaced.has(material));
  const textures = new Set(kept.flatMap((material) => material?.getActiveTextures() ?? []));
  for (const material of replaced) for (const texture of material.getActiveTextures()) if (!textures.has(texture)) texture.dispose();
}

export async function loadUnityModel(scene: Scene, path: string, onProgress: (ratio: number) => void): Promise<LoadedUnityModel | null> {
  const model = await invoke<UnityModel | null>('unity_model', { path });
  if (!model || scene.isDisposed) return null;
  return { model, built: buildMaterials(scene, model.materials, stencilOf, onProgress) };
}

export async function applyUnityModel(scene: Scene, file: LoadedModelFile, path: string, { model, built }: LoadedUnityModel): Promise<UnityModel['clips']> {
  const plans = file.meshes.map((mesh) => {
    const chain = nodeChain(mesh);
    const renderer = model.renderers.find((candidate) => isSamePath(chain, candidate.path));
    const slots = new Map<number, number>();
    unityMaterialSlots(mesh).forEach((slot, i) => {
      const index = renderer?.materials[i];
      if (typeof index === 'number' && index >= 0 && index < model.materials.length && isUsable(model.materials[index])) slots.set(slot, index);
    });
    return { mesh, renderer, slots };
  });
  const missing = new Set<string>();
  for (const { mesh, slots } of plans) subMaterialsOf(mesh).forEach((material, slot) => material && !slots.has(slot) && missing.add(material.name));
  const extra = missing.size > 0 ? await invoke<NamedMaterials | null>('unity_materials', { path, names: [...missing] }) : null;
  if (scene.isDisposed) return [];
  const extraIndex = (material: Material | null) => {
    const index = material ? extra?.named[material.name] : undefined;
    return index !== undefined && isUsable(extra!.materials[index]) ? index : null;
  };
  const isReplaced = (material: Material | null, slot: number, slots: Map<number, number>) => slots.has(slot) || extraIndex(material) !== null;
  const replaced = new Set<Material>();
  const retained = new Set<Material>();
  for (const { mesh, slots } of plans) subMaterialsOf(mesh).forEach((material, slot) => material && (isReplaced(material, slot, slots) ? replaced : retained).add(material));
  for (const material of retained) replaced.delete(material);
  releaseTextures(file, replaced);
  const users = [...model.materials, ...(extra?.materials ?? [])];
  const [materials, extras] = await Promise.all([built, extra ? buildMaterials(scene, extra.materials, (source) => usableStencil(source, users)) : []]);
  if (scene.isDisposed) return [];
  scene.setRenderingOrder(0, null, null, compareUnityQueue);
  for (const { mesh, renderer, slots } of plans) {
    const replacements = new Map<number, Material>();
    subMaterialsOf(mesh).forEach((material, slot) => {
      const index = slots.get(slot);
      const named = extraIndex(material);
      const replacement = index !== undefined ? materials[index] : named !== null ? extras[named] : null;
      if (replacement) replacements.set(slot, replacement);
    });
    if (renderer) {
      applyWeights(mesh, renderer.weights);
      mesh.setEnabled(renderer.active);
    }
    setMaterials(mesh, replacements);
  }
  for (const material of replaced) material.dispose(false, false);
  const target = { meshes: file.meshes, skeletons: file.container.skeletons, unitScale: 1 };
  return model.clips.filter((clip) => canPlay(clip.targets, target));
}

export async function loadUnityClip(file: LoadedModelFile, scene: Scene, path: string, isOverridden: (target: MorphTarget) => boolean): Promise<UnityClipMotion> {
  const clip = await invoke<{ curves: UnityCurve[] } | null>('unity_clip', { path });
  if (!clip) throw new Error('no supported curves');
  const nodes = [...file.container.transformNodes, ...file.container.meshes];
  const unitFactor = nodes.map((node) => node.metadata?.fbxUnitScaleFactor as number | undefined).find((factor) => factor) ?? 100;
  return new UnityClipMotion(scene, clip.curves, { meshes: file.meshes, skeletons: file.container.skeletons, unitScale: 100 / unitFactor, isOverridden });
}
