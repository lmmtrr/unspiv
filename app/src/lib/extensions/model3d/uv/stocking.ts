import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { TextureMeta } from "./types";

type Rgba = { r: number; g: number; b: number; a: number };
type Vec4 = [number, number, number, number];

const SRGB = 1;
const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 };

export interface StockingInfo {
  map: TextureMeta;
  mask: TextureMeta;
  uniforms: {
    toonStockingColor: Vec4;
    toonStockingShadow: Vec4;
    toonStockingFresnel: Vec4;
    toonStockingSkin: Vec4;
    toonStockingShape: Vec4;
    toonStockingRemap: Vec4;
  };
}
export interface StockingLayer {
  map: Texture;
  mask: Texture;
  uniforms: StockingInfo["uniforms"];
}

export const STOCKING_SAMPLERS = ["toonStockingSampler", "toonStockingMaskSampler"];
const UNIFORMS = ["toonStockingColor", "toonStockingShadow", "toonStockingFresnel", "toonStockingSkin", "toonStockingShape", "toonStockingRemap"] as const;
export const STOCKING_UBO = UNIFORMS.map((name) => ({ name, size: 4, type: "vec4" }));
export const STOCKING_UNIFORMS = UNIFORMS.map((name) => `uniform vec4 ${name};`).join("\n");

const isSrgb = ({ m_ColorSpace = SRGB }: TextureMeta): number => (m_ColorSpace === SRGB ? 1 : 0);

export const isStockingOn = (floats: Record<string, unknown>): boolean => Number(floats._StockingEnable ?? 0) > 0.5;

export const readStocking = (
  floats: Record<string, number>,
  colors: Record<string, Rgba>,
  tex: (name: string) => TextureMeta | null,
): StockingInfo | null => {
  if (!isStockingOn(floats)) return null;
  const map = tex("_StockingMap");
  const mask = tex("_StockingMaskMap");
  if (!map || !mask) return null;
  const tint = (name: string, w: number): Vec4 => {
    const { r, g, b } = colors[name] ?? WHITE;
    return [r, g, b, w];
  };
  const remap = colors._StockingShadingRemap ?? { r: 0, g: 1, b: 1, a: 0 };
  return {
    map,
    mask,
    uniforms: {
      toonStockingColor: tint("_StockingColor", isSrgb(map)),
      toonStockingShadow: tint("_StockingShadowColor", isSrgb(mask)),
      toonStockingFresnel: tint("_StockingFresnelTint", floats._StockingFresnelPower ?? 1),
      toonStockingSkin: tint("_SkinTransmittanceTint", floats._SkinPower ?? 1.42),
      toonStockingShape: [floats._StockingStretching ?? -0.3, floats._StockingThicknessMulti ?? 1, floats._StockingThickness ?? 1, floats._StockingPower ?? 1.8],
      toonStockingRemap: [remap.b, remap.a, 0, 0],
    },
  };
};

export const bindStocking = (buffer: UniformBuffer, { map, mask, uniforms }: StockingLayer): void => {
  for (const name of UNIFORMS) buffer.updateFloat4(name, ...uniforms[name]);
  buffer.setTexture("toonStockingSampler", map);
  buffer.setTexture("toonStockingMaskSampler", mask);
};

export const STOCKING_GLSL = `
uniform sampler2D toonStockingSampler;
uniform sampler2D toonStockingMaskSampler;
vec3 toonStockingOver(vec3 under, vec2 uv, float lit, float facing) {
vec3 skin = pow(max(under, vec3(0.0)), vec3(2.2));
vec3 cloth = texture2D(toonStockingSampler, uv).rgb;
cloth = mix(cloth, pow(cloth, vec3(2.2)), toonStockingColor.w) * toonStockingColor.rgb;
vec4 mask = texture2D(toonStockingMaskSampler, uv);
mask.rgb = mix(mask.rgb, pow(mask.rgb, vec3(2.2)), toonStockingShadow.w);
cloth *= mix(toonStockingShadow.rgb, vec3(1.0), smoothstep(0.0, 1.0, lit * toonStockingRemap.x + toonStockingRemap.y));
float front = clamp(facing, 0.0001, 1.0);
float fresnel = max(1.0 - pow(front, (1.0 - mask.a) * toonStockingShape.w), 0.003) * toonStockingFresnel.w;
cloth *= mix(vec3(1.0), toonStockingFresnel.rgb, fresnel);
float thick = smoothstep(0.0, 1.0, mask.g * toonStockingShape.y + clamp((mask.b - 0.5) * toonStockingShape.x, -1.0, 1.0));
float cover = clamp((pow(front, toonStockingSkin.w) * (thick - 1.0) + 1.0) * toonStockingShape.z, 0.0, 1.0);
cover = mix(cover, 1.0, fresnel);
vec3 worn = mix(skin * toonStockingSkin.rgb, cloth, cover);
return pow(max(mix(skin, worn, mask.r), vec3(0.0)), vec3(1.0 / 2.2));
}`;
