import { Constants } from "@babylonjs/core/Engines/constants";
import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import { unityWorker } from "./engines/unity/worker_api";
import { getPointerFileId, getPointerPathId, type ExternalRefIndex } from "./external_refs";
import { getRawPathId } from "./id_space";
import { child, isOn, num, type Json } from "./json_values";
import { gateOf } from "./property_tracks";
import { resolveTexture } from "./renderer_utils";
import { findSourceFile, state } from "./state";
import type { JSONValue, TextureMeta, UnityObject } from "./types";

export const LIGHTMAP_UV_KIND = "unityLightmapUv";
const NO_LIGHTMAP = 65534;
const MAX_LIGHTS = 4;
const SPOT = 0;
const DIRECTIONAL = 1;
const POINT = 2;
const MIXED = 1;
const SUBTRACTIVE = 1;
const LIGHT_FIELDS = ["lmPosition", "lmDirection", "lmColor", "lmFalloff"] as const;
const DEGREES = Math.PI / 180;

type Vec4 = [number, number, number, number];
export type MixedLight = { position: Vec4; direction: Vec4; color: Vec4; falloff: Vec4; range: number };
type LightmapEntry = { light: TextureMeta; mask: TextureMeta | null };
type LightmapScene = { key: string; owner: string; entries: Array<LightmapEntry | null> };
export type LightmapLookup = {
  transformsByGo: Map<string, Record<string, JSONValue>>;
  textures: Map<string, TextureMeta>;
  texturesByFile?: Map<string, Map<string, TextureMeta>>;
  externalRefs?: ExternalRefIndex;
};

export const placementKey = (renderer: object): string => {
  const { m_LightmapIndex, path_id } = renderer as Json;
  return num(m_LightmapIndex, NO_LIGHTMAP) < NO_LIGHTMAP ? `_${String(path_id)}` : "";
};

const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);

export const readMixedLight = (data: Json, node: TransformNode): MixedLight | null => {
  const baking = child(data, "m_BakingOutput");
  const mode = child(baking, "lightmapBakeMode");
  const type = num(data.m_Type);
  const intensity = num(data.m_Intensity);
  if (!isOn(data.m_Enabled ?? true) || intensity <= 0 || ![SPOT, DIRECTIONAL, POINT].includes(type) || gateOf(node)) return null;
  if (!isOn(baking.isBaked) || num(mode.lightmapBakeType) !== MIXED || num(mode.mixedLightingMode) === SUBTRACTIVE) return null;
  const world = node.computeWorldMatrix(true);
  const at = world.getTranslation();
  const forward = Vector3.TransformNormal(new Vector3(0, 0, 1), world).normalize();
  const { r, g, b } = child(data, "m_Color");
  const range = type === DIRECTIONAL ? Infinity : Math.max(num(data.m_Range, 10), 1e-3);
  const outer = Math.cos((num(data.m_SpotAngle, 30) / 2) * DEGREES);
  const inner = Math.cos((num(data.m_InnerSpotAngle, num(data.m_SpotAngle, 30) * 0.8) / 2) * DEGREES);
  const scale = type === SPOT ? 1 / Math.max(inner - outer, 0.001) : 0;
  return {
    position: [at.x, at.y, at.z, type === DIRECTIONAL ? 0 : 1],
    direction: [forward.x, forward.y, forward.z, 0],
    color: [toLinear(num(r, 1)) * intensity, toLinear(num(g, 1)) * intensity, toLinear(num(b, 1)) * intensity, num(baking.occlusionMaskChannel, -1)],
    falloff: [type === DIRECTIONAL ? 0 : 1 / (range * range), scale, type === SPOT ? -outer * scale : 1, 0],
    range,
  };
};

export const pickLights = (lights: MixedLight[], center: Vector3, radius: number): MixedLight[] => {
  const reaches = ({ position: [x, y, z], range }: MixedLight) => Vector3.Distance(center, new Vector3(x, y, z)) - radius < range;
  const strength = ({ color, range }: MixedLight) => (range === Infinity ? 1e6 : 0) + color[0] + color[1] + color[2];
  return lights.filter(reaches).sort((a, b) => strength(b) - strength(a)).slice(0, MAX_LIGHTS);
};

