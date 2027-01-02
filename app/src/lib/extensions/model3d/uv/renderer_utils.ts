import type { UnityMaterialSource } from "./property_tracks";
import { Scene } from "@babylonjs/core/scene";
import { Material } from "@babylonjs/core/Materials/material";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import { Constants } from "@babylonjs/core/Engines/constants";
import { state, findSourceFile } from "./state";
import { unityWorker } from "./engines/unity/worker_api";
import {
  UnityToonPlugin,
  configureUnityToonPlugin,
  getUnityToonMode,
  readUnityOutline,
  hasUnreadOutline,
  unpackUnityNormal,
  usesFaceShadowMap,
  type UnityMaterialInfo,
} from "./unity_toon";
import type { TextureMeta, MeshMeta, PathId, UnityObject } from "./types";
import { paint, shownTint, type Tint } from "./material_tint";
import { EmissionPlugin, readEmission, readGlowMask } from "./emission";
import { addUnityWet, registerUnitySkinFromTexture, unityWetRole, wetMaskSlots, type MaskSlot, type MaskSource, type WetMasks } from "./wet/unity";
import { addLilToon, lilOutline } from "../lilToon";
import { drawnLine } from "./outline";
import type { ToonTexture } from "../toonPlugin";
import { applyBlending, applyCulling, compareUnityQueue } from "../unityState";
import { bakeMaskedHighlight, readMaskedHighlight, type MaskedHighlight } from "./masked_highlight";
import type { SoftBlend, SurfaceLayer } from "./texture_resolver";
import { readLilGlow, type LilMaterial } from "./lil_material";
import { LayeredToonPlugin, configureLayeredPlugin } from "./layered_toon";
type TextureInfo =
  | TextureMeta
  | {
      texture?: TextureMeta;
      layers?: TextureMeta[];
      scale?: { x: number; y: number };
      offset?: { x: number; y: number };
      transparent?: boolean | null;
      hasSides?: boolean;
      unity?: UnityMaterialInfo;
    }
  | null;
type TextureSlot = TextureInfo;

export const createRGBATexture = (
  rgbaBytes: Uint8Array,
  width: number,
  height: number,
  name: string,
  scene: Scene,
  samplingMode: number,
): Texture => {
  const texture = RawTexture.CreateRGBATexture(
    rgbaBytes,
    width,
    height,
    scene,
    true,
    false,
    samplingMode,
  );
  texture.name = name;
  return texture;
};

const ALPHA_OPAQUE_THRESHOLD = 250;
const ALPHA_PIXEL_RATIO = 0.005;

export const hasMeaningfulAlpha = (rgbaBytes: Uint8Array): boolean => {
  const pixels = rgbaBytes.length >> 2;
  if (pixels === 0) return false;
  const needed = Math.max(1, Math.ceil(pixels * ALPHA_PIXEL_RATIO));
  let translucent = 0;
  for (let i = 3; i < rgbaBytes.length; i += 4) {
    if (rgbaBytes[i] < ALPHA_OPAQUE_THRESHOLD && ++translucent >= needed) {
      return true;
    }
  }
  return false;
};

