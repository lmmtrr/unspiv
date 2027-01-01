import { Constants } from "@babylonjs/core/Engines/constants";
import { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { Scene } from "@babylonjs/core/scene";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import type { BlendFactors } from "./texture_resolver";

export const UNITY_BLEND = { zero: 0, one: 1, dstColor: 2, srcColor: 3, srcAlpha: 5, oneMinusSrcColor: 6, oneMinusSrcAlpha: 10 };

class GlowPlugin extends MaterialPluginBase {
  constructor(material: Material, private readonly isWeighted: boolean) {
    super(material, "SpriteGlow", 230, { SPRITE_GLOW: false, SPRITE_WEIGHTED: false });
    this._enable(true);
  }

  public override getClassName(): string {
    return "SpriteGlowPlugin";
  }

  public override prepareDefines(defines: MaterialDefines): void {
    defines["SPRITE_GLOW"] = true;
    defines["SPRITE_WEIGHTED"] = this.isWeighted;
  }

  public override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== "fragment") return null;
    return {
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#ifdef SPRITE_GLOW
#ifdef SPRITE_WEIGHTED
color.rgb *= color.a;
#endif
color.a = clamp(max(color.r, max(color.g, color.b)), 0.0, 1.0);
#endif
`,
    };
  }
}

export const createSpriteMaterial = (name: string, texture: Texture, blend: BlendFactors | null, scene: Scene): StandardMaterial => {
  const material = new StandardMaterial(name, scene);
  const { src, dst } = blend ?? { src: UNITY_BLEND.srcAlpha, dst: UNITY_BLEND.oneMinusSrcAlpha };
  material.diffuseTexture = texture;
  material.useAlphaFromDiffuseTexture = true;
  material.disableLighting = true;
  material.emissiveColor = Color3.White();
  material.specularColor = Color3.Black();
  material.backFaceCulling = false;
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;
  material.disableDepthWrite = true;
  material.alphaMode = Constants.ALPHA_COMBINE;
  if (dst === UNITY_BLEND.one || dst === UNITY_BLEND.oneMinusSrcColor) {
    new GlowPlugin(material, src === UNITY_BLEND.srcAlpha);
    material.alphaMode = Constants.ALPHA_ONEONE_ONEONE;
  } else if ((src === UNITY_BLEND.dstColor || src === UNITY_BLEND.zero) && (dst === UNITY_BLEND.zero || dst === UNITY_BLEND.srcColor)) {
    material.alphaMode = Constants.ALPHA_MULTIPLY;
  } else if (src === UNITY_BLEND.one && dst === UNITY_BLEND.oneMinusSrcAlpha) {
    material.alphaMode = Constants.ALPHA_PREMULTIPLIED_PORTERDUFF;
  }
  return material;
};
