import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import type { Material } from "@babylonjs/core/Materials/material";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { Scene } from "@babylonjs/core/scene";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import { bindKeyLight, keyLightGlsl } from "./key_light";
import type { TextureMeta } from "./types";
import {
  SHADOW_MAP_SAMPLER,
  SHADOW_MAP_UBO,
  SHADOW_MAP_UNIFORMS,
  bindShadowMap,
  getShadowMap,
  shadowMapGlsl,
  type UnityMaterialInfo,
} from "./unity_toon";

export const UNITY_COLOR_KIND = "unityColor";
export const UNITY_TANGENT_KIND = "unityTangent";
export const VERTEX_OUTLINE = { near: 0.1, far: 0.4, distanceScale: 0.1 };

type Rgba = { r: number; g: number; b: number; a: number };

export interface LayeredTextures {
  def: TextureMeta | null;
  shade: TextureMeta | null;
  ramp: TextureMeta | null;
  rampAdd: TextureMeta | null;
  highlight: TextureMeta | null;
}

export const VOLUME = {
  lightColor: { r: 1, g: 1, b: 1 },
  mainLightAngle: { x: -5, y: 10 },
  matCapOffset: 0.3,
  shadeColorMultiply: { r: 1, g: 1, b: 1 },
  shadeColorAdditive: { r: 0, g: 0, b: 0 },
  shadeApplyRatio: 1,
  rimAngle: { x: 10, y: 5 },
  rimBaseColorRatio: 1,
  rimPower: 32,
  rimColor: { r: 0.5, g: 0.5, b: 0.5 },
  skinSaturation: 1,
  eyeHighlightColor: { r: 1, g: 1, b: 1 },
};

const toLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

export const linearRgb = (c: { r: number; g: number; b: number }): Vector3 =>
  new Vector3(toLinear(c.r), toLinear(c.g), toLinear(c.b));

export const angleDirection = (x: number, y: number): Vector3 => {
  const ax = (x * Math.PI) / 180;
  const ay = (y * Math.PI) / 180;
  return new Vector3(
    Math.sin(ax) * Math.cos(ay),
    Math.sin(ay),
    Math.cos(ax) * Math.cos(ay),
  );
};

const FACE_SHADER_TYPE = 9;
const HAIR_SHADER_TYPE = 8;
const EYE_SHADER_TYPES = [3, 4, 5, 6];
const faceNormals = new WeakMap<AbstractMesh, Map<Material, Vector3>>();

const averageNormal = (mesh: AbstractMesh, material: Material): Vector3 => {
  let cache = faceNormals.get(mesh);
  if (!cache) faceNormals.set(mesh, (cache = new Map()));
  const cached = cache.get(material);
  if (cached) return cached;
  const sum = new Vector3();
  const normals = mesh.getVerticesData(VertexBuffer.NormalKind);
  const indices = mesh.getIndices();
  if (normals && indices) {
    const subMeshes: SubMesh[] = mesh.metadata?.originalSubMeshes || mesh.subMeshes || [];
    const owner = (sub: SubMesh) => {
      const m = mesh.material;
      return m instanceof MultiMaterial ? m.subMaterials[sub.materialIndex] : m;
    };
    const used = new Set<number>();
    subMeshes.forEach((sub) => {
      if (owner(sub) !== material) return;
      for (let i = sub.indexStart; i < sub.indexStart + sub.indexCount; i++) used.add(indices[i]);
    });
    used.forEach((v) => sum.addInPlaceFromFloats(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]));
  }
  const result = sum.lengthSquared() > 1e-12 ? sum.normalize() : new Vector3(0, 0, -1);
  cache.set(material, result);
  return result;
};

export const layeredPart = ({ layered, floats }: UnityMaterialInfo): "face" | "hair" | "eye" | null => {
  if (!layered) return null;
  const type = floats._ShaderType;
  if (type === FACE_SHADER_TYPE) return "face";
  if (type === HAIR_SHADER_TYPE) return "hair";
  return EYE_SHADER_TYPES.includes(type) ? "eye" : null;
};

const HARD_RAMP = "vec4 ltRamp = vec4(1.0, 1.0, 1.0, ltS < 0.5 ? 1.0 : 0.0);";

export const viewKeyLight = (light: string): string => `ltLight = vec3(dot(${light}, ltRight), dot(${light}, ltUp), max(dot(${light}, ltV), -0.99));`;

