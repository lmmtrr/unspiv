import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import type { Material } from "@babylonjs/core/Materials/material";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import type { Scene } from "@babylonjs/core/scene";
import type { GlowLayer } from "./types";

export const GLOW_UV_KIND = "unrealGlowUv";

const SLOTS = [0, 1, 2];

const VERTEX_DEFINITIONS = `
#ifdef UNREAL_GLOW
attribute vec2 ${GLOW_UV_KIND};
varying vec2 vUnrealGlowUv;
#endif`;

const VERTEX_MAIN_END = `
#ifdef UNREAL_GLOW
vUnrealGlowUv = ${GLOW_UV_KIND};
#endif`;

const DEFINITIONS = `
#ifdef UNREAL_GLOW
varying vec2 vUnrealGlowUv;
${SLOTS.map((i) => `#ifdef UNREAL_GLOW${i}\nuniform sampler2D unrealGlowSampler${i};\n#endif`).join("\n")}
vec3 unrealGlow(vec3 texel, vec4 tint) {
return pow(max(toLinearSpace(texel), vec3(0.00001)), vec3(tint.w)) * tint.rgb;
}
#endif`;

const SHADE = `
#ifdef UNREAL_GLOW
vec3 unrealGlowSum = vec3(0.0);
${SLOTS.map((i) => `#ifdef UNREAL_GLOW${i}\nunrealGlowSum += unrealGlow(texture2D(unrealGlowSampler${i}, vUnrealGlowUv * unrealGlowTiling${i}.xy + unrealGlowTiling${i}.zw).rgb, unrealGlowTint${i});\n#endif`).join("\n")}
color.rgb = toGammaSpace(clamp(toLinearSpace(max(color.rgb, vec3(0.0))) + unrealGlowSum, 0.0, 1.0));
#endif`;

export type LoadedGlow = Omit<GlowLayer, "texture"> & { texture: BaseTexture };

const UNIFORMS = SLOTS.flatMap((i) => [`unrealGlowTiling${i}`, `unrealGlowTint${i}`]);

export class GlowPlugin extends MaterialPluginBase {
  constructor(material: Material, private readonly layers: LoadedGlow[]) {
    super(material, "UnrealGlow", 265, { UNREAL_GLOW: false, UNREAL_GLOW0: false, UNREAL_GLOW1: false, UNREAL_GLOW2: false }, false);
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  override getClassName(): string {
    return "UnrealGlowPlugin";
  }

  override prepareDefines(defines: MaterialDefines, _scene: Scene, mesh: AbstractMesh): void {
    defines.UNREAL_GLOW = mesh.isVerticesDataPresent(GLOW_UV_KIND);
    for (const i of SLOTS) defines[`UNREAL_GLOW${i}`] = defines.UNREAL_GLOW && i < this.layers.length;
  }

  override getAttributes(attributes: string[], _scene: Scene, mesh: AbstractMesh): void {
    if (mesh.isVerticesDataPresent(GLOW_UV_KIND)) attributes.push(GLOW_UV_KIND);
  }

  override isReadyForSubMesh(): boolean {
    return this.layers.every((layer) => layer.texture.isReady());
  }

  override getSamplers(samplers: string[]): void {
    samplers.push(...SLOTS.map((i) => `unrealGlowSampler${i}`));
  }

  override getUniforms() {
    return {
      ubo: UNIFORMS.map((name) => ({ name, size: 4, type: "vec4" })),
      fragment: `#ifdef UNREAL_GLOW\n${UNIFORMS.map((name) => `uniform vec4 ${name};`).join("\n")}\n#endif`,
    };
  }

  override bindForSubMesh(buffer: UniformBuffer): void {
    this.layers.forEach((layer, i) => {
      buffer.updateFloat4(`unrealGlowTiling${i}`, ...layer.tiling);
      buffer.updateFloat4(`unrealGlowTint${i}`, ...layer.color, layer.power);
      buffer.setTexture(`unrealGlowSampler${i}`, layer.texture);
    });
  }

  override getActiveTextures(active: BaseTexture[]): void {
    active.push(...this.layers.map((layer) => layer.texture));
  }

  override hasTexture(texture: BaseTexture): boolean {
    return this.layers.some((layer) => layer.texture === texture);
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType === "vertex") return { CUSTOM_VERTEX_DEFINITIONS: VERTEX_DEFINITIONS, CUSTOM_VERTEX_MAIN_END: VERTEX_MAIN_END };
    if (shaderType !== "fragment") return null;
    return { CUSTOM_FRAGMENT_DEFINITIONS: DEFINITIONS, CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: SHADE };
  }
}