export const lightmapUvs = (uvs: ArrayLike<number>, tiling: Json): Float32Array => {
  const [sx, sy, ox, oy] = [num(tiling.x, 1), num(tiling.y, 1), num(tiling.z), num(tiling.w)];
  return Float32Array.from({ length: uvs.length }, (_, i) => (i % 2 === 0 ? uvs[i] * sx + ox : uvs[i] * sy + oy));
};

const eachLight = (write: (index: number) => string): string => Array.from({ length: MAX_LIGHTS }, (_, i) => write(i)).join("\n");

export class LightmapPlugin extends MaterialPluginBase {
  private readonly chosen = new WeakMap<AbstractMesh, MixedLight[]>();

  constructor(material: Material, private readonly light: BaseTexture, private readonly mask: BaseTexture | null, private readonly lights: MixedLight[]) {
    super(material, "UnityLightmap", 240, { UNITY_LIGHTMAP: false, UNITY_LIGHTMAP_DIRECT: false, UNITY_LIGHTMAP_MASK: false });
    this.registerForExtraEvents = lights.length > 0;
    this._enable(true);
  }

  public override getClassName(): string {
    return "UnityLightmapPlugin";
  }

  public override prepareDefines(defines: MaterialDefines, _scene: Scene, mesh: AbstractMesh): void {
    defines["UNITY_LIGHTMAP"] = mesh.isVerticesDataPresent(LIGHTMAP_UV_KIND);
    defines["UNITY_LIGHTMAP_DIRECT"] = this.lights.length > 0;
    defines["UNITY_LIGHTMAP_MASK"] = !!this.mask;
  }

  public override isReadyForSubMesh(): boolean {
    return this.light.isReadyOrNotBlocking() && (!this.mask || this.mask.isReadyOrNotBlocking());
  }

  public override getAttributes(attributes: string[], _scene: Scene, mesh: AbstractMesh): void {
    if (mesh.isVerticesDataPresent(LIGHTMAP_UV_KIND)) attributes.push(LIGHTMAP_UV_KIND);
  }

  public override getSamplers(samplers: string[]): void {
    samplers.push("lmLightSampler", "lmMaskSampler");
  }

  public override getUniforms(): { ubo: Array<{ name: string; size: number; type: string }>; fragment: string } {
    const names = LIGHT_FIELDS.flatMap((field) => Array.from({ length: MAX_LIGHTS }, (_, i) => `${field}${i}`));
    return { ubo: names.map((name) => ({ name, size: 4, type: "vec4" })), fragment: names.map((name) => `uniform vec4 ${name};`).join("\n") };
  }

  public override bindForSubMesh(uniformBuffer: UniformBuffer, _scene: Scene, _engine: unknown, _subMesh: SubMesh): void {
    uniformBuffer.setTexture("lmLightSampler", this.light);
    if (this.mask) uniformBuffer.setTexture("lmMaskSampler", this.mask);
  }