export const layeredLighting = (shadow: string, lit: string, ramp: string): string => `float ltOffset = ltDef.r * 2.0 - 1.0;
float ltBias = ltMatCapParam.x - ltOffset;
float ltNdl = dot(ltNv, ltLight);
float ltS = clamp((ltNdl * 0.5 + 0.5) - ltBias * 0.5, 0.0, 1.0);
#ifdef LAYERED_FACE
vec3 ltFn = normalize(vLtFaceNormal);
vec3 ltFnv = vec3(dot(ltFn, ltRight), dot(ltFn, ltUp), dot(ltFn, ltV));
float ltSf = clamp(dot(ltFnv, ltLight) * 0.5 - ltBias * 0.5 + 0.5, 0.0, 1.0);
ltS = ltS + ltDef.b * (max(ltSf, ltS) - ltS);
#endif
${shadow}
ltS *= ${lit};
float ltRimMask = min(ltDef.r * 2.0, 1.0) * ltVc.y;
float ltMetal = ltShaderType == 9.0 ? 0.0 : ltDef.b;
float ltSpecMask = min(ltDef.a, 1.0);
float ltSmooth = min(ltDef.g, 1.0);
if (ltShaderType == 8.0) {
float ltCorner = clamp(ltUV.x - 0.75, 0.0, 1.0) * clamp(ltUV.y - 0.75, 0.0, 1.0);
vec3 ltH = normalize(ltLight + vec3(0.0, 0.0, 1.0));
float ltNh = clamp(dot(ltNv, ltH), 0.0, 1.0);
ltNh *= ltNh;
float ltLo0 = ltSpecularThreshold.x - ltSpecularThreshold.y;
float ltHl = clamp((ltNh * ltNh - ltLo0) / max(2.0 * ltSpecularThreshold.y, 1e-5), 0.0, 1.0);
ltHl = ltHl * ltHl * (3.0 - 2.0 * ltHl) * ltSpecMask;
if (ltCorner != 0.0) ltHl = 0.0;
#ifdef LAYERED_HIGHLIGHT
vec3 ltHlColor = ltLinear(texture2D(ltHighlightSampler, ltUV).rgb);
ltBase.rgb = mix(ltBase.rgb, ltHlColor, ltHl);
#endif
ltSpecMask = ltCorner != 0.0 ? ltSpecMask : 0.0;
}
vec3 ltRampAddRgb = vec3(0.0);
float ltRampAddA = 0.0;
vec3 ltRampAddTint = vec3(1.0);
#ifdef LAYERED_RAMPADD
vec4 ltRa = texture2D(ltRampAddSampler, vec2(clamp(ltOffset + ltNv.z, 0.0, 1.0), ltVc.x));
ltRampAddTint = ltLinear(ltRa.rgb) * ltRampAddColor;
ltRampAddA = ltRa.a;
ltRampAddRgb = ltRampAddTint * (1.0 - ltRa.a);
ltBase.rgb += ltRampAddRgb;
ltShade.rgb += ltRampAddRgb;
#endif
#ifdef LAYERED_RAMP
vec4 ltRamp = texture2D(ltRampSampler, vec2(min(ltS, 1.0), 0.0));
ltRamp.rgb = ltLinear(ltRamp.rgb);
#else
${ramp}
#endif
float ltShadeAmount = ltRamp.a * ltMatCapParam.z;
vec3 ltShaded = mix(ltBase.rgb, ltShade.rgb * ltShadeMultiply, ltShadeAmount);
vec3 ltTint = mix(ltRamp.rgb, ltRamp.rgb * ltShadeMultiply, ltRamp.a);
ltTint = 1.0 + ltMatCapParam.z * (ltTint - 1.0);
vec3 ltAlbedo = mix(ltShaded, ltTint * ltBase.rgb, ltShade.a);
float ltLum = dot(ltAlbedo, vec3(0.212673, 0.715152, 0.072175));
ltAlbedo = ltLum + (1.0 + ltShade.a * (ltSkinSaturation - 1.0)) * (ltAlbedo - ltLum);
ltAlbedo *= ltBaseColor.rgb;
if (ltShaderType == 5.0) ltAlbedo *= ltEyeHighlight;
float ltPerceptual = 1.0 - ltSmooth;
float ltRough = max(ltPerceptual * ltPerceptual, 0.0078125);
float ltRough2 = ltRough * ltRough;
vec3 ltDiffuse;
vec3 ltSpecColor;
float ltGrazing;
if (ltShaderType == 4.0) {
ltDiffuse = ltAlbedo * 0.96;
ltSpecColor = ltAlbedo;
ltGrazing = clamp(ltSmooth + 0.04, 0.0, 1.0);
} else {
float ltOneMinusRefl = 0.96 - ltMetal * 0.96;
ltDiffuse = ltAlbedo * ltOneMinusRefl;
ltSpecColor = mix(vec3(0.04), ltAlbedo, ltMetal);
ltGrazing = clamp(ltSmooth + 1.0 - ltOneMinusRefl, 0.0, 1.0);
}
float ltNv1 = 1.0 - clamp(ltNv.z, 0.0, 1.0);
float ltFresnel = ltNv1 * ltNv1 * ltNv1 * ltNv1;
vec3 ltEnvBrdf = mix(ltSpecColor, vec3(ltGrazing), ltFresnel) / (ltRough2 + 1.0);
vec3 ltHv = normalize(ltLight + vec3(0.0, 0.0, 1.0));
float ltNoH = clamp(dot(ltNv, ltHv), 0.0, 1.0);
float ltLoH = clamp(dot(ltLight, ltHv), 0.0, 1.0);
float ltD = ltNoH * ltNoH * (ltRough2 - 1.0) + 1.00001;
float ltSpecTerm = ltRough2 / (ltD * ltD * max(ltLoH * ltLoH, 0.1) * (ltRough * 4.0 + 2.0));
vec3 ltSpec = ltEnvBrdf * ltSpecTerm * clamp(ltNdl, 0.0, 1.0) * ltSpecMask;
if (ltShaderType == 6.0) {
float ltEmit = clamp(ltUV.x - 0.96875, 0.0, 1.0) * clamp(ltUV.y - 0.96875, 0.0, 1.0) != 0.0 ? 2.0 : 0.0;
ltSpec += ltAlbedo * ltEmit;
}
ltSpec = mix(ltSpec, ltSpec * ltRampAddTint, ltRampAddA);
vec3 ltColor = (ltSpec + ltDiffuse) * ltLightColor;
float ltRim = min(pow(clamp(1.0 - dot(ltNv, normalize(ltRimLight.xyz)), 0.0, 1.0), ltRimLight.w), 1.0) * ltRimMask;
ltColor += (1.0 + ltRimColor.w * (ltAlbedo - 1.0)) * ltRimColor.rgb * ltRim;
ltColor += ltShadeAdditive * ltRamp.a;
ltColor *= ltMultiplyColor.rgb;`;

