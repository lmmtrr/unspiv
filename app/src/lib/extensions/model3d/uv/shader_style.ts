import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import type { Material } from "@babylonjs/core/Materials/material";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { Scene } from "@babylonjs/core/scene";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { PBRBaseMaterial } from "@babylonjs/core/Materials/PBR/pbrBaseMaterial";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import { Constants } from "@babylonjs/core/Engines/constants";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { state } from "./state";
import { bindKeyLight, keyLightGlsl, keyLightOf, placeKeyLight, type KeyLight } from "./key_light";
import { VOLUME, angleDirection, layeredLighting, linearRgb, viewKeyLight } from "./layered_toon";
import {
  SHADOW_MAP_UBO,
  SHADOW_MAP_UNIFORMS,
  STYLE_PLUGIN,
  bindShadowMap,
  getShadowMap,
  shadowMapGlsl,
  type UnityToonPlugin,
} from "./unity_toon";
import { skinMaterialRole, type SkinRole } from "./wet/settings";

export const SHADER_STYLES = ["original", "cel", "soft", "real"] as const;
export type ShaderStyle = (typeof SHADER_STYLES)[number];

export const asShaderStyle = (value: unknown): ShaderStyle => SHADER_STYLES.find((style) => style === value) ?? "original";

const SHADOW_PREFIX = "styleShadow";
const RESERVED_SAMPLERS = 5;
const OWN_LIGHTING = ["LayeredToon", "LilToon", "Uts"];
const OVERLAY_BLENDS = new Set<number>([Constants.ALPHA_ADD, Constants.ALPHA_ONEONE, Constants.ALPHA_MULTIPLY, Constants.ALPHA_SCREENMODE, Constants.ALPHA_SUBTRACT]);
const flagOf = (style: ShaderStyle): string => `MODEL_STYLE_${style.toUpperCase()}`;
const ownShadow = (code: string): string => code.replaceAll("toonShadow", SHADOW_PREFIX);
const vec = ({ x, y, z }: Vector3): string => `vec3(${[x, y, z].map((value) => value.toFixed(6)).join(", ")})`;

const MEASURED_RAMP = `
vec4 ltRamp = vec4(1.0);
ltRamp.a = mix(mix(1.0, 0.86, smoothstep(0.33, 0.47, ltS)), 0.15 * (1.0 - smoothstep(0.55, 0.68, ltS)), smoothstep(0.475, 0.5, ltS));
ltRamp.rgb = mix(vec3(0.93, 0.474, 0.468), vec3(1.0), smoothstep(0.475, 0.53, ltS));`;

const SURFACE = `
vec3 styleBase = vec3(1.0);
vec3 styleOwnShade = vec3(1.0);
vec3 styleGlow = vec3(0.0);
vec3 styleN = normalW;
float styleMetal = 0.0;
float styleRough = 0.6;
float styleOcclusion = 1.0;
#ifdef MODEL_STYLE_PBR
styleBase = surfaceAlbedo;
styleGlow = finalEmissive;
#ifndef UNLIT
styleBase = baseColor;
styleRough = clamp(1.0 - reflectivityOut.microSurface, 0.0, 1.0);
#ifdef METALLICWORKFLOW
styleMetal = clamp(reflectivityOut.metallic, 0.0, 1.0);
#endif
#endif
styleOwnShade = styleBase;
#elif defined(LIL_TOON) && defined(DIFFUSE) && defined(NORMAL)
styleBase = lilAlbedo;
styleOwnShade = lilAlbedo;
styleN = lilN;
#ifdef LIL_SHADOW
styleOwnShade = mix(lilAlbedo, mix(lilAlbedo, lilShadeTex1.rgb, lilShadeTex1.a) * lilShadowColor1.rgb, clamp(lilSurface.w, 0.0, 1.0));
#endif
#elif defined(UTS_TOON) && defined(DIFFUSE) && defined(NORMAL)
styleBase = utsBase.rgb * utsColor.rgb;
styleOwnShade = utsFirst * utsShadeColor1.rgb;
styleN = utsN;
#else
styleBase = baseColor.rgb * clamp(diffuseColor + vAmbientColor, 0.0, 1.0);
styleOwnShade = styleBase;
#ifdef UNITY_TOON
styleBase *= toonBaseColor;
styleOwnShade = styleBase;
#ifdef UNITY_TOON_SHADE
styleOwnShade = toonShadeColor * toonBaseColor;
#endif
#ifdef UNITY_TOON_STOCKING
styleBase = toonUnshaded;
styleOwnShade = styleBase;
#endif
#endif
styleBase = toLinearSpace(max(styleBase, vec3(0.0)));
styleOwnShade = toLinearSpace(max(styleOwnShade, vec3(0.0)));
#if defined(LAYERED_TOON)
styleBase *= ltBaseColor.rgb * ltMultiplyColor.rgb;
styleOwnShade = mix(ltShade.rgb * ltBaseColor.rgb * ltMultiplyColor.rgb, styleBase * vec3(0.93, 0.474, 0.468), ltShade.a);
styleMetal = ltMetal;
styleRough = 1.0 - ltSmooth;
#endif
#if defined(UNREAL_METAL) && defined(NORMAL)
styleMetal = clamp(unrealSurface.r, 0.0, 1.0);
styleRough = clamp(unrealSurface.g, 0.0, 1.0);
styleOcclusion = clamp(unrealSurface.b, 0.0, 1.0);
#endif
#endif
vec3 styleV = normalize(vEyePosition.xyz - vPositionW);
if (dot(styleN, styleV) < -0.2) styleN = -styleN;
float styleLuma = dot(styleBase, vec3(0.2126, 0.7152, 0.0722));
float styleSkin = styleTraits.x;
float styleWarm = max(styleSkin, smoothstep(0.03, 0.12, styleBase.r - styleBase.g) * smoothstep(0.0, 0.04, styleBase.g - styleBase.b) * smoothstep(0.35, 0.6, styleBase.r) * smoothstep(0.2, 0.35, styleBase.b));
vec3 styleShade = styleBase * mix(vec3(0.47, 0.43, 0.47), vec3(0.89, 0.53, 0.49), styleWarm);
styleOwnShade = min(styleOwnShade, styleBase);
float styleDarker = 1.0 - dot(styleOwnShade, vec3(0.2126, 0.7152, 0.0722)) / max(styleLuma, 1e-4);
styleShade = mix(styleShade, styleOwnShade, smoothstep(0.03, 0.1, styleDarker));`;