export const toRGBABytes = async (
  texData: TextureMeta | null | undefined,
  allowAlpha?: boolean | null,
): Promise<Uint8Array | null> => {
  const width = texData?.m_Width || 0;
  const height = texData?.m_Height || 0;
  const expected = width * height * 4;
  if (!expected) return null;
  if (!texData?.image_data && texData?.sourceFileName) {
    const file = findSourceFile(texData);
    if (file && file.fileIndex !== undefined) {
      const pathId: PathId = texData.raw_path_id || texData.path_id || "";
      const rawKey = `${file.fileIndex}|${pathId}`;
      let pending = state.rawTextureCache.get(rawKey);
      if (!pending) {
        pending = unityWorker
          .getTextureData(file.fileIndex, pathId, texData.sourceFileName)
          .then((result) => result?.raw ?? null)
          .catch(() => null);
        state.rawTextureCache.set(rawKey, pending);
      }
      const cachedRaw = await pending;
      if (cachedRaw) {
        const raw = cachedRaw.slice();
        const keepAlpha =
          allowAlpha === false
            ? false
            : allowAlpha === true || hasMeaningfulAlpha(raw);
        if (!keepAlpha) {
          for (let i = 3; i < raw.length; i += 4) {
            raw[i] = 255;
          }
        }
        return raw;
      }
    }
  }
  const src = texData?.image_data;
  if (!src) return null;
  if (typeof src === "string") {
    const binaryString = atob(src);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    if (len === expected) return bytes;
    if (len > expected) return bytes.slice(0, expected);
    const out = new Uint8Array(expected);
    out.set(bytes);
    return out;
  }
  if (src.length === expected) return new Uint8Array(src);
  if (src.length > expected) return new Uint8Array(src.slice(0, expected));
  const out = new Uint8Array(expected);
  out.set(src);
  return out;
};

export const pickBestMesh = (
  candidates: MeshMeta[] | null | undefined,
): MeshMeta | null => {
  if (!candidates || candidates.length === 0) return null;
  const scored = candidates.map((mesh) => {
    const vertexCount = mesh?.m_VertexCount || 0;
    const hasVertices = vertexCount > 0;
    return { mesh, hasVertices, vertexCount };
  });
  scored.sort((a, b) => {
    if (a.hasVertices !== b.hasVertices) return a.hasVertices ? -1 : 1;
    return b.vertexCount - a.vertexCount;
  });
  return scored[0].mesh;
};

export const doubleColors = (rgba: Uint8Array): void => {
  for (let i = 0; i < rgba.length; i++) {
    if (i % 4 !== 3) rgba[i] = Math.min(255, rgba[i] * 2);
  }
};

export const premultiplyAlpha = (rgba: Uint8Array): void => {
  let isVisible = false;
  for (let i = 0; i < rgba.length && !isVisible; i += 4) isVisible = rgba[i + 3] > 0 && (rgba[i] | rgba[i + 1] | rgba[i + 2]) > 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = isVisible ? rgba[i + 3] / 255 : 1;
    for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(rgba[i + c] * alpha);
    rgba[i + 3] = 255;
  }
};

type ColorEdit = { key: string; apply: (rgba: Uint8Array, width: number, height: number) => Uint8Array | void };
const DOUBLE: ColorEdit = { key: "double", apply: doubleColors };
const PREMULTIPLY: ColorEdit = { key: "premultiply", apply: premultiplyAlpha };
const highlightEdit = (highlight: MaskedHighlight): ColorEdit => ({
  key: `highlight:${JSON.stringify(highlight)}`,
  apply: (rgba, width, height) => bakeMaskedHighlight(rgba, width, height, highlight),
});

export const resolveTexture = async (
  texData: TextureMeta | null | undefined,
  scene: Scene,
  textureCache?: Map<string, Texture>,
  allowAlpha?: boolean | null,
  isNormalMap = false,
  edit: ColorEdit | null = null,
): Promise<Texture | null> => {
  if (!texData) return null;
  const alphaKey = allowAlpha === true ? "1" : allowAlpha === false ? "0" : "?";
  const texKeyStr = `${texData.path_id || ""}|${alphaKey}${isNormalMap ? "|n" : ""}${edit ? `|${edit.key}` : ""}`;
  if (textureCache && textureCache.has(texKeyStr)) {
    return textureCache.get(texKeyStr)!;
  }
  const width = texData.m_Width || 0;
  const height = texData.m_Height || 0;
  const maxTexSize = scene?.getEngine()?.getCaps()?.maxTextureSize || 8192;
  if (width > 0 && width <= maxTexSize && height > 0 && height <= maxTexSize) {
    const rgbaBytes = await toRGBABytes(texData, isNormalMap ? true : allowAlpha);
    if (scene.isDisposed) return null;
    if (rgbaBytes) {
      if (rgbaBytes.length === width * height * 4) {
        if (isNormalMap) unpackUnityNormal(rgbaBytes);
        const edited = edit?.apply(rgbaBytes, width, height) || rgbaBytes;
        const originalName = texData?.name || texData?.m_Name || "";
        const texture = createRGBATexture(
          edited,
          edited.length / 4 / height,
          height,
          originalName || "Texture",
          scene,
          Texture.BILINEAR_SAMPLINGMODE,
        );
        if (allowAlpha !== false && hasMeaningfulAlpha(edited)) {
          texture.hasAlpha = true;
        }
        if (textureCache) textureCache.set(texKeyStr, texture);
        return texture;
      }
    }
  }
  return null;
};

