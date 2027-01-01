import type { GlowLayer, UnrealMaterialInfo, UnrealTexture } from "./types";

const BASE_COLOR_PARAM =
  /^(base_?colou?r(_?(map|tex(ture)?))?|diffuse(_?(colou?r|map|tex(ture)?))?|albedo(_?(map|tex(ture)?))?|texture_?base|base_?(map|tex(ture)?)|main_?tex(ture)?|colou?r_?(map|tex(ture)?)?|tex_?d)$/i;
const BASE_COLOR_TEXTURE = /(_d|_bc|_col|_colou?r|_basecolou?r|_diffuse|_albedo|C)$/;
const NON_COLOR = /normal|mask|rough|metal|spec|_?ao$|occlusion|shadow|line|id_?map|matcap|ramp|emiss|material_?map|height|depth|noise|flow|(^|[^a-z])(wet|rainy?|drips?)([^a-z]|$)/i;
const NORMAL_TEXTURE = /_n(rm)?$/i;
const FLAT_COLOR = /^base[_ ]?(map)?[_ ]?colou?r([_ ]?0*1)?$/i;
const OPACITY = /^opacity/i;
const LINE_COLOR_PARAM = /^(line_?colou?r|outline_?(colou?r|tex(ture)?)?)$/i;
const textureName = (path: string) => path.split("/").pop() || path;

const packedChannels = (token: string): [number, number, number] | null => {
  const letters = token.replace("AO", "A").replace("O", "A");
  if (!/^[MRAEHS]{3,4}$/.test(letters) || new Set(letters).size !== letters.length) return null;
  const channels: [number, number, number] = [letters.indexOf("M"), letters.indexOf("R"), letters.indexOf("A")];
  return channels.every((c) => c >= 0) ? channels : null;
};

const isPacked = (name: string): boolean => name.split(/[^A-Za-z]+/).some((token) => packedChannels(token) !== null);

const isData = (t: UnrealMaterialInfo["textures"][number]): boolean =>
  NON_COLOR.test(t.name) || isPacked(t.name) || isPacked(textureName(t.texture).split("_").pop()!);

export const pickBaseColorTexture = (info: UnrealMaterialInfo): string | null => {
  const byParam = info.textures.find((t) => BASE_COLOR_PARAM.test(t.name));
  if (byParam) return byParam.texture;
  const byName = info.textures.find(
    (t) => BASE_COLOR_TEXTURE.test(textureName(t.texture)) && !isData(t),
  );
  if (byName) return byName.texture;
  const firstColor = info.textures.find(
    (t) => !isData(t) && !NON_COLOR.test(textureName(t.texture)) && !NORMAL_TEXTURE.test(t.texture),
  );
  return firstColor?.texture ?? null;
};

const toSrgb = (v: number): number => {
  const x = Math.min(1, Math.max(0, v));
  return x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
};

export const pickFlatColor = (info: UnrealMaterialInfo): { color: [number, number, number]; opacity: number } | null => {
  const found = info.vectors.find((v) => FLAT_COLOR.test(v.name))?.value;
  if (!found) return null;
  const sheer = info.blend_mode === "BLEND_Translucent" ? info.scalars.filter((s) => OPACITY.test(s.name)).map((s) => s.value) : [];
  return { color: [toSrgb(found[0]), toSrgb(found[1]), toSrgb(found[2])], opacity: Math.max(0, Math.min(1, ...sheer)) };
};

export const pickLineColorTexture = (info: UnrealMaterialInfo): string | null =>
  info.textures.find((t) => LINE_COLOR_PARAM.test(t.name))?.texture ?? null;

const CUTOUT_PARAM = /^mask_texture$/i;
const CUTOUT_MIN_SHARE = 0.01;
const CUTOUT_MAX_GRAY = 0.25;

export const pickCutoutTexture = (info: UnrealMaterialInfo): string | null =>
  info.blend_mode === "BLEND_Masked" ? (info.textures.find((t) => CUTOUT_PARAM.test(t.name))?.texture ?? null) : null;

type Pixels = Pick<UnrealTexture, "width" | "height" | "pixels">;

