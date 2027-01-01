import { lilQueue, lilShaderAlias, lilTextureNames, lilVariant, type LilVariant } from "../lilToon";
import type { ToonSource, Vec4 } from "../toonPlugin";
import type { JSONValue, TextureMeta } from "./types";
import type { UnityMaterialInfo } from "./unity_toon";

const SRGB = 1;
const QUEUE_FROM_SHADER = -1;

type Pair = { x?: JSONValue; y?: JSONValue } | undefined;
export interface LilTexture {
  meta: TextureMeta;
  transform: Vec4;
  srgb: boolean;
}
export interface LilMaterial {
  variant: LilVariant;
  queue: number;
  source: ToonSource;
  textures: Record<string, LilTexture>;
}

const readTransform = (env: Record<string, JSONValue>): Vec4 => {
  const [scale, offset] = [env.m_Scale as Pair, env.m_Offset as Pair];
  return [Number(scale?.x ?? 1), Number(scale?.y ?? 1), Number(offset?.x ?? 0), Number(offset?.y ?? 0)];
};

export const readLilGlow = ({ source: { floats, colors }, variant, textures }: LilMaterial): { color: { r: number; g: number; b: number }; albedo: number } | null => {
  const [r, g, b, a] = colors._EmissionColor ?? [1, 1, 1, 1];
  const strength = (floats._EmissionBlend ?? 1) * a;
  const isPlain = !variant.lite && !textures._EmissionBlendMask && (floats._EmissionMap_UVMode ?? 0) === 0 && (floats._EmissionBlendMode ?? 1) === 1;
  if (!((floats._UseEmission ?? 0) > 0.5) || !textures._EmissionMap || !isPlain || !(strength > 0)) return null;
  return { color: { r: r * strength, g: g * strength, b: b * strength }, albedo: Math.max(0, Math.min(1, floats._EmissionMainStrength ?? 0)) };
};

export const readLilMaterial = (
  { shaderName, floats, colors, keywords }: Pick<UnityMaterialInfo, "shaderName" | "floats" | "colors" | "keywords">,
  customQueue: number,
  texEnvs: Record<string, JSONValue>,
  resolveTex: (texEnv: Record<string, JSONValue>) => TextureMeta | null,
): LilMaterial | null => {
  const alias = lilShaderAlias(shaderName);
  if (shaderName && !alias) return null;
  const shader = alias ?? "";
  const variant = lilVariant(shader, floats);
  if (!variant) return null;
  const source: ToonSource = {
    keywords,
    floats,
    colors: Object.fromEntries(Object.entries(colors).map(([name, { r, g, b, a }]) => [name, [r, g, b, a] as Vec4])),
  };
  const textures: Record<string, LilTexture> = {};
  for (const name of lilTextureNames(source, variant)) {
    const env = texEnvs[name] as Record<string, JSONValue> | undefined;
    const meta = env ? resolveTex(env) : null;
    if (meta) textures[name] = { meta, transform: readTransform(env!), srgb: (meta.m_ColorSpace ?? SRGB) === SRGB };
  }
  const queue = Number.isFinite(customQueue) && customQueue !== QUEUE_FROM_SHADER ? customQueue : lilQueue(shader, variant);
  return { variant, queue, source, textures };
};