const sampleBilinear = (
  src: Uint8Array,
  sw: number,
  sh: number,
  u: number,
  v: number,
  out: Float32Array,
): void => {
  const x = Math.min(Math.max(u * sw - 0.5, 0), sw - 1);
  const y = Math.min(Math.max(v * sh - 0.5, 0), sh - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, sw - 1);
  const y1 = Math.min(y0 + 1, sh - 1);
  const fx = x - x0;
  const fy = y - y0;
  for (let c = 0; c < 4; c++) {
    const top = src[(y0 * sw + x0) * 4 + c] * (1 - fx) + src[(y0 * sw + x1) * 4 + c] * fx;
    const bottom = src[(y1 * sw + x0) * 4 + c] * (1 - fx) + src[(y1 * sw + x1) * 4 + c] * fx;
    out[c] = top * (1 - fy) + bottom * fy;
  }
};

const compositeLayers = (
  layers: Array<{ rgba: Uint8Array; width: number; height: number }>,
): { rgba: Uint8Array; width: number; height: number } => {
  const width = Math.max(...layers.map((l) => l.width));
  const height = Math.max(...layers.map((l) => l.height));
  const acc = new Float32Array(width * height * 4);
  const px = new Float32Array(4);
  layers.forEach((layer) => {
    const same = layer.width === width && layer.height === height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (same) {
          px[0] = layer.rgba[i];
          px[1] = layer.rgba[i + 1];
          px[2] = layer.rgba[i + 2];
          px[3] = layer.rgba[i + 3];
        } else {
          sampleBilinear(layer.rgba, layer.width, layer.height, (x + 0.5) / width, (y + 0.5) / height, px);
        }
        const a = px[3] / 255;
        const outA = a + acc[i + 3] * (1 - a);
        for (let c = 0; c < 3; c++) {
          acc[i + c] = outA > 0 ? (px[c] * a + acc[i + c] * acc[i + 3] * (1 - a)) / outA : 0;
        }
        acc[i + 3] = outA;
      }
    }
  });
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < acc.length; i += 4) {
    rgba[i] = Math.round(acc[i]);
    rgba[i + 1] = Math.round(acc[i + 1]);
    rgba[i + 2] = Math.round(acc[i + 2]);
    rgba[i + 3] = Math.round(acc[i + 3] * 255);
  }
  return { rgba, width, height };
};

const resolveLayeredTexture = async (
  layers: TextureMeta[],
  scene: Scene,
  textureCache?: Map<string, Texture>,
): Promise<Texture | null> => {
  const key = `layers|${layers.map((l) => l.path_id || "").join("+")}`;
  if (textureCache?.has(key)) return textureCache.get(key)!;
  const maxTexSize = scene?.getEngine()?.getCaps()?.maxTextureSize || 8192;
  const loaded = await Promise.all(
    layers.map(async (layer) => {
      const width = layer.m_Width || 0;
      const height = layer.m_Height || 0;
      if (width <= 0 || height <= 0 || width > maxTexSize || height > maxTexSize) return null;
      const rgba = await toRGBABytes(layer, true);
      return rgba && rgba.length === width * height * 4 ? { rgba, width, height } : null;
    }),
  );
  const valid = loaded
    .filter((l): l is { rgba: Uint8Array; width: number; height: number } => !!l)
    .filter((l, i) => i === 0 || hasMeaningfulAlpha(l.rgba));
  if (valid.length === 0) return null;
  const merged = compositeLayers(valid);
  const texture = createRGBATexture(
    merged.rgba,
    merged.width,
    merged.height,
    layers[0].name || layers[0].m_Name || "Texture",
    scene,
    Texture.BILINEAR_SAMPLINGMODE,
  );
  if (hasMeaningfulAlpha(merged.rgba)) texture.hasAlpha = true;
  textureCache?.set(key, texture);
  return texture;
};