  public override hardBindForSubMesh(uniformBuffer: UniformBuffer, _scene: Scene, _engine: unknown, subMesh: SubMesh): void {
    const lights = this.lightsOf(subMesh.getMesh());
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const light = lights[i];
      uniformBuffer.updateFloat4(`lmPosition${i}`, ...(light?.position ?? [0, 0, 0, 0]), "");
      uniformBuffer.updateFloat4(`lmDirection${i}`, ...(light?.direction ?? [0, 0, 1, 0]), "");
      uniformBuffer.updateFloat4(`lmColor${i}`, ...(light?.color ?? [0, 0, 0, -1]), "");
      uniformBuffer.updateFloat4(`lmFalloff${i}`, ...(light?.falloff ?? [0, 0, 1, 0]), "");
    }
  }

  public override getActiveTextures(textures: BaseTexture[]): void {
    textures.push(this.light);
    if (this.mask) textures.push(this.mask);
  }

  public override hasTexture(texture: BaseTexture): boolean {
    return texture === this.light || texture === this.mask;
  }

  public override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `
#ifdef UNITY_LIGHTMAP
attribute vec2 ${LIGHTMAP_UV_KIND};
varying vec2 vLightmapUv;
#endif`,
        CUSTOM_VERTEX_MAIN_END: `
#ifdef UNITY_LIGHTMAP
vLightmapUv = ${LIGHTMAP_UV_KIND};
#endif`,
      };
    }
    if (shaderType !== "fragment") return null;
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef UNITY_LIGHTMAP
varying vec2 vLightmapUv;
uniform sampler2D lmLightSampler;
#ifdef UNITY_LIGHTMAP_MASK
uniform sampler2D lmMaskSampler;
#endif
vec3 lmDirect(vec4 position, vec4 direction, vec4 tone, vec4 falloff, vec3 at, vec3 normal, vec4 mask) {
vec3 offset = position.w > 0.5 ? position.xyz - at : -direction.xyz;
float square = max(dot(offset, offset), 0.0001);
vec3 toLight = offset * inversesqrt(square);
float edge = square * falloff.x;
float window = clamp(1.0 - edge * edge, 0.0, 1.0);
float cone = clamp(dot(direction.xyz, -toLight) * falloff.y + falloff.z, 0.0, 1.0);
float fade = position.w > 0.5 ? window * window * cone * cone / square : 1.0;
float seen = tone.w < -0.5 ? 1.0 : mask[int(tone.w + 0.5)];
return tone.rgb * max(dot(normal, toLight), 0.0) * fade * seen;
}
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#ifdef UNITY_LIGHTMAP
vec3 lmTotal = texture2D(lmLightSampler, vLightmapUv).rgb;
#ifdef UNITY_LIGHTMAP_DIRECT
#ifdef UNITY_LIGHTMAP_MASK
vec4 lmMask = texture2D(lmMaskSampler, vLightmapUv);
#else
vec4 lmMask = vec4(1.0);
#endif
${eachLight((i) => `lmTotal += lmDirect(lmPosition${i}, lmDirection${i}, lmColor${i}, lmFalloff${i}, vPositionW, normalW, lmMask);`)}
#endif
color.rgb = pow(pow(max(baseColor.rgb * diffuseColor, vec3(0.0)), vec3(2.2)) * max(lmTotal, vec3(0.0)), vec3(1.0 / 2.2));
#endif`,
    };
  }

  private lightsOf(mesh: AbstractMesh): MixedLight[] {
    const known = this.chosen.get(mesh);
    if (known) return known;
    const { centerWorld, radiusWorld } = mesh.getBoundingInfo().boundingSphere;
    const lights = pickLights(this.lights, centerWorld, radiusWorld);
    this.chosen.set(mesh, lights);
    return lights;
  }
}

const loadLightmap = async (meta: TextureMeta, scene: Scene): Promise<Texture | null> => {
  const file = findSourceFile(meta);
  const [width, height] = [meta.m_Width ?? 0, meta.m_Height ?? 0];
  if (file?.fileIndex === undefined || width === 0 || height === 0) return null;
  const key = `lightmap|${file.fileIndex}|${meta.path_id}`;
  const known = state.textureCache.get(key);
  if (known) return known;
  const pixels = await unityWorker.getLightmap(file.fileIndex, meta.raw_path_id || meta.path_id || "", meta.sourceFileName ?? "").catch(() => null);
  if (pixels?.length !== width * height * 4) return null;
  const texture = new RawTexture(pixels, width, height, Constants.TEXTUREFORMAT_RGBA, scene, false, false, Texture.BILINEAR_SAMPLINGMODE, Constants.TEXTURETYPE_HALF_FLOAT);
  texture.name = key;
  texture.wrapU = Texture.CLAMP_ADDRESSMODE;
  texture.wrapV = Texture.CLAMP_ADDRESSMODE;
  state.textureCache.set(key, texture);
  return texture;
};

export class Lightmaps {
  private readonly scenes = new Map<string, LightmapScene[]>();
  private readonly lights = new Map<string, MixedLight[]>();
  private readonly plugged = new WeakSet<Material>();