const CEL = `
vec3 ltV = styleV;
vec3 ltN = styleN;
vec3 ltRight = normalize(styleCamRight - ltV * dot(styleCamRight, ltV));
vec3 ltUp = normalize(cross(ltV, ltRight));
if (dot(ltUp, styleCamUp) < 0.0) ltUp = -ltUp;
vec3 ltNv = vec3(dot(ltN, ltRight), dot(ltN, ltUp), dot(ltN, ltV));
vec3 ltLight = ${vec(angleDirection(VOLUME.mainLightAngle.x, VOLUME.mainLightAngle.y))};
if (styleKeyAxis.w > 0.0) ${viewKeyLight("styleL")}
vec3 ltLightColor = ${vec(linearRgb(VOLUME.lightColor))};
vec4 ltMatCapParam = vec4(${VOLUME.matCapOffset.toFixed(4)}, 1.0, ${VOLUME.shadeApplyRatio.toFixed(4)}, 0.0);
vec3 ltShadeMultiply = ${vec(linearRgb(VOLUME.shadeColorMultiply))};
vec3 ltShadeAdditive = ${vec(linearRgb(VOLUME.shadeColorAdditive))};
vec4 ltRimLight = vec4(${vec(angleDirection(VOLUME.rimAngle.x, VOLUME.rimAngle.y))}, ${VOLUME.rimPower.toFixed(4)});
vec4 ltRimColor = vec4(${vec(linearRgb(VOLUME.rimColor))}, ${VOLUME.rimBaseColorRatio.toFixed(4)});
float ltSkinSaturation = ${VOLUME.skinSaturation.toFixed(4)};
vec3 ltEyeHighlight = ${vec(linearRgb(VOLUME.eyeHighlightColor))};
float ltShaderType = 0.0;
vec2 ltSpecularThreshold = vec2(0.6, 0.05);
vec3 ltRampAddColor = vec3(1.0);
vec4 ltBaseColor = vec4(1.0);
vec4 ltMultiplyColor = vec4(1.0);
vec2 ltUV = vec2(0.0);
vec4 ltBase = vec4(styleBase, 1.0);
vec4 ltShade = vec4(styleShade, styleSkin);
vec4 ltDef = vec4(mix(0.5, 0.74, styleTraits.y) * mix(0.4, 1.0, styleOcclusion), styleMetal > 0.0 ? 1.0 - styleRough : 0.5, styleMetal * 0.5, styleMetal);
vec4 ltVc = vec4(0.0, 1.0, 0.0, 0.0);
${layeredLighting("", "styleShadowLit", MEASURED_RAMP)}
styleColor = ltColor;`;

const SOFT = `
float styleLit = smoothstep(0.15, 0.85, dot(styleN, styleL) * 0.5 + 0.5) * mix(0.35, 1.0, styleShadowLit);
float styleEdge = pow(1.0 - clamp(dot(styleN, styleV), 0.0, 1.0), 3.0);
styleColor = mix(styleShade, styleBase, styleLit) + styleBase * styleEdge * 0.25;`;