const hasCustomTransform = (texInfo: TextureInfo): boolean => {
  if (!texInfo) return false;
  const scale = texInfo && "scale" in texInfo ? texInfo.scale : undefined;
  const offset = texInfo && "offset" in texInfo ? texInfo.offset : undefined;
  const hasScale = scale && (scale.x !== 1.0 || scale.y !== 1.0);
  const hasOffset = offset && (offset.x !== 0.0 || offset.y !== 0.0);
  return !!(hasScale || hasOffset);
};

const applyTextureTransform = (
  texture: Texture,
  texInfo: TextureInfo | undefined,
): Texture => {
  if (!hasCustomTransform(texInfo ?? null)) {
    texture.uScale = 1.0;
    texture.vScale = 1.0;
    texture.uOffset = 0.0;
    texture.vOffset = 0.0;
    return texture;
  }
  const custom = texInfo as { scale?: { x: number; y: number }; offset?: { x: number; y: number } };
  const transformed = texture.clone();
  transformed.name = texture.name;
  transformed.hasAlpha = texture.hasAlpha;
  transformed.wrapU = texture.wrapU;
  transformed.wrapV = texture.wrapV;
  transformed.uScale = custom.scale?.x ?? 1.0;
  transformed.vScale = custom.scale?.y ?? 1.0;
  transformed.uOffset = custom.offset?.x ?? 0.0;
  transformed.vOffset = custom.offset?.y ?? 0.0;
  return transformed;
};

const applyLayeredToon = async (
  mat: StandardMaterial,
  info: UnityMaterialInfo,
  scene: Scene,
  textureCache: Map<string, Texture>,
): Promise<void> => {
  const plugin = new LayeredToonPlugin(mat);
  configureLayeredPlugin(plugin, info);
  const t = info.layered!;
  const [def, shade, ramp, rampAdd, highlight] = await Promise.all([
    resolveTexture(t.def, scene, textureCache, true),
    resolveTexture(t.shade, scene, textureCache, true),
    resolveTexture(t.ramp, scene, textureCache, true),
    resolveTexture(t.rampAdd, scene, textureCache, true),
    resolveTexture(t.highlight, scene, textureCache, true),
  ]);
  [ramp, rampAdd].forEach((texture) => {
    if (!texture) return;
    texture.wrapU = Texture.CLAMP_ADDRESSMODE;
    texture.wrapV = Texture.CLAMP_ADDRESSMODE;
  });
  plugin.defTexture = def;
  plugin.shadeTexture = shade;
  plugin.rampTexture = ramp;
  plugin.rampAddTexture = rampAdd;
  plugin.highlightTexture = highlight;
  const outlineColor = info.colors._MultiplyOutlineColor ?? { r: 1, g: 1, b: 1, a: 1 };
  mat.metadata = {
    ...mat.metadata,
    unityOutline: {
      unit: "vertex",
      width: 0,
      color: new Color3(outlineColor.r, outlineColor.g, outlineColor.b),
    },
  };
  mat.markAsDirty(Material.TextureDirtyFlag);
};