  constructor(objects: UnityObject[], private readonly lookup: LightmapLookup, transformNodes: Map<string, TransformNode>, private readonly scene: Scene) {
    objects.forEach((obj) => {
      const settings = obj?.LightmapSettings as Json | undefined;
      if (settings) this.addScene(settings);
    });
    if (this.scenes.size === 0) return;
    objects.forEach((obj) => {
      const data = obj?.Light as Json | undefined;
      const transform = data && lookup.transformsByGo.get(String(child(data, "m_GameObject").path_id ?? ""));
      const node = transform && transformNodes.get(String(transform.path_id ?? ""));
      const light = node ? readMixedLight(data, node) : null;
      if (!light) return;
      const file = String(data!.sourceFileName ?? "");
      this.lights.set(file, [...(this.lights.get(file) ?? []), light]);
    });
  }

  mark(renderer: UnityObject): void {
    const found = this.entryOf(renderer);
    if (found) renderer.lightmapKey = found.key as never;
  }

  async apply(renderer: UnityObject, mesh: Mesh, uvs: ArrayLike<number> | null | undefined): Promise<boolean> {
    const found = this.entryOf(renderer);
    if (!found || !uvs?.length) return false;
    const light = await loadLightmap(found.entry.light, this.scene);
    if (!light) return false;
    const mask = found.entry.mask ? await resolveTexture(found.entry.mask, this.scene, state.textureCache, true) : null;
    if (mask) {
      mask.wrapU = Texture.CLAMP_ADDRESSMODE;
      mask.wrapV = Texture.CLAMP_ADDRESSMODE;
    }
    mesh.setVerticesData(LIGHTMAP_UV_KIND, lightmapUvs(uvs, child(renderer as never as Json, "m_LightmapTilingOffset")), false, 2);
    const material = mesh.material as (Material & { subMaterials?: Array<Material | null> }) | null;
    for (const part of material?.subMaterials ?? [material]) {
      if (!(part instanceof StandardMaterial) || this.plugged.has(part)) continue;
      if (part.alphaMode === Constants.ALPHA_ADD || part.alphaMode === Constants.ALPHA_MULTIPLY) continue;
      this.plugged.add(part);
      new LightmapPlugin(part, light, mask, this.lights.get(found.file) ?? []);
    }
    return true;
  }

  private addScene(settings: Json): void {
    const file = String(settings.sourceFileName ?? "");
    const entries = ((Array.isArray(settings.m_Lightmaps) ? settings.m_Lightmaps : []) as Json[]).map((data) => {
      const light = this.textureOf(child(data, "m_Lightmap"), settings);
      return light ? { light, mask: this.textureOf(child(data, "m_ShadowMask"), settings) } : null;
    });
    if (!entries.some((entry) => entry)) return;
    const known = this.scenes.get(file) ?? [];
    known.push({ key: `${file}|${known.length}`, owner: this.assetOf(settings), entries });
    this.scenes.set(file, known);
  }

  private assetOf(data: Json): string {
    return this.lookup.externalRefs?.assetName(String(data.sourceFileName ?? ""), getRawPathId(data), 0) ?? "";
  }

  private textureOf(pointer: Json, owner: Json): TextureMeta | null {
    const pathId = getPointerPathId(pointer);
    if (!pathId || pathId === "0") return null;
    const target = this.lookup.externalRefs?.resolve(String(owner.sourceFileName ?? ""), getRawPathId(owner), getPointerFileId(pointer));
    if (!target?.known) return this.lookup.textures.get(pathId) ?? null;
    if (!target.fileName) return null;
    const textures = this.lookup.texturesByFile?.get(target.fileName);
    const suffix = state.loadedFiles.find((file) => file.name === target.fileName)?.idSuffix ?? "";
    return textures?.get(pathId) ?? textures?.get(pathId + suffix) ?? null;
  }

  private entryOf(renderer: UnityObject): { key: string; file: string; entry: LightmapEntry } | null {
    const data = renderer as never as Json;
    const index = num(data.m_LightmapIndex, NO_LIGHTMAP);
    if (index >= NO_LIGHTMAP) return null;
    const file = String(data.sourceFileName ?? "");
    const scenes = this.scenes.get(file) ?? [];
    const scene = scenes.length > 1 ? scenes.find(({ owner }) => owner === this.assetOf(data)) : scenes[0];
    const entry = scene?.entries[index];
    return scene && entry ? { key: `lm:${scene.key}:${index}`, file, entry } : null;
  }
}