export class LayeredToonPlugin extends MaterialPluginBase {
  public defTexture: Texture | null = null;
  public shadeTexture: Texture | null = null;
  public rampTexture: Texture | null = null;
  public rampAddTexture: Texture | null = null;
  public highlightTexture: Texture | null = null;
  public shaderType = 0;
  public defValue: Rgba = { r: 0.5, g: 0, b: 1, a: 0 };
  public baseColor: Rgba = { r: 1, g: 1, b: 1, a: 1 };
  public multiplyColor: Rgba = { r: 1, g: 1, b: 1, a: 1 };
  public rampAddColor = { r: 1, g: 1, b: 1 };
  public specularThreshold = { x: 0.6, y: 0.05 };
  public rampAdd = false;
  private readonly right = new Vector3();
  private readonly up = new Vector3();

  constructor(material: Material) {
    super(material, "LayeredToon", 210, {
      LAYERED_TOON: false,
      LAYERED_DEF: false,
      LAYERED_SHADE: false,
      LAYERED_RAMP: false,
      LAYERED_RAMPADD: false,
      LAYERED_HIGHLIGHT: false,
      LAYERED_VCOLOR: false,
      LAYERED_FACE: false,
    });
    this._enable(true);
  }

  public override getClassName(): string {
    return "LayeredToonPlugin";
  }