const applyLilToon = async (
  mat: StandardMaterial,
  lil: LilMaterial,
  texInfo: TextureInfo,
  scene: Scene,
  textureCache: Map<string, Texture>,
): Promise<void> => {
  const { variant, queue, source, textures } = lil;
  const { mode, outline } = variant;
  const loaded: Record<string, ToonTexture> = {};
  await Promise.all(
    Object.entries(textures).map(async ([name, { meta, transform, srgb }]) => {
      const texture = await resolveTexture(meta, scene, textureCache, name !== "_MainTex" || mode !== "opaque", name === "_BumpMap");
      if (texture) loaded[name] = { texture, transform, srgb };
    }),
  );
  const main = (loaded._MainTex?.texture as Texture | undefined) ?? createRGBATexture(new Uint8Array([255, 255, 255, 255]), 1, 1, "White", scene, Texture.NEAREST_SAMPLINGMODE);
  const exported = loaded._MainTex ? applyTextureTransform(main, texInfo) : main;
  mat.diffuseTexture = main;
  mat.metadata = { ...mat.metadata, unityQueue: queue, exported: { diffuseTexture: exported, transparencyMode: mat.transparencyMode, backFaceCulling: mat.backFaceCulling, sideOrientation: mat.sideOrientation } };
  addLilToon(mat, source, loaded, variant);
  const glow = readLilGlow(lil);
  if (glow && loaded._EmissionMap) mat.metadata.exportedGlow = { ...glow, texture: loaded._EmissionMap.texture };
  mat.sideOrientation = Material.ClockWiseSideOrientation;
  applyCulling(mat, source.floats._Cull ?? 2);
  if (mode === "transparent") {
    applyBlending(mat, source.floats);
  } else {
    const isMasked = !!loaded._AlphaMask;
    mat.transparencyMode = mode === "cutout" && !isMasked ? Material.MATERIAL_ALPHATEST : Material.MATERIAL_OPAQUE;
    mat.alphaCutOff = source.floats._Cutoff ?? 0.5;
  }
  if (outline && (source.floats._OutlineWidth ?? 0) > 0) mat.metadata.unityOutline = lilOutline(source, loaded, variant);
  scene.setRenderingOrder(0, null, null, compareUnityQueue);
};

const SOURCE_ALPHA = 5;

const applyUnityToon = async (
  mat: StandardMaterial,
  texInfo: TextureInfo | undefined,
  scene: Scene,
  textureCache: Map<string, Texture>,
): Promise<void> => {
  const info =
    texInfo && "unity" in texInfo ? (texInfo.unity as UnityMaterialInfo | undefined) : undefined;
  const mode = getUnityToonMode(info);
  if (!info || !mode) return;
  if (mode === "toon" && info.layered) {
    await applyLayeredToon(mat, info, scene, textureCache);
    return;
  }
  const plugin = new UnityToonPlugin(mat);
  configureUnityToonPlugin(plugin, info, mode);
  if (mode === "additive" || mode === "multiply") {
    mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
    mat.alphaMode = mode === "additive" ? Constants.ALPHA_ADD : Constants.ALPHA_MULTIPLY;
    mat.disableDepthWrite = true;
    const { tint, blend } = texInfo as { tint?: Tint | null; blend?: { src: number } | null };
    if (tint && mode === "additive" && blend?.src === SOURCE_ALPHA) mat.alpha = Math.max(0, Math.min(1, info.colors[tint.name].a));
    return;
  }
  const { stocking } = info;
  const [ramp, rmo, normal, face, shade, shadeOffset, stockingMap, stockingMask] = await Promise.all([
    resolveTexture(info.ramp, scene, textureCache, true),
    resolveTexture(info.rmo, scene, textureCache, false),
    resolveTexture(info.normal, scene, textureCache, false, true),
    usesFaceShadowMap(info) ? resolveTexture(info.blend, scene, textureCache, true) : null,
    resolveTexture(info.shade, scene, textureCache, false),
    resolveTexture(info.shadeOffset, scene, textureCache, true),
    resolveTexture(stocking?.map, scene, textureCache, false),
    resolveTexture(stocking?.mask, scene, textureCache, true),
  ]);
  if (ramp) {
    ramp.wrapU = Texture.CLAMP_ADDRESSMODE;
    ramp.wrapV = Texture.CLAMP_ADDRESSMODE;
    plugin.rampTexture = ramp;
  }
  if (rmo) plugin.rmoTexture = applyTextureTransform(rmo, texInfo);
  if (face) plugin.faceTexture = face;
  if (shade) plugin.shadeTexture = applyTextureTransform(shade, texInfo);
  if (shadeOffset) plugin.shadeOffsetTexture = applyTextureTransform(shadeOffset, texInfo);
  if (stocking && stockingMap && stockingMask) {
    plugin.stocking = { map: applyTextureTransform(stockingMap, texInfo), mask: applyTextureTransform(stockingMask, texInfo), uniforms: stocking.uniforms };
  }
  if (normal) mat.bumpTexture = applyTextureTransform(normal, texInfo);
  const baseAlpha = (info.colors._BaseColor || info.colors._Color)?.a ?? 1;
  if (info.floats._BlendMode !== undefined && baseAlpha < 0.999) mat.alpha = baseAlpha;
};