export const bakeCutout = (base: Pixels, mask: Pixels): Pixels | null => {
  let open = 0;
  let gray = 0;
  for (let i = 0; i < mask.pixels.length; i += 4) {
    const value = mask.pixels[i];
    if (value < 128) open++;
    if (value >= 32 && value < 224) gray++;
  }
  const total = mask.pixels.length / 4;
  const share = open / total;
  if (gray / total > CUTOUT_MAX_GRAY || !(share >= CUTOUT_MIN_SHARE && share <= 1 - CUTOUT_MIN_SHARE)) return null;
  const width = Math.max(base.width, mask.width);
  const height = Math.max(base.height, mask.height);
  const pixels = new Uint8Array(width * height * 4);
  const at = (t: Pixels, x: number, y: number) => (Math.floor((y * t.height) / height) * t.width + Math.floor((x * t.width) / width)) * 4;
  for (let y = 0, out = 0; y < height; y++) {
    for (let x = 0; x < width; x++, out += 4) {
      const from = at(base, x, y);
      pixels[out] = base.pixels[from];
      pixels[out + 1] = base.pixels[from + 1];
      pixels[out + 2] = base.pixels[from + 2];
      pixels[out + 3] = mask.pixels[at(mask, x, y)];
    }
  }
  return { width, height, pixels };
};

export interface SurfaceMap {
  texture: string;
  channels: [number, number, number];
}

const isSurfaceParam = (name: string): boolean => /metal|rough|occlusion|pbr/i.test(name) || isPacked(name);

export const pickSurfaceMap = (info: UnrealMaterialInfo): SurfaceMap | null => {
  const found = info.textures
    .filter((t) => isSurfaceParam(t.name))
    .sort((a, b) => a.name.length - b.name.length)
    .map((t) => ({ texture: t.texture, channels: packedChannels(textureName(t.texture).split("_").pop()!) }))
    .find((t) => t.channels);
  return found ? { texture: found.texture, channels: found.channels! } : null;
};

const GLOW_TEXTURE = /^(\d+)[_ ]?glow[_ ]?tex(ture)?$/i;
const GLOW_LAYERS_MAX = 3;

export const pickGlowLayers = (info: UnrealMaterialInfo): GlowLayer[] =>
  info.textures
    .flatMap(({ name, texture }) => {
      const layer = GLOW_TEXTURE.exec(name)?.[1];
      if (!layer) return [];
      const find = <T>(list: Array<{ name: string; value: T }>, word: RegExp): T | undefined =>
        list.find((p) => p.name.startsWith(layer) && !/^\d/.test(p.name.slice(layer.length)) && word.test(p.name))?.value;
      const tiling = find(info.vectors, /tiling/i);
      const tint = find(info.vectors, /glow.*colou?r/i);
      const strength = find(info.scalars, /glow.*mul/i) ?? 1;
      if (!tiling || !tint || strength <= 0) return [];
      const color = tint.slice(0, 3).map((v) => Math.max(0, v) * strength) as GlowLayer["color"];
      if (color.every((v) => v === 0)) return [];
      return [{ texture, tiling, color, power: Math.max(0.01, find(info.scalars, /glow.*pow/i) ?? 1) }];
    })
    .slice(0, GLOW_LAYERS_MAX);

const METAL_MIN = 32;

export const unpackSurfacePixels = (pixels: Uint8Array, channels: [number, number, number]): Uint8Array | null => {
  const [metal, rough, occlusion] = channels;
  const out = new Uint8Array(pixels.length);
  let hasMetal = false;
  for (let i = 0; i < pixels.length; i += 4) {
    out[i] = pixels[i + metal];
    out[i + 1] = pixels[i + rough];
    out[i + 2] = pixels[i + occlusion];
    out[i + 3] = 255;
    if (out[i] >= METAL_MIN) hasMetal = true;
  }
  return hasMetal ? out : null;
};

export const isLens = (info: UnrealMaterialInfo | null | undefined): boolean =>
  info?.blend_mode === "BLEND_Translucent" && info.textures.some((t) => /mat_?cap/i.test(t.name));

export const isUntexturedOverlay = (info: UnrealMaterialInfo | null | undefined): boolean =>
  info?.blend_mode === "BLEND_Translucent" && info.textures.length === 0;

export type OverlayBlend = "additive" | "modulate";

export const overlayBlend = (info: UnrealMaterialInfo | null | undefined): OverlayBlend | null => {
  if (info?.blend_mode === "BLEND_Additive") return "additive";
  if (info?.blend_mode === "BLEND_Modulate") return "modulate";
  return null;
};

export const bakeOverlayPixels = (pixels: Uint8Array, blend: OverlayBlend): Uint8Array => {
  const neutral = blend === "modulate" ? 255 : 0;
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255;
    for (let c = 0; c < 3; c++) out[i + c] = Math.round(neutral + (pixels[i + c] - neutral) * alpha);
    out[i + 3] = 255;
  }
  return out;
};