  public override prepareDefines(
    defines: MaterialDefines,
    scene: Scene,
    mesh: AbstractMesh,
  ): void {
    const diffuse = !!defines["DIFFUSE"];
    defines["LAYERED_TOON"] = diffuse;
    defines["LAYERED_DEF"] = diffuse && !!this.defTexture;
    defines["LAYERED_SHADE"] = diffuse && !!this.shadeTexture;
    defines["LAYERED_RAMP"] = !!this.rampTexture;
    defines["LAYERED_RAMPADD"] = diffuse && this.rampAdd && !!this.rampAddTexture;
    defines["LAYERED_HIGHLIGHT"] = diffuse && !!this.highlightTexture;
    defines["LAYERED_VCOLOR"] = !!mesh?.isVerticesDataPresent(UNITY_COLOR_KIND);
    defines["LAYERED_FACE"] = this.shaderType === FACE_SHADER_TYPE;
    getShadowMap(scene);
  }

  public override getAttributes(
    attributes: string[],
    _scene: Scene,
    mesh: AbstractMesh,
  ): void {
    if (mesh?.isVerticesDataPresent(UNITY_COLOR_KIND))
      attributes.push(UNITY_COLOR_KIND);
  }

  public override isReadyForSubMesh(
    _defines: MaterialDefines,
    scene: Scene,
  ): boolean {
    return (
      getShadowMap(scene).depthMap.isReady() &&
      this.textures().every((t) => t.isReady())
    );
  }

  private textures(): Texture[] {
    return [
      this.defTexture,
      this.shadeTexture,
      this.rampTexture,
      this.rampAddTexture,
      this.highlightTexture,
    ].filter((t): t is Texture => !!t);
  }

  public override getSamplers(samplers: string[]): void {
    samplers.push(
      "ltDefSampler",
      "ltShadeSampler",
      "ltRampSampler",
      "ltRampAddSampler",
      "ltHighlightSampler",
      SHADOW_MAP_SAMPLER,
    );
  }

  public override getUniforms() {
    return {
      ubo: [
        { name: "ltCamRight", size: 3, type: "vec3" },
        { name: "ltCamUp", size: 3, type: "vec3" },
        { name: "ltMainLight", size: 3, type: "vec3" },
        { name: "ltKeyAt", size: 4, type: "vec4" },
        { name: "ltKeyAxis", size: 4, type: "vec4" },
        { name: "ltLightColor", size: 3, type: "vec3" },
        { name: "ltMatCapParam", size: 4, type: "vec4" },
        { name: "ltShadeMultiply", size: 3, type: "vec3" },
        { name: "ltShadeAdditive", size: 3, type: "vec3" },
        { name: "ltRimLight", size: 4, type: "vec4" },
        { name: "ltRimColor", size: 4, type: "vec4" },
        { name: "ltSkinSaturation", size: 1, type: "float" },
        { name: "ltEyeHighlight", size: 3, type: "vec3" },
        { name: "ltShaderType", size: 1, type: "float" },
        { name: "ltDefValue", size: 4, type: "vec4" },
        { name: "ltBaseColor", size: 4, type: "vec4" },
        { name: "ltMultiplyColor", size: 4, type: "vec4" },
        { name: "ltRampAddColor", size: 3, type: "vec3" },
        { name: "ltSpecularThreshold", size: 2, type: "vec2" },
        { name: "ltFaceNormal", size: 3, type: "vec3" },
        ...SHADOW_MAP_UBO,
      ],
      vertex: `#ifdef LAYERED_FACE
uniform vec3 ltFaceNormal;
#endif`,
      fragment: `#ifdef LAYERED_TOON
uniform vec3 ltCamRight;
uniform vec3 ltCamUp;
uniform vec3 ltMainLight;
uniform vec4 ltKeyAt;
uniform vec4 ltKeyAxis;
uniform vec3 ltLightColor;
uniform vec4 ltMatCapParam;
uniform vec3 ltShadeMultiply;
uniform vec3 ltShadeAdditive;
uniform vec4 ltRimLight;
uniform vec4 ltRimColor;
uniform float ltSkinSaturation;
uniform vec3 ltEyeHighlight;
uniform float ltShaderType;
uniform vec4 ltDefValue;
uniform vec4 ltBaseColor;
uniform vec4 ltMultiplyColor;
uniform vec3 ltRampAddColor;
uniform vec2 ltSpecularThreshold;
uniform vec3 ltFaceNormal;
${SHADOW_MAP_UNIFORMS}
#endif`,
    };
  }