const REAL = `
float styleA = max(styleRough * styleRough, 0.01);
vec3 styleH = normalize(styleL + styleV);
float styleNL = clamp(dot(styleN, styleL), 0.0, 1.0);
float styleNV = clamp(dot(styleN, styleV), 0.001, 1.0);
float styleNH = clamp(dot(styleN, styleH), 0.0, 1.0);
float styleLH = clamp(dot(styleL, styleH), 0.0, 1.0);
vec3 styleF0 = mix(vec3(0.04), styleBase, styleMetal);
float styleSpread = styleNH * styleNH * (styleA * styleA - 1.0) + 1.0;
float styleD = styleA * styleA / (styleSpread * styleSpread);
float styleG = 0.25 / max(mix(2.0 * styleNL * styleNV, styleNL + styleNV, styleA) * 0.5, 1e-3);
vec3 styleF = styleF0 + (1.0 - styleF0) * pow(1.0 - styleLH, 5.0);
vec3 styleR = reflect(-styleV, styleN);
float styleBlur = mix(0.15, 1.0, styleRough);
vec3 styleSky = mix(vec3(0.12, 0.11, 0.10), vec3(0.75, 0.80, 0.88), smoothstep(-styleBlur, styleBlur, styleR.y));
vec3 styleEnv = styleF0 + (max(vec3(1.0 - styleRough), styleF0) - styleF0) * pow(1.0 - styleNV, 5.0);
vec3 styleAmbient = mix(vec3(0.30, 0.27, 0.25), vec3(0.52, 0.55, 0.60), styleN.y * 0.5 + 0.5) * styleOcclusion;
vec3 styleDiffuse = styleBase * (1.0 - styleMetal);
styleColor = styleDiffuse * (styleAmbient + vec3(0.72, 0.69, 0.65) * styleNL * styleShadowLit);
styleColor += styleD * styleG * styleF * styleNL * styleShadowLit * 0.7;
styleColor += styleSky * styleEnv * styleOcclusion;`;

const LIT_ONLY = `
float styleKeyLit = smoothstep(0.35, 0.65, dot(styleN, styleL) * 0.5 + 0.5) * styleShadowLit;
vec3 styleKeyShade = pow(clamp(styleShade / max(styleBase, vec3(1e-4)), 0.0, 1.0), vec3(1.0 / 2.2));`;

const mainCode = (target: string): string => `
#ifdef MODEL_STYLE
{
${SURFACE}
${keyLightGlsl("styleL", "styleKeyAt", "styleKeyAxis", "styleN")}
vec3 styleColor = styleBase;
#ifdef MODEL_STYLE_SHADOW
${ownShadow(shadowMapGlsl("styleN"))}
#else
float styleShadowLit = 1.0;
#endif
#if defined(MODEL_STYLE_CEL)
${CEL}
#elif defined(MODEL_STYLE_SOFT)
${SOFT}
#elif defined(MODEL_STYLE_REAL)
${REAL}
#endif
#ifdef MODEL_STYLE_LIGHT
${LIT_ONLY}
${target}.rgb *= mix(styleKeyShade, vec3(1.0), styleKeyLit);
#else
#ifdef UNITY_TOON_BAND
styleColor *= toonHighlight;
#endif
styleColor += styleGlow;
${target}.rgb = toGammaSpace(clamp(styleColor, 0.0, 1.0));
#ifdef PREMULTIPLYALPHA
${target}.rgb *= ${target}.a;
#endif
#endif
}
#endif`;

export class ShaderStylePlugin extends MaterialPluginBase {
  private readonly isPbr: boolean;