const applySurfaceLayer = (mat: StandardMaterial, texInfo: TextureInfo | undefined, scene: Scene): void => {
  const layer = (texInfo as { layer?: SurfaceLayer | null } | undefined)?.layer;
  if (!layer) return;
  if (layer.isDecal && mat.diffuseTexture?.hasAlpha) {
    mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
    mat.useAlphaFromDiffuseTexture = true;
  } else if (mat.transparencyMode !== Material.MATERIAL_ALPHABLEND) return;
  mat.metadata = { ...mat.metadata, unityQueue: layer.queue };
  scene.setRenderingOrder(0, null, null, compareUnityQueue);
};

const applySoftBlend = (mat: StandardMaterial, texInfo: TextureInfo | undefined, info: UnityMaterialInfo, scene: Scene): void => {
  const { softBlend, tint } = texInfo as { softBlend?: SoftBlend | null; tint?: Tint | null };
  const alpha = tint ? Math.max(0, Math.min(1, info.colors[tint.name].a)) : 1;
  const hasAlpha = !!mat.diffuseTexture?.hasAlpha;
  if (!softBlend || mat.transparencyMode === Material.MATERIAL_ALPHABLEND || (!hasAlpha && alpha === 1)) return;
  applyBlending(mat, { _ZWrite: softBlend.zWrite });
  mat.useAlphaFromDiffuseTexture = hasAlpha;
  mat.alpha = alpha;
  const exported = { diffuseTexture: mat.diffuseTexture, transparencyMode: mat.transparencyMode, backFaceCulling: mat.backFaceCulling, sideOrientation: mat.sideOrientation };
  mat.metadata = { ...mat.metadata, unityQueue: softBlend.queue, softDepth: softBlend.zWrite !== 0, exported };
  mat.sideOrientation = Material.ClockWiseSideOrientation;
  applyCulling(mat, softBlend.cull);
  scene.setRenderingOrder(0, null, null, compareUnityQueue);
};

const applyEmission = async (
  mat: StandardMaterial,
  texInfo: TextureInfo | undefined,
  info: UnityMaterialInfo,
  scene: Scene,
  textureCache: Map<string, Texture>,
): Promise<void> => {
  const color = readEmission(info);
  const mode = getUnityToonMode(info);
  if (!color || mode === "additive" || mode === "multiply" || info.layered) return;
  if (info.onlyGlows) {
    mat.diffuseColor = Color3.Black();
    mat.emissiveColor = Color3.Black();
    new EmissionPlugin(mat, color, mat.diffuseTexture);
    return;
  }
  const mask = readGlowMask(info);
  if (mask) {
    const texture = Math.max(color.r, color.g, color.b) > 0 ? await resolveTexture(info.glowMask, scene, textureCache, true) : null;
    if (texture) new EmissionPlugin(mat, color, null, { ...mask, texture });
    return;
  }
  const texture = await resolveTexture(info.emission, scene, textureCache, false);
  if (info.emission && !texture) return;
  new EmissionPlugin(mat, color, texture && applyTextureTransform(texture, texInfo));
};