  public override bindForSubMesh(
    uniformBuffer: UniformBuffer,
    scene: Scene,
    _engine: unknown,
    subMesh: SubMesh,
  ): void {
    if (this.shaderType === FACE_SHADER_TYPE)
      uniformBuffer.updateVector3("ltFaceNormal", averageNormal(subMesh.getMesh(), this._material));
    const camera = scene.activeCamera;
    if (camera) {
      this.right.copyFrom(camera.getDirection(Vector3.Right()));
      this.up.copyFrom(camera.getDirection(Vector3.Up()));
    } else {
      this.right.set(1, 0, 0);
      this.up.set(0, 1, 0);
    }
    uniformBuffer.updateVector3("ltCamRight", this.right);
    uniformBuffer.updateVector3("ltCamUp", this.up);
    uniformBuffer.updateVector3(
      "ltMainLight",
      angleDirection(VOLUME.mainLightAngle.x, VOLUME.mainLightAngle.y),
    );
    bindKeyLight(uniformBuffer, camera, "ltKeyAt", "ltKeyAxis");
    uniformBuffer.updateVector3("ltLightColor", linearRgb(VOLUME.lightColor));
    uniformBuffer.updateFloat4(
      "ltMatCapParam",
      VOLUME.matCapOffset,
      1,
      VOLUME.shadeApplyRatio,
      0,
    );
    uniformBuffer.updateVector3(
      "ltShadeMultiply",
      linearRgb(VOLUME.shadeColorMultiply),
    );
    uniformBuffer.updateVector3(
      "ltShadeAdditive",
      linearRgb(VOLUME.shadeColorAdditive),
    );
    const rim = angleDirection(VOLUME.rimAngle.x, VOLUME.rimAngle.y);
    uniformBuffer.updateFloat4("ltRimLight", rim.x, rim.y, rim.z, VOLUME.rimPower);
    const rimColor = linearRgb(VOLUME.rimColor);
    uniformBuffer.updateFloat4(
      "ltRimColor",
      rimColor.x,
      rimColor.y,
      rimColor.z,
      VOLUME.rimBaseColorRatio,
    );
    uniformBuffer.updateFloat("ltSkinSaturation", VOLUME.skinSaturation);
    uniformBuffer.updateVector3(
      "ltEyeHighlight",
      linearRgb(VOLUME.eyeHighlightColor),
    );
    uniformBuffer.updateFloat("ltShaderType", this.shaderType);
    const d = this.defValue;
    uniformBuffer.updateFloat4("ltDefValue", d.r, d.g, d.b, d.a);
    const b = this.baseColor;
    uniformBuffer.updateFloat4("ltBaseColor", toLinear(b.r), toLinear(b.g), toLinear(b.b), b.a);
    const m = this.multiplyColor;
    uniformBuffer.updateFloat4("ltMultiplyColor", toLinear(m.r), toLinear(m.g), toLinear(m.b), m.a);
    uniformBuffer.updateVector3("ltRampAddColor", linearRgb(this.rampAddColor));
    uniformBuffer.updateFloat2(
      "ltSpecularThreshold",
      this.specularThreshold.x,
      this.specularThreshold.y,
    );
    if (this.defTexture) uniformBuffer.setTexture("ltDefSampler", this.defTexture);
    if (this.shadeTexture) uniformBuffer.setTexture("ltShadeSampler", this.shadeTexture);
    if (this.rampTexture) uniformBuffer.setTexture("ltRampSampler", this.rampTexture);
    if (this.rampAddTexture) uniformBuffer.setTexture("ltRampAddSampler", this.rampAddTexture);
    if (this.highlightTexture) uniformBuffer.setTexture("ltHighlightSampler", this.highlightTexture);
    bindShadowMap(uniformBuffer, scene);
  }

  public override dispose(forceDisposeTextures?: boolean): void {
    if (forceDisposeTextures) this.textures().forEach((t) => t.dispose());
  }

  public override getActiveTextures(activeTextures: Texture[]): void {
    activeTextures.push(...this.textures());
  }

  public override hasTexture(texture: Texture): boolean {
    return this.textures().includes(texture);
  }