  constructor(material: Material, private readonly role: SkinRole | null) {
    super(
      material,
      STYLE_PLUGIN,
      215,
      Object.fromEntries(["MODEL_STYLE", "MODEL_STYLE_PBR", "MODEL_STYLE_SHADOW", "MODEL_STYLE_LIGHT", ...SHADER_STYLES.map(flagOf)].map((flag) => [flag, false])),
      false,
    );
    this.isPbr = material instanceof PBRBaseMaterial;
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  override getClassName(): string {
    return "ShaderStylePlugin";
  }

  get style(): ShaderStyle {
    const { shaderStyle } = state;
    const keepsOwn = OVERLAY_BLENDS.has(this._material.alphaMode) || (shaderStyle === "cel" && !!this._material.pluginManager?.getPlugin("LayeredToon"));
    return keepsOwn ? "original" : shaderStyle;
  }

  get lightsOnly(): boolean {
    if (this.style !== "original" || !keyLightOf(this._material.getScene()) || OVERLAY_BLENDS.has(this._material.alphaMode)) return false;
    const { pluginManager } = this._material;
    const reacts = OWN_LIGHTING.some((name) => pluginManager?.getPlugin(name));
    return !reacts && pluginManager?.getPlugin<UnityToonPlugin>("UnityToon")?.toonMode !== "toon";
  }

  private get active(): boolean {
    return this.style !== "original" || this.lightsOnly;
  }

  get usesShadow(): boolean {
    const units = this._material.getScene().getEngine().getCaps().maxTexturesImageUnits;
    return this.active && this._material.getActiveTextures().length + RESERVED_SAMPLERS < units;
  }

  override prepareDefinesBeforeAttributes(defines: MaterialDefines): void {
    if (this.active) defines._needNormals = true;
  }

  override prepareDefines(defines: MaterialDefines, scene: Scene): void {
    const { style } = this;
    for (const name of SHADER_STYLES) defines[flagOf(name)] = name === style;
    defines.MODEL_STYLE = this.active;
    defines.MODEL_STYLE_LIGHT = this.lightsOnly;
    defines.MODEL_STYLE_PBR = this.isPbr;
    defines.MODEL_STYLE_SHADOW = this.usesShadow;
    if (defines.MODEL_STYLE_SHADOW) getShadowMap(scene);
  }

  override isReadyForSubMesh(_defines: MaterialDefines, scene: Scene): boolean {
    return !this.usesShadow || getShadowMap(scene).depthMap.isReady();
  }

  override getSamplers(samplers: string[]): void {
    samplers.push(`${SHADOW_PREFIX}MapSampler`);
  }

  override getUniforms() {
    return {
      ubo: [
        { name: "styleCamRight", size: 3, type: "vec3" },
        { name: "styleCamUp", size: 3, type: "vec3" },
        { name: "styleKeyAt", size: 4, type: "vec4" },
        { name: "styleKeyAxis", size: 4, type: "vec4" },
        { name: "styleTraits", size: 2, type: "vec2" },
        ...SHADOW_MAP_UBO.map((uniform) => ({ ...uniform, name: ownShadow(uniform.name) })),
      ],
      fragment: `#ifdef MODEL_STYLE
uniform vec3 styleCamRight;
uniform vec3 styleCamUp;
uniform vec4 styleKeyAt;
uniform vec4 styleKeyAxis;
uniform vec2 styleTraits;
${ownShadow(SHADOW_MAP_UNIFORMS)}
#endif`,
    };
  }

  override bindForSubMesh(buffer: UniformBuffer, scene: Scene): void {
    if (!this.active) return;
    const camera = scene.activeCamera;
    buffer.updateVector3("styleCamRight", camera ? camera.getDirection(Vector3.Right()) : Vector3.Right());
    buffer.updateVector3("styleCamUp", camera ? camera.getDirection(Vector3.Up()) : Vector3.Up());
    bindKeyLight(buffer, camera, "styleKeyAt", "styleKeyAxis");
    buffer.updateFloat2("styleTraits", this.role ? 1 : 0, this.role === "face" ? 1 : 0);
    if (this.usesShadow) bindShadowMap(buffer, scene, SHADOW_PREFIX);
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== "fragment") return null;
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef MODEL_STYLE_SHADOW
uniform sampler2D ${SHADOW_PREFIX}MapSampler;
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: mainCode(this.isPbr ? "finalColor" : "color"),
    };
  }
}

const roleOf = (material: Material): SkinRole | null => {
  const wet = material.pluginManager?.getPlugin<MaterialPluginBase & { pattern: number }>("ModelWet");
  if (!wet) return skinMaterialRole(material.name, null, null);
  return wet.pattern <= 0 ? null : wet.pattern < 1 ? "face" : "skin";
};

const isStylable = (material: Material | null): material is Material => {
  if (material instanceof PBRBaseMaterial) return true;
  if (!(material instanceof StandardMaterial)) return false;
  return !material.disableLighting || (material.emissiveTexture !== null && material.emissiveTexture === material.diffuseTexture);
};

export const addShaderStyles = (meshes: AbstractMesh[]): void => {
  const materials = new Set(meshes.flatMap(({ material }) => (material instanceof MultiMaterial ? material.subMaterials : [material])));
  for (const material of materials) {
    if (isStylable(material) && !material.pluginManager?.getPlugin(STYLE_PLUGIN)) new ShaderStylePlugin(material, roleOf(material));
  }
};

export const setShaderStyle = (scenes: Iterable<Scene>, style: ShaderStyle): void => {
  if (state.shaderStyle === style) return;
  state.shaderStyle = style;
  for (const scene of scenes) {
    for (const material of scene.materials) material.pluginManager?.getPlugin<ShaderStylePlugin>(STYLE_PLUGIN)?.markAllDefinesAsDirty();
  }
};

export const setKeyLight = (scene: Scene, light: KeyLight | null): void => {
  if (!placeKeyLight(light)) return;
  for (const material of scene.materials) material.pluginManager?.getPlugin<ShaderStylePlugin>(STYLE_PLUGIN)?.markAllDefinesAsDirty();
};