const applyTint = (mat: StandardMaterial, texInfo: TextureInfo | undefined, info: UnityMaterialInfo): void => {
  const { tint, blend } = texInfo as { tint?: Tint | null; blend?: { dst: number } | null };
  if (!tint || (!info.lil && getUnityToonMode(info)) || info.layered) return;
  const color = info.colors[tint.name];
  paint(mat, shownTint(color, tint.hdr));
  if (blend?.dst && !info.lil) mat.alpha = Math.max(0, Math.min(1, color.a));
};

const readWetMask = async (slot: MaskSlot | null, scene: Scene, textureCache: Map<string, Texture>): Promise<MaskSource | null> => {
  if (!slot) return null;
  const { meta, channel, alpha } = slot;
  const [texture, rgba] = await Promise.all([resolveTexture(meta, scene, textureCache, alpha), toRGBABytes(meta, alpha)]);
  return texture && rgba ? { texture, rgba, width: meta.m_Width || 0, height: meta.m_Height || 0, channel } : null;
};

const readWetMasks = async (info: UnityMaterialInfo, scene: Scene, textureCache: Map<string, Texture>): Promise<WetMasks> => {
  const slots = wetMaskSlots(info);
  const [skin, metal] = await Promise.all([readWetMask(slots.skin, scene, textureCache), readWetMask(slots.metal, scene, textureCache)]);
  return { skin, metal };
};

export const highlightOf = (texInfo: TextureInfo | undefined): MaskedHighlight | null => {
  const info = texInfo && "unity" in texInfo ? texInfo.unity : undefined;
  return info && !info.lil && getUnityToonMode(info) === "additive" ? readMaskedHighlight(info) : null;
};