  public override getCustomCode(
    shaderType: string,
  ): { [pointName: string]: string } | null {
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `
#ifdef LAYERED_VCOLOR
attribute vec4 ${UNITY_COLOR_KIND};
varying vec4 vLtColor;
#endif
#ifdef LAYERED_FACE
varying vec3 vLtFaceNormal;
#endif`,
        CUSTOM_VERTEX_MAIN_END: `
#ifdef LAYERED_VCOLOR
vLtColor = ${UNITY_COLOR_KIND};
#endif
#ifdef LAYERED_FACE
vLtFaceNormal = normalize(mat3(finalWorld) * ltFaceNormal);
#endif`,
      };
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef LAYERED_TOON
uniform sampler2D ${SHADOW_MAP_SAMPLER};
#ifdef LAYERED_DEF
uniform sampler2D ltDefSampler;
#endif
#ifdef LAYERED_SHADE
uniform sampler2D ltShadeSampler;
#endif
#ifdef LAYERED_RAMP
uniform sampler2D ltRampSampler;
#endif
#ifdef LAYERED_RAMPADD
uniform sampler2D ltRampAddSampler;
#endif
#ifdef LAYERED_HIGHLIGHT
uniform sampler2D ltHighlightSampler;
#endif
#ifdef LAYERED_VCOLOR
varying vec4 vLtColor;
#endif
#ifdef LAYERED_FACE
varying vec3 vLtFaceNormal;
#endif
vec3 ltLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
vec3 ltGamma(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)); }
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#ifdef LAYERED_TOON
vec2 ltUV = vDiffuseUV;
vec3 ltV = normalize(vEyePosition.xyz - vPositionW);
vec3 ltN = dot(normalW, ltV) < -0.2 ? -normalW : normalW;
vec3 ltRight = normalize(ltCamRight - ltV * dot(ltCamRight, ltV));
vec3 ltUp = normalize(cross(ltV, ltRight));
if (dot(ltUp, ltCamUp) < 0.0) ltUp = -ltUp;
vec3 ltNv = vec3(dot(ltN, ltRight), dot(ltN, ltUp), dot(ltN, ltV));
vec4 ltBase = texture2D(diffuseSampler, ltUV);
ltBase.rgb = ltLinear(ltBase.rgb);
#ifdef LAYERED_SHADE
vec4 ltShade = texture2D(ltShadeSampler, ltUV);
ltShade.rgb = ltLinear(ltShade.rgb);
#else
vec4 ltShade = vec4(ltBase.rgb, 0.0);
#endif
#ifdef LAYERED_DEF
vec4 ltDef = texture2D(ltDefSampler, ltUV);
#else
vec4 ltDef = ltDefValue;
#endif
vec4 ltVc = vec4(0.0);
#ifdef LAYERED_VCOLOR
vec4 ltHi = floor(vLtColor * 15.9375 + 0.03125);
vec4 ltLo = floor(vLtColor * 255.0 + 0.5) - ltHi * 16.0;
ltVc = vec4(ltLo.g, ltHi.a, ltHi.r, ltLo.r) / 15.0;
#endif
vec3 ltLight = ltMainLight;
if (ltKeyAxis.w > 0.0) {
${keyLightGlsl("ltKey", "ltKeyAt", "ltKeyAxis", "ltN")}
${viewKeyLight("ltKey")}
}
${layeredLighting(shadowMapGlsl("ltN"), "toonShadowLit", HARD_RAMP)}
color.rgb = ltGamma(clamp(ltColor, vec3(0.00001), vec3(100.0)));
#endif`,
    };
  }
}

export const configureLayeredPlugin = (
  plugin: LayeredToonPlugin,
  info: UnityMaterialInfo,
): void => {
  const white = { r: 1, g: 1, b: 1, a: 1 };
  plugin.shaderType = info.floats._ShaderType ?? 0;
  plugin.defValue = info.colors._DefValue ?? plugin.defValue;
  plugin.baseColor = info.colors._BaseColor ?? white;
  plugin.multiplyColor = info.colors._MultiplyColor ?? white;
  const rampAdd = info.colors._RampAddColor ?? white;
  plugin.rampAddColor = { r: rampAdd.r, g: rampAdd.g, b: rampAdd.b };
  const threshold = info.colors._SpecularThreshold;
  if (threshold) plugin.specularThreshold = { x: threshold.r, y: threshold.g };
  plugin.rampAdd = info.keywords.includes("_RAMPADD_ON");
};
