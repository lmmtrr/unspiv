import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import type { UnityMaterialInfo } from "./unity_toon";

export const EMISSION_COLOR = "_EmissionColor";
const EMISSION_KEYWORD = "_EMISSION";
const PLUGIN_NAME = "UnityEmission";
const MASK_FLOOR = 0.02;

type Rgb = { r: number; g: number; b: number };
type Pixels = { rgba: Uint8Array; width: number; height: number };
export type GlowMask = { texture: BaseTexture; gain: number; albedo: number };
export type PaintedGlow = { texture: BaseTexture; color: Rgb; albedo: number };

export const readGlowMask = ({ masksGlow, colors, floats }: UnityMaterialInfo): Omit<GlowMask, "texture"> | null =>
  masksGlow && colors._DefValue ? { gain: colors._DefValue.g, albedo: floats._EmissionAlbedoScale ?? 0 } : null;

export const bakeGlow = (mask: Pixels, base: Pixels | null, { gain, albedo }: { gain?: number; albedo: number }, tint: Rgb): Uint8Array => {
  const out = new Uint8Array(mask.width * mask.height * 4);
  const tints = [tint.r, tint.g, tint.b];
  for (let y = 0; y < mask.height; y++) {
    for (let x = 0; x < mask.width; x++) {
      const at = (y * mask.width + x) * 4;
      const from = base ? (Math.floor((y * base.height) / mask.height) * base.width + Math.floor((x * base.width) / mask.width)) * 4 : 0;
      const glowOf = (c: number) => (gain === undefined ? ((mask.rgba[at + c] / 255) ** 2.2 * mask.rgba[at + 3]) / 255 : Math.max(0, (mask.rgba[at + 1] / 255) * gain - MASK_FLOOR));
      for (let c = 0; c < 3; c++) {
        const color = ((base ? base.rgba[from + c] / 255 : 1) * tints[c]) ** 2.2;
        out[at + c] = Math.round(Math.min(1, glowOf(c) * (1 + (color - 1) * albedo)) ** (1 / 2.2) * 255);
      }
      out[at + 3] = 255;
    }
  }
  return out;
};

export const readEmission = (info: UnityMaterialInfo): Rgb | null => {
  const { keywords, colors, onlyGlows } = info;
  const color = colors[EMISSION_COLOR];
  return color && (onlyGlows || readGlowMask(info) || keywords.includes(EMISSION_KEYWORD)) ? { r: color.r, g: color.g, b: color.b } : null;
};

export class EmissionPlugin extends MaterialPluginBase {
  constructor(material: Material, public color: Rgb, public readonly texture: BaseTexture | null, public readonly mask: GlowMask | null = null) {
    super(material, PLUGIN_NAME, 260, { UNITY_EMISSION: false, UNITY_EMISSION_MAP: false, UNITY_EMISSION_MASK: false });
    this._enable(true);
  }

  public override getClassName(): string {
    return "UnityEmissionPlugin";
  }

  private get maps(): BaseTexture[] {
    return [this.texture, this.mask?.texture].filter((map): map is BaseTexture => !!map);
  }

  public override prepareDefines(defines: MaterialDefines): void {
    defines["UNITY_EMISSION"] = this.maps.length === 0 || !!defines["DIFFUSE"];
    defines["UNITY_EMISSION_MAP"] = !!this.texture;
    defines["UNITY_EMISSION_MASK"] = !!this.mask;
  }

  public override isReadyForSubMesh(): boolean {
    return this.maps.every((map) => map.isReadyOrNotBlocking());
  }

  public override getSamplers(samplers: string[]): void {
    samplers.push("emissionSampler", "emissionMaskSampler");
  }

  public override getUniforms(): { ubo: Array<{ name: string; size: number; type: string }>; fragment: string } {
    return {
      ubo: [{ name: "emissionTint", size: 3, type: "vec3" }, { name: "emissionMask", size: 2, type: "vec2" }],
      fragment: "uniform vec3 emissionTint;\nuniform vec2 emissionMask;",
    };
  }

  public override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    const { r, g, b } = this.color;
    uniformBuffer.updateFloat3("emissionTint", Math.max(0, r), Math.max(0, g), Math.max(0, b));
    uniformBuffer.updateFloat2("emissionMask", this.mask?.gain ?? 0, this.mask?.albedo ?? 0);
    if (this.texture) uniformBuffer.setTexture("emissionSampler", this.texture);
    if (this.mask) uniformBuffer.setTexture("emissionMaskSampler", this.mask.texture);
  }

  public override getActiveTextures(textures: BaseTexture[]): void {
    textures.push(...this.maps);
  }

  public override hasTexture(texture: BaseTexture): boolean {
    return this.maps.includes(texture);
  }

  public override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== "fragment") return null;
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef UNITY_EMISSION_MAP
uniform sampler2D emissionSampler;
#endif
#ifdef UNITY_EMISSION_MASK
uniform sampler2D emissionMaskSampler;
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#ifdef UNITY_EMISSION
vec3 emissionLight = emissionTint;
#ifdef UNITY_EMISSION_MAP
emissionLight *= pow(texture2D(emissionSampler, vDiffuseUV).rgb, vec3(2.2));
#endif
#ifdef UNITY_EMISSION_MASK
emissionLight *= max(texture2D(emissionMaskSampler, vDiffuseUV).g * emissionMask.x - ${MASK_FLOOR}, 0.0) * mix(vec3(1.0), pow(max(baseColor.rgb * diffuseColor, vec3(0.0)), vec3(2.2)), emissionMask.y);
#endif
color.rgb = pow(pow(max(color.rgb, vec3(0.0)), vec3(2.2)) + emissionLight, vec3(1.0 / 2.2));
#endif`,
    };
  }
}

export const emissionOf = (material: Material): EmissionPlugin | null => (material.pluginManager?.getPlugin(PLUGIN_NAME) ?? null) as EmissionPlugin | null;

export const exportedEmission = (material: Material, baked: BaseTexture | null = null): { color: Color3; texture: BaseTexture | null } => {
  const plugin = emissionOf(material);
  if (!plugin || (plugin.mask && !baked)) return { color: Color3.Black(), texture: null };
  const { r, g, b } = plugin.color;
  const [red, green, blue] = [r, g, b].map((value) => Math.min(1, Math.max(0, value)));
  return { color: new Color3(red, green, blue), texture: red + green + blue > 0 ? (baked ?? plugin.texture) : null };
};