const configureMaterial = async (
  mat: StandardMaterial,
  texInfo: TextureInfo | undefined,
  scene: Scene,
  textureCache: Map<string, Texture>,
): Promise<void> => {
  mat.specularColor = new Color3(0, 0, 0);
  mat.specularPower = 0;
  mat.backFaceCulling = false;
  mat.twoSidedLighting = true;
  mat.emissiveColor = new Color3(0.1, 0.1, 0.1);
  const texData =
    texInfo && "texture" in texInfo ? texInfo.texture : (texInfo as TextureMeta | undefined);
  const layers = texInfo && "layers" in texInfo ? texInfo.layers : undefined;
  const info =
    texInfo && "unity" in texInfo ? (texInfo.unity as UnityMaterialInfo | undefined) : undefined;
  const isAdditive = !info?.lil && getUnityToonMode(info) === "additive";
  const isDoubled = !!(texInfo as { doublesBase?: boolean } | undefined)?.doublesBase;
  const found = highlightOf(texInfo);
  const highlight = found && !(texInfo as { hasSides?: boolean }).hasSides ? { ...found, flip: null } : found;
  const colorEdit = highlight ? highlightEdit(highlight) : isAdditive ? PREMULTIPLY : isDoubled ? DOUBLE : null;
  const resolvedTexture = layers?.length
    ? await resolveLayeredTexture(layers, scene, textureCache)
    : await resolveTexture(
        texData as TextureMeta | undefined,
        scene,
        textureCache,
        highlight ? true : texInfo && "transparent" in texInfo ? texInfo.transparent : null,
        false,
        colorEdit,
      );
  if (resolvedTexture) {
    mat.diffuseTexture = highlight ? resolvedTexture : applyTextureTransform(resolvedTexture, texInfo);
  }
  if (info?.lil) await applyLilToon(mat, info.lil, texInfo ?? null, scene, textureCache);
  else await applyUnityToon(mat, texInfo, scene, textureCache);
  if (!info?.lil) applySurfaceLayer(mat, texInfo, scene);
  if (info && !info.lil) applySoftBlend(mat, texInfo, info, scene);
  if (info) {
    if (!info.lil) await applyEmission(mat, texInfo, info, scene, textureCache);
    applyTint(mat, texInfo, info);
    const { baseTexture, transparent, tint } = texInfo as { baseTexture?: string; transparent?: boolean | null; tint?: Tint | null };
    const source: UnityMaterialSource = {
      baseTexture: baseTexture ?? "",
      colors: info.colors,
      tint,
      blended: transparent === true || info.floats._BlendMode !== undefined,
    };
    mat.metadata = { ...mat.metadata, unityMaterial: source };
    const wetMasks = await readWetMasks(info, scene, textureCache);
    addUnityWet(mat, info, wetMasks);
    const wetRole = unityWetRole(info);
    const wetPlugin = mat.pluginManager?.getPlugin<{ skinMask?: { texture: Texture; channel: number; at: (u: number, v: number) => number } | null }>("ModelWet");
    const baseMeta = texData as TextureMeta | undefined;
    if (baseMeta && (wetRole === "skin" || wetRole === "face" || wetPlugin?.skinMask)) {
      const rgba = await toRGBABytes(baseMeta, false);
      if (rgba) {
        registerUnitySkinFromTexture(scene, info, rgba, baseMeta.m_Width || 0, baseMeta.m_Height || 0, wetPlugin?.skinMask ?? null);
      }
    }
  }
  const outline = info && !info.lil ? readUnityOutline(info) : null;
  if (outline) {
    mat.metadata = {
      ...mat.metadata,
      unityOutline: {
        unit: outline.unit,
        width: outline.width,
        color: new Color3(outline.r, outline.g, outline.b),
        ...(outline.painted ? { painted: outline.painted, ...(outline.painted.isTextured && mat.diffuseTexture ? { texture: mat.diffuseTexture as Texture } : {}) } : {}),
      },
    };
  } else if (info && !info.lil && !mat.metadata?.unityOutline && hasUnreadOutline(info)) {
    mat.metadata = { ...mat.metadata, unityOutline: drawnLine(mat) };
  }
};

export const createMaterial = async (
  textures: TextureSlot[],
  textureIdsKey: string,
  scene: Scene,
  materialCache: Map<string, Material>,
  textureCache: Map<string, Texture>,
): Promise<StandardMaterial> => {
  const cacheKey = `single|${textureIdsKey}`;
  if (materialCache.has(cacheKey)) {
    return materialCache.get(cacheKey) as StandardMaterial;
  }
  const mat = new StandardMaterial("mat_" + textureIdsKey, scene);
  await configureMaterial(mat, textures[0] as TextureInfo | undefined, scene, textureCache);
  if (!scene.isDisposed) materialCache.set(cacheKey, mat);
  return mat;
};

export const createMultiMaterial = async (
  textures: TextureSlot[],
  textureIdsKey: string,
  subMeshes: Array<UnityObject>,
  meshName: string,
  scene: Scene,
  materialCache: Map<string, Material>,
  textureCache: Map<string, Texture>,
): Promise<MultiMaterial> => {
  const cacheKey = `multi|${subMeshes.length}|${textureIdsKey}`;
  if (materialCache.has(cacheKey)) {
    return materialCache.get(cacheKey) as MultiMaterial;
  }
  const multiMat = new MultiMaterial(
    "multiMat_" + (meshName || "custom"),
    scene,
  );
  for (let si = 0; si < subMeshes.length; si++) {
    const subMat = new StandardMaterial(`mat_${si}`, scene);
    const texInfo =
      (textures[si] as TextureInfo) || (textures[0] as TextureInfo);
    await configureMaterial(subMat, texInfo, scene, textureCache);
    multiMat.subMaterials.push(subMat);
  }
  if (!scene.isDisposed) materialCache.set(cacheKey, multiMat);
  return multiMat;
};
