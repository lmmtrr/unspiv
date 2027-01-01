import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import type { Material } from "@babylonjs/core/Materials/material";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";

const DEFINITIONS = `
#ifdef UNREAL_METAL
uniform sampler2D unrealSurfaceSampler;
float unrealStudio(vec3 r, float rough) {
float spread = mix(0.2, 1.0, rough);
float sky = mix(0.1, 0.85, smoothstep(-spread, spread, r.y));
float band = (r.y - 0.4) / mix(0.12, 0.5, rough);
return sky + (1.0 - rough) * 0.6 * exp(-band * band);
}
#endif`;

const SHADE = `
#if defined(UNREAL_METAL) && defined(NORMAL)
vec3 unrealSurface = texture2D(unrealSurfaceSampler, vDiffuseUV).rgb;
vec3 unrealReflected = reflect(-viewDirectionW, normalW);
vec3 unrealMetal = toLinearSpace(baseColor.rgb) * unrealStudio(unrealReflected, unrealSurface.g) * unrealSurface.b;
color.rgb = mix(color.rgb, toGammaSpace(unrealMetal) * clamp(diffuseBase, 0.0, 1.0), unrealSurface.r);
#endif`;

export class MetalPlugin extends MaterialPluginBase {
  private readonly surface: BaseTexture;

  constructor(material: Material, surface: BaseTexture) {
    super(material, "UnrealMetal", 210, { UNREAL_METAL: false }, false);
    this.surface = surface;
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  override getClassName(): string {
    return "UnrealMetalPlugin";
  }

  override prepareDefinesBeforeAttributes(defines: MaterialDefines): void {
    defines._needNormals = true;
  }

  override prepareDefines(defines: MaterialDefines): void {
    defines.UNREAL_METAL = !!defines.DIFFUSE;
  }

  override isReadyForSubMesh(): boolean {
    return this.surface.isReady();
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("unrealSurfaceSampler");
  }

  override bindForSubMesh(buffer: UniformBuffer): void {
    buffer.setTexture("unrealSurfaceSampler", this.surface);
  }

  override getActiveTextures(active: BaseTexture[]): void {
    active.push(this.surface);
  }

  override hasTexture(texture: BaseTexture): boolean {
    return this.surface === texture;
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== "fragment") return null;
    return { CUSTOM_FRAGMENT_DEFINITIONS: DEFINITIONS, CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: SHADE };
  }
}
