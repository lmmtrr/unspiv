import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import type { Material } from "@babylonjs/core/Materials/material";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { RenderTargetTexture } from "@babylonjs/core/Materials/Textures/renderTargetTexture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { Scene } from "@babylonjs/core/scene";
import { Matrix, Vector2, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { DepthRenderer } from "@babylonjs/core/Rendering/depthRenderer";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import { Constants } from "@babylonjs/core/Engines/constants";
import { Camera } from "@babylonjs/core/Cameras/camera";
import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { Observer } from "@babylonjs/core/Misc/observable";
import type { JSONValue, TextureMeta } from "./types";
import { bindKeyLight, computeToonLightDir, KEY_LIGHT_SPREAD, keyLightGlsl, keyLightOf } from "./key_light";
import type { LayeredTextures } from "./layered_toon";
import type { LilMaterial } from "./lil_material";
import { STOCKING_GLSL, STOCKING_SAMPLERS, STOCKING_UBO, STOCKING_UNIFORMS, bindStocking, readStocking, type StockingInfo, type StockingLayer } from "./stocking";
import { readMaterialFloats, readMaterialKeywords, readPairs } from "./utils";

type UnityColor = { r: number; g: number; b: number; a: number };
export interface UnityMaterialInfo {
  name: string;
  keywords: string[];
  floats: Record<string, number>;
  colors: Record<string, UnityColor>;
  normal: TextureMeta | null;
  emission: TextureMeta | null;
  rmo: TextureMeta | null;
  metallic?: TextureMeta | null;
  shade: TextureMeta | null;
  shadeTint: UnityColor | null;
  ramp: TextureMeta | null;
  blend: TextureMeta | null;
  shaderName: string;
  onlyGlows: boolean;
  layered: LayeredTextures | null;
  masksGlow: boolean;
  glowMask: TextureMeta | null;
  shadeOffset?: TextureMeta | null;
  bandHighlight?: boolean;
  overlay?: "additive" | "multiply" | null;
  lil?: LilMaterial | null;
  stocking?: StockingInfo | null;
}
export interface ShaderTraits {
  name?: string;
  onlyGlows?: boolean;
  layeredToon?: boolean;
  masksGlow?: boolean;
  shadeOffset?: boolean;
  bandHighlight?: boolean;
  passes?: Array<Record<string, JSONValue>>;
}
export type UnityToonMode = "toon" | "additive" | "multiply";

const SHADE_TEXTURES: Array<[texture: string, tint: string | null]> = [
  ["_ShadeTexture", "_ShadeColor"],
  ["_1st_ShadeMap", "_1st_ShadeColor"],
  ["_ShadeMap", null],
];

const overlayOf = (src: number, dst: number): "additive" | "multiply" | null => {
  if ((src === 1 || src === 5) && dst === 1) return "additive";
  if ((src === 2 && dst === 0) || (src === 0 && dst === 3)) return "multiply";
  return null;
};

const readShaderOverlay = (passes: Array<Record<string, JSONValue>>, floats: Record<string, number>): "additive" | "multiply" | null => {
  const read = (state: JSONValue | undefined): number => {
    const { name, val } = (state ?? {}) as Record<string, JSONValue>;
    return Number(floats[String(name ?? "")] ?? val);
  };
  const [first = null, ...rest] = passes.map(({ srcBlend, dstBlend }) => overlayOf(read(srcBlend), read(dstBlend)));
  return rest.every((overlay) => overlay === first) ? first : null;
};

const readShade = (
  tex: (name: string) => TextureMeta | null,
  colors: Record<string, UnityColor>,
): { shade: TextureMeta | null; shadeTint: UnityColor | null } => {
  for (const [name, tint] of SHADE_TEXTURES) {
    const shade = tex(name);
    if (shade) return { shade, shadeTint: (tint && colors[tint]) || null };
  }
  return { shade: null, shadeTint: null };
};

export const readUnityMaterialInfo = (
  material: Record<string, JSONValue>,
  texEnvs: Record<string, JSONValue>,
  resolveTex: (
    texEnv: Record<string, JSONValue> | undefined,
  ) => TextureMeta | null,
  { name: shaderName = "", onlyGlows = false, layeredToon = false, masksGlow = false, shadeOffset = false, bandHighlight = false, passes = [] }: ShaderTraits = {},
): UnityMaterialInfo => {
  const saved = material.m_SavedProperties as
    | Record<string, JSONValue>
    | undefined;
  const floats: Record<string, number> = {};
  Object.entries(readMaterialFloats(material)).forEach(([k, v]) => {
    floats[k] = Number(v);
  });
  const colors: Record<string, UnityColor> = {};
  Object.entries(readPairs(saved?.m_Colors)).forEach(([k, v]) => {
    const c = v as Record<string, JSONValue> | null;
    if (c)
      colors[k] = {
        r: Number(c.r),
        g: Number(c.g),
        b: Number(c.b),
        a: Number(c.a),
      };
  });
  const keywords = readMaterialKeywords(material);
  const isLayered = shaderName ? layeredToon : floats._ShaderType !== undefined && !!texEnvs._DefMap;
  const tex = (name: string) =>
    resolveTex(texEnvs[name] as Record<string, JSONValue> | undefined);
  return {
    name: String(material.name || material.m_Name || ""),
    keywords,
    floats,
    colors,
    normal: tex("_BumpMap"),
    emission: tex("_EmissionMap"),
    rmo: tex("_RMOTex"),
    metallic: METALLIC_KEYWORDS.some((k) => keywords.includes(k)) ? tex("_MetallicGlossMap") : null,
    ...readShade(tex, colors),
    shaderName,
    onlyGlows,
    masksGlow,
    glowMask: masksGlow ? tex("_DefMap") : null,
    shadeOffset: shadeOffset && !isLayered && !keywords.includes("_DEFMAP_OFF") ? tex("_DefMap") : null,
    bandHighlight,
    overlay: onlyGlows ? null : readShaderOverlay(passes, floats),
    layered: isLayered
      ? {
          def: keywords.includes("_DEFMAP_OFF") ? null : tex("_DefMap"),
          shade: keywords.includes("_SHADEMAP_OFF") ? null : tex("_ShadeMap"),
          ramp: tex("_RampMap"),
          rampAdd: tex("_RampAddMap"),
          highlight: tex("_HighlightMap"),
        }
      : null,
    ramp: tex("_RampMap"),
    blend: tex("_BlendTex"),
    stocking: readStocking(floats, colors, tex),
  };
};

const getUnityBlendOverlay = (
  info: UnityMaterialInfo,
): "additive" | "multiply" | null => {
  const src = info.floats._SrcBlend;
  const dst = info.floats._DstBlend;
  return src === undefined || dst === undefined ? null : overlayOf(src, dst);
};

export const getUnityToonMode = (
  info: UnityMaterialInfo | null | undefined,
): UnityToonMode | null => {
  if (!info) return null;
  const blend = info.overlay ?? getUnityBlendOverlay(info);
  if (blend) return blend;
  if (info.ramp || info.shade) return "toon";
  if (/eye/i.test(info.name)) {
    if (/add$/i.test(info.name)) return "additive";
    if (/mul$/i.test(info.name)) return "multiply";
  }
  return null;
};

const OUTLINE_WIDTH_PROPS: Array<[name: string, scale: number]> = [
  ["_OutlineWidth", 1],
  ["_Outline_Width", 1],
  ["_Outline_Value", 10],
];
const OUTLINE_COLOR_PROPS = ["_OutlineColor", "_Outline_Color"];
const OUTLINE_KEYWORDS = ["OUTLINE_ON", "_OUTLINE_ON"];

export type OutlineWidthUnit = "pixels" | "world" | "screen" | "vertex" | "object" | "painted";
export interface PaintedOutline {
  isProjected: boolean;
  floor: number;
  fade: number;
  push: number;
  isTextured: boolean;
}
export interface UnityOutlineSettings {
  unit: OutlineWidthUnit;
  width: number;
  r: number;
  g: number;
  b: number;
  painted?: PaintedOutline;
}

const toGamma = (value: number): number => Math.max(0, value) ** (1 / 2.2);

const PAINTED_SHADE = 0.9;

const readPaintedOutline = ({ floats, colors }: UnityMaterialInfo): UnityOutlineSettings | null => {
  if (!(floats._TraditionalOutlineEnable > 0) || !(floats._OutlineWidth > 0)) return null;
  const isProjected = floats._EnableOutline2 >= 0.5;
  const width = floats._OutlineWidth * (isProjected ? 0.0002 * 0.1 * 2.65 : 0.2 / 1920);
  const { _OutlineColorReplace: replace, _OutlineTintPreLight: before, _OutlineTintAfterLight: after, _BaseColor: base } = colors;
  const isTextured = !(replace?.a >= 0.5);
  const tintOf = (key: "r" | "g" | "b"): number => {
    if (!isTextured) return toGamma(replace[key]);
    const tint = [before, after].reduce((product, color) => product * (color ? 1 + (color[key] - 1) * color.a : 1), PAINTED_SHADE);
    return toGamma(tint) * (base?.[key] ?? 1);
  };
  const painted = {
    isProjected,
    floor: Math.max(0, floats._MinOutlineWidthMulti ?? 1),
    fade: isProjected ? 1 : floats._OutlineDistanceFade ?? 1,
    push: floats._OutlineZOffset ?? 0,
    isTextured,
  };
  return { unit: "painted", width, r: tintOf("r"), g: tintOf("g"), b: tintOf("b"), painted };
};

const MTOON_OUTLINE_UNITS: Record<number, OutlineWidthUnit> = {
  1: "world",
  2: "screen",
};

export const readUnityOutline = (
  info: UnityMaterialInfo,
): UnityOutlineSettings | null => {
  if (info.floats._TraditionalOutlineEnable !== undefined && info.floats._MinOutlineWidthMulti !== undefined) return readPaintedOutline(info);
  const flag = info.floats._EnableOutline ?? info.floats._UseOutline;
  const keywordOn = info.keywords.some((kw) => OUTLINE_KEYWORDS.includes(kw));
  if (flag !== undefined && flag <= 0 && !keywordOn) return null;
  const colorProp = OUTLINE_COLOR_PROPS.find((name) => info.colors[name]);
  const color = colorProp ? info.colors[colorProp] : { r: 0, g: 0, b: 0, a: 1 };
  const mtoonMode = info.floats._OutlineWidthMode;
  if (mtoonMode !== undefined) {
    const unit = MTOON_OUTLINE_UNITS[mtoonMode];
    const width = (info.floats._OutlineWidth ?? 0) * 0.01;
    if (!unit || !(width > 0)) return null;
    return { unit, width, r: color.r, g: color.g, b: color.b };
  }
  const widthProp = OUTLINE_WIDTH_PROPS.find(
    ([name]) => info.floats[name] !== undefined,
  );
  if (!widthProp) return null;
  const width = info.floats[widthProp[0]] * widthProp[1];
  if (!(width > 0)) return null;
  return { unit: "pixels", width, r: color.r, g: color.g, b: color.b };
};

const OUTLINE_SWITCH = /^_(?:(?:enable|use|is|has)_?outline|outline_?(?:enabled?|on|toggle|switch))$/i;

export const hasUnreadOutline = ({ floats, colors }: UnityMaterialInfo): boolean => {
  const names = [...Object.keys(floats), ...Object.keys(colors)].filter((name) => /outline/i.test(name));
  const isKnown = names.some((name) => name === "_OutlineWidthMode" || name === "_TraditionalOutlineEnable" || OUTLINE_WIDTH_PROPS.some(([known]) => known === name));
  return names.length > 0 && !isKnown && !names.some((name) => OUTLINE_SWITCH.test(name) && floats[name] <= 0);
};

let normalZTable: Uint8Array | null = null;

const getNormalZTable = (): Uint8Array => {
  if (normalZTable) return normalZTable;
  const table = new Uint8Array(256 * 256);
  for (let xb = 0; xb < 256; xb++) {
    const x = xb / 127.5 - 1;
    for (let yb = 0; yb < 256; yb++) {
      const y = yb / 127.5 - 1;
      const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
      table[xb * 256 + yb] = Math.round((z + 1) * 127.5);
    }
  }
  return (normalZTable = table);
};

export const unpackUnityNormal = (rgba: Uint8Array): void => {
  const zTable = getNormalZTable();
  for (let i = 0; i < rgba.length; i += 4) {
    const xb = rgba[i] > 250 ? rgba[i + 3] : rgba[i];
    rgba[i] = xb;
    rgba[i + 2] = zTable[xb * 256 + rgba[i + 1]];
    rgba[i + 3] = 255;
  }
};

const RAMP_DIFFUSE_V = 2 / 16;

interface FaceFrame {
  forward: Vector3;
  right: Vector3;
}
const faceFrames = new WeakMap<AbstractMesh, FaceFrame | null>();

const computeFaceFrame = (
  mesh: AbstractMesh,
  material: Material,
): FaceFrame | null => {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind);
  const normals = mesh.getVerticesData(VertexBuffer.NormalKind);
  const uv2 = mesh.getVerticesData(VertexBuffer.UV2Kind);
  const indices = mesh.getIndices();
  if (!positions || !normals || !uv2 || !indices) return null;
  const subMeshes: SubMesh[] =
    mesh.metadata?.originalSubMeshes || mesh.subMeshes;
  const used = new Set<number>();
  subMeshes.forEach((sub) => {
    if (sub.getMaterial() !== material) return;
    for (let i = sub.indexStart; i < sub.indexStart + sub.indexCount; i++)
      used.add(indices[i]);
  });
  if (used.size < 3) return null;
  const mean = new Vector3();
  let meanU = 0;
  let meanV = 0;
  used.forEach((v) => {
    mean.addInPlaceFromFloats(
      positions[v * 3],
      positions[v * 3 + 1],
      positions[v * 3 + 2],
    );
    meanU += uv2[v * 2];
    meanV += uv2[v * 2 + 1];
  });
  mean.scaleInPlace(1 / used.size);
  meanU /= used.size;
  meanV /= used.size;
  const right = new Vector3();
  const up = new Vector3();
  const normal = new Vector3();
  used.forEach((v) => {
    const dx = positions[v * 3] - mean.x;
    const dy = positions[v * 3 + 1] - mean.y;
    const dz = positions[v * 3 + 2] - mean.z;
    const du = uv2[v * 2] - meanU;
    const dv = uv2[v * 2 + 1] - meanV;
    right.addInPlaceFromFloats(dx * du, dy * du, dz * du);
    up.addInPlaceFromFloats(dx * dv, dy * dv, dz * dv);
    normal.addInPlaceFromFloats(
      normals[v * 3],
      normals[v * 3 + 1],
      normals[v * 3 + 2],
    );
  });
  const forward = Vector3.Cross(right, up);
  if (forward.lengthSquared() < 1e-12 || right.lengthSquared() < 1e-12)
    return null;
  if (Vector3.Dot(forward, normal) < 0) forward.scaleInPlace(-1);
  forward.normalize();
  right.subtractInPlace(forward.scale(Vector3.Dot(right, forward))).normalize();
  return { forward, right };
};

const getFaceFrame = (
  mesh: AbstractMesh,
  material: Material,
): FaceFrame | null => {
  if (!faceFrames.has(mesh))
    faceFrames.set(mesh, computeFaceFrame(mesh, material));
  return faceFrames.get(mesh) ?? null;
};

const CAST_SHADOW_LENGTH = 0.025;
const METALLIC_KEYWORDS = ["_METALLICGLOSSMAP", "_METALLICSPECGLOSSMAP"];
export type CastShadowRole = "hair" | "face" | "skin";
const SHADOW_CASTERS: Partial<Record<CastShadowRole, CastShadowRole[]>> = {
  face: ["hair"],
  skin: ["hair", "face"],
};
const depthMaps = new WeakMap<
  Camera,
  Map<CastShadowRole, RenderTargetTexture>
>();

const getMeshShadowRoles = (mesh: AbstractMesh): Set<CastShadowRole> => {
  const material = mesh.material;
  const materials =
    material instanceof MultiMaterial ? material.subMaterials : [material];
  const roles = new Set<CastShadowRole>();
  materials.forEach((mat) => {
    const role =
      mat?.pluginManager?.getPlugin<UnityToonPlugin>("UnityToon")?.shadowRole;
    if (role) roles.add(role);
  });
  return roles;
};

const getCasterDepthMap = (
  scene: Scene,
  receiver: CastShadowRole | null,
): RenderTargetTexture | null => {
  const casters = receiver && SHADOW_CASTERS[receiver];
  const camera = scene.activeCamera;
  if (!casters || !camera) return null;
  let maps = depthMaps.get(camera);
  if (!maps) depthMaps.set(camera, (maps = new Map()));
  let depthMap = maps.get(receiver);
  if (!depthMap) {
    const renderer = new DepthRenderer(
      scene,
      Constants.TEXTURETYPE_FLOAT,
      camera,
      false,
      Texture.NEAREST_SAMPLINGMODE,
      true,
      `toonCasters_${receiver}`,
    );
    depthMap = renderer.getDepthMap();
    depthMap.getCustomRenderList = (_pass, list, length) =>
      (list ?? [])
        .slice(0, length)
        .filter(
          (mesh) =>
            !mesh.metadata?.isOutlineHull &&
            [...getMeshShadowRoles(mesh)].some((role) =>
              casters.includes(role),
            ),
        );
    scene.customRenderTargets.push(depthMap);
    maps.set(receiver, depthMap);
  }
  return depthMap;
};

const SHADOW_MAP_SIZE = 2048;
const SHADOW_FIT_MARGIN = 1.15;
const NEAR_SHARE = 0.005;

interface ToonShadowMap {
  camera: FreeCamera;
  depthMap: RenderTargetTexture;
  matrix: Matrix;
  forward: Vector3;
  origin: Vector3;
  texel: number;
  observer: Observer<Scene> | null;
}
const shadowMaps = new WeakMap<Scene, ToonShadowMap>();

export const STYLE_PLUGIN = "ModelStyle";
type ShadowReceiver = MaterialPluginBase & { usesShadow: boolean };

const isToonReceiver = (mesh: AbstractMesh): boolean => {
  const material = mesh.material;
  const materials =
    material instanceof MultiMaterial ? material.subMaterials : [material];
  return materials.some(
    (mat) =>
      mat?.pluginManager?.getPlugin<UnityToonPlugin>("UnityToon")?.toonMode ===
        "toon" ||
      !!mat?.pluginManager?.getPlugin("LayeredToon") ||
      !!mat?.pluginManager?.getPlugin<ShadowReceiver>(STYLE_PLUGIN)?.usesShadow,
  );
};

const isShadowCaster = (mesh: AbstractMesh): boolean =>
  mesh.isEnabled() &&
  mesh.isVisible &&
  mesh.renderingGroupId === 0 &&
  !!mesh.material &&
  !mesh.metadata?.isOutlineHull;

const fitShadowCamera = (scene: Scene, state: ToonShadowMap): void => {
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  scene.meshes.forEach((mesh) => {
    if (!isShadowCaster(mesh) || !isToonReceiver(mesh)) return;
    const box = mesh.getBoundingInfo().boundingBox;
    min.minimizeInPlace(box.minimumWorld);
    max.maximizeInPlace(box.maximumWorld);
  });
  if (!Number.isFinite(min.x)) return;
  const center = min.add(max).scaleInPlace(0.5);
  const radius = Math.max(1e-3, max.subtract(min).length() * 0.5 * SHADOW_FIT_MARGIN);
  const lightDir = computeToonLightDir(scene.activeCamera, new Vector3());
  const camera = state.camera;
  const placed = keyLightOf(scene);
  if (scene.activeCamera) {
    const up = scene.activeCamera.getDirection(Vector3.Up());
    camera.upVector.copyFrom(Math.abs(Vector3.Dot(up, lightDir)) < 0.95 ? up : scene.activeCamera.getDirection(Vector3.Right()));
  }
  state.forward.copyFrom(lightDir).scaleInPlace(-1);
  if (placed) {
    const reach = Vector3.Distance(placed.from, center) + radius;
    const project = scene.useRightHandedSystem ? Matrix.PerspectiveFovRHToRef : Matrix.PerspectiveFovLHToRef;
    camera.mode = Camera.PERSPECTIVE_CAMERA;
    camera.position.copyFrom(placed.from);
    camera.setTarget(placed.from.add(state.forward));
    camera.minZ = reach * NEAR_SHARE;
    camera.maxZ = reach;
    camera.freezeProjectionMatrix(project(2 * Math.atan(KEY_LIGHT_SPREAD), 1, camera.minZ, reach, Matrix.Identity(), true, scene.getEngine().isNDCHalfZRange));
    camera.getViewMatrix(true).multiplyToRef(camera.getProjectionMatrix(), state.matrix);
    state.origin.copyFrom(placed.from);
    state.texel = (2 * reach * KEY_LIGHT_SPREAD) / SHADOW_MAP_SIZE;
    return;
  }
  camera.unfreezeProjectionMatrix();
  camera.mode = Camera.ORTHOGRAPHIC_CAMERA;
  camera.position.copyFrom(center.add(lightDir.scale(radius * 3)));
  camera.setTarget(center);
  camera.orthoLeft = -radius;
  camera.orthoRight = radius;
  camera.orthoBottom = -radius;
  camera.orthoTop = radius;
  camera.minZ = radius;
  camera.maxZ = radius * 5;
  const view = camera.getViewMatrix(true);
  const projection = camera.getProjectionMatrix(true);
  view.multiplyToRef(projection, state.matrix);
  state.origin.copyFrom(camera.position);
  state.texel = (radius * 2) / SHADOW_MAP_SIZE;
};

export const getShadowMap = (scene: Scene): ToonShadowMap => {
  let state = shadowMaps.get(scene);
  if (state) return state;
  const camera = new FreeCamera("toonShadowCamera", Vector3.Zero(), scene, false);
  camera.mode = Camera.ORTHOGRAPHIC_CAMERA;
  const renderer = new DepthRenderer(
    scene,
    Constants.TEXTURETYPE_FLOAT,
    camera,
    false,
    Texture.NEAREST_SAMPLINGMODE,
    true,
    "toonShadowMap",
  );
  const depthMap = renderer.getDepthMap();
  depthMap.resize(SHADOW_MAP_SIZE);
  depthMap.getCustomRenderList = () =>
    scene.meshes.some(isToonReceiver) ? scene.meshes.filter(isShadowCaster) : [];
  scene.customRenderTargets.push(depthMap);
  state = {
    camera,
    depthMap,
    matrix: Matrix.Identity(),
    forward: new Vector3(0, 0, 1),
    origin: new Vector3(),
    texel: 0,
    observer: null,
  };
  const created = state;
  created.observer = scene.onBeforeRenderTargetsRenderObservable.add(() =>
    fitShadowCamera(scene, created),
  );
  fitShadowCamera(scene, created);
  shadowMaps.set(scene, state);
  return state;
};

export const SHADOW_MAP_UBO = [
  { name: "toonShadowMatrix", size: 16, type: "mat4" },
  { name: "toonShadowForward", size: 3, type: "vec3" },
  { name: "toonShadowOrigin", size: 3, type: "vec3" },
  { name: "toonShadowTexel", size: 1, type: "float" },
];

export const SHADOW_MAP_UNIFORMS = `uniform mat4 toonShadowMatrix;
uniform vec3 toonShadowForward;
uniform vec3 toonShadowOrigin;
uniform float toonShadowTexel;`;

export const SHADOW_MAP_SAMPLER = "toonShadowMapSampler";

export const bindShadowMap = (uniformBuffer: UniformBuffer, scene: Scene, prefix = "toonShadow"): void => {
  const shadow = getShadowMap(scene);
  uniformBuffer.updateMatrix(`${prefix}Matrix`, shadow.matrix);
  uniformBuffer.updateVector3(`${prefix}Forward`, shadow.forward);
  uniformBuffer.updateVector3(`${prefix}Origin`, shadow.origin);
  uniformBuffer.updateFloat(`${prefix}Texel`, shadow.texel);
  uniformBuffer.setTexture(`${prefix}MapSampler`, shadow.depthMap);
};

export const shadowMapGlsl = (normal: string): string => `
vec3 toonShadowPos = vPositionW + ${normal} * toonShadowTexel * 1.5;
vec4 toonShadowClip = toonShadowMatrix * vec4(toonShadowPos, 1.0);
vec2 toonShadowUV = toonShadowClip.xy / toonShadowClip.w * 0.5 + 0.5;
float toonShadowDepth = dot(toonShadowPos - toonShadowOrigin, toonShadowForward);
float toonShadowLit = 1.0;
if (all(greaterThan(toonShadowUV, vec2(0.0))) && all(lessThan(toonShadowUV, vec2(1.0)))) {
toonShadowLit = 0.0;
vec2 toonShadowTexelPos = toonShadowUV * ${SHADOW_MAP_SIZE}.0 - 0.5;
vec2 toonShadowBase = floor(toonShadowTexelPos);
vec2 toonShadowFrac = toonShadowTexelPos - toonShadowBase;
for (int toonI = -2; toonI <= 3; toonI++) {
for (int toonJ = -2; toonJ <= 3; toonJ++) {
vec2 toonShadowCell = vec2(float(toonI), float(toonJ));
vec2 toonShadowW = mix(vec2(1.0), mix(1.0 - toonShadowFrac, toonShadowFrac, step(0.0, toonShadowCell)), step(2.0, abs(toonShadowCell - 0.5)));
float toonOccluder = texture2D(toonShadowMapSampler, (toonShadowBase + toonShadowCell + 0.5) / ${SHADOW_MAP_SIZE}.0).r;
toonShadowLit += toonShadowW.x * toonShadowW.y * ((toonOccluder <= 0.0 || toonShadowDepth - toonOccluder < toonShadowTexel * 3.0) ? 1.0 : 0.0);
}
}
toonShadowLit /= 25.0;
}`;

export class UnityToonPlugin extends MaterialPluginBase {
  public rampTexture: Texture | null = null;
  public rmoTexture: Texture | null = null;
  public faceTexture: Texture | null = null;
  public shadeTexture: Texture | null = null;
  public shadeOffsetTexture: Texture | null = null;
  public stocking: StockingLayer | null = null;
  public highlightStep: { threshold: number; feather: number } | null = null;
  public shadeTint = { r: 1, g: 1, b: 1 };
  public shadeStep = { threshold: 0.5, feather: 0.02 };
  public baseColor = { r: 1, g: 1, b: 1 };
  public rampV = RAMP_DIFFUSE_V;
  public flatten = 0;
  public shadowRole: CastShadowRole | null = null;
  public toonMode: UnityToonMode | null = null;
  private readonly lightDir = new Vector3();
  private readonly shadowStep = new Vector2();

  constructor(material: Material) {
    super(material, "UnityToon", 200, {
      UNITY_TOON: false,
      UNITY_TOON_RAMP: false,
      UNITY_TOON_RMO: false,
      UNITY_TOON_FACE: false,
      UNITY_TOON_CAST_SHADOW: false,
      UNITY_TOON_SHADE: false,
      UNITY_TOON_SHADE_OFFSET: false,
      UNITY_TOON_BAND: false,
      UNITY_TOON_STOCKING: false,
      UNITY_TOON_SHADOW_MAP: false,
    });
    this._enable(true);
  }

  public override getClassName(): string {
    return "UnityToonPlugin";
  }

  public override prepareDefines(defines: MaterialDefines, scene: Scene): void {
    defines["UNITY_TOON_CAST_SHADOW"] = !!getCasterDepthMap(
      scene,
      this.shadowRole,
    );
    defines["UNITY_TOON"] = true;
    defines["UNITY_TOON_RAMP"] = !!this.rampTexture;
    defines["UNITY_TOON_RMO"] = !!this.rmoTexture;
    defines["UNITY_TOON_FACE"] = !!this.faceTexture && !!defines["UV2"];
    defines["UNITY_TOON_SHADE"] = !!this.shadeTexture && !!defines["DIFFUSE"];
    defines["UNITY_TOON_SHADE_OFFSET"] = !!this.shadeOffsetTexture && !!defines["DIFFUSE"];
    defines["UNITY_TOON_BAND"] = !!defines["UNITY_TOON_SHADE_OFFSET"] && !!this.highlightStep;
    defines["UNITY_TOON_STOCKING"] = !!this.stocking && !!defines["DIFFUSE"];
    defines["UNITY_TOON_SHADOW_MAP"] = this.toonMode === "toon";
    if (this.toonMode === "toon") getShadowMap(scene);
  }

  public override isReadyForSubMesh(
    _defines: MaterialDefines,
    scene: Scene,
  ): boolean {
    const depthMap = getCasterDepthMap(scene, this.shadowRole);
    const shadowMap =
      this.toonMode === "toon" ? getShadowMap(scene).depthMap : null;
    return (
      (!depthMap || depthMap.isReady()) &&
      (!shadowMap || shadowMap.isReady()) &&
      (!this.rampTexture || this.rampTexture.isReady()) &&
      (!this.rmoTexture || this.rmoTexture.isReady()) &&
      (!this.faceTexture || this.faceTexture.isReady()) &&
      (!this.shadeTexture || this.shadeTexture.isReady()) &&
      (!this.shadeOffsetTexture || this.shadeOffsetTexture.isReady()) &&
      (!this.stocking || (this.stocking.map.isReady() && this.stocking.mask.isReady()))
    );
  }

  public override getSamplers(samplers: string[]): void {
    samplers.push(
      "toonRampSampler",
      "toonRmoSampler",
      "toonFaceSampler",
      "toonDepthSampler",
      "toonShadeSampler",
      "toonShadeOffsetSampler",
      "toonShadowMapSampler",
      ...STOCKING_SAMPLERS,
    );
  }

  public override getUniforms() {
    return {
      ubo: [
        { name: "toonLightAt", size: 4, type: "vec4" },
        { name: "toonLightAxis", size: 4, type: "vec4" },
        { name: "toonBaseColor", size: 3, type: "vec3" },
        { name: "toonRampV", size: 1, type: "float" },
        { name: "toonFlatten", size: 1, type: "float" },
        { name: "toonFaceForward", size: 3, type: "vec3" },
        { name: "toonFaceRight", size: 3, type: "vec3" },
        { name: "toonShadowStep", size: 2, type: "vec2" },
        { name: "toonScreenSize", size: 2, type: "vec2" },
        { name: "toonShadeTint", size: 3, type: "vec3" },
        { name: "toonShadeStep", size: 2, type: "vec2" },
        { name: "toonHighlightStep", size: 2, type: "vec2" },
        ...STOCKING_UBO,
        ...SHADOW_MAP_UBO,
      ],
      vertex: `#ifdef UNITY_TOON_FACE
uniform vec3 toonFaceForward;
uniform vec3 toonFaceRight;
#endif`,
      fragment: `#ifdef UNITY_TOON
uniform vec4 toonLightAt;
uniform vec4 toonLightAxis;
uniform vec3 toonBaseColor;
uniform float toonRampV;
uniform float toonFlatten;
uniform vec2 toonShadowStep;
uniform vec2 toonScreenSize;
uniform vec3 toonShadeTint;
uniform vec2 toonShadeStep;
uniform vec2 toonHighlightStep;
${STOCKING_UNIFORMS}
${SHADOW_MAP_UNIFORMS}
#endif`,
    };
  }

  public override bindForSubMesh(
    uniformBuffer: UniformBuffer,
    scene: Scene,
    engine: AbstractEngine,
    subMesh: SubMesh,
  ): void {
    if (this.faceTexture) {
      const frame = getFaceFrame(subMesh.getMesh(), this._material);
      if (frame) {
        uniformBuffer.updateVector3("toonFaceForward", frame.forward);
        uniformBuffer.updateVector3("toonFaceRight", frame.right);
      }
      uniformBuffer.setTexture("toonFaceSampler", this.faceTexture);
    }
    const camera = scene.activeCamera;
    computeToonLightDir(camera, this.lightDir);
    if (this.toonMode === "toon") bindShadowMap(uniformBuffer, scene);
    const depthMap = getCasterDepthMap(scene, this.shadowRole);
    if (depthMap && camera) {
      const lightView = Vector3.TransformNormal(
        this.lightDir,
        camera.getViewMatrix(),
      );
      const width = engine.getRenderWidth();
      const height = engine.getRenderHeight();
      const uvPerMeter = 1 / (2 * Math.tan(camera.fov / 2));
      this.shadowStep
        .set(lightView.x, lightView.y)
        .normalize()
        .multiplyInPlace(new Vector2((uvPerMeter * height) / width, uvPerMeter))
        .scaleInPlace(CAST_SHADOW_LENGTH);
      uniformBuffer.updateFloat2(
        "toonShadowStep",
        this.shadowStep.x,
        this.shadowStep.y,
      );
      uniformBuffer.updateFloat2("toonScreenSize", width, height);
      uniformBuffer.setTexture("toonDepthSampler", depthMap);
    }
    bindKeyLight(uniformBuffer, camera, "toonLightAt", "toonLightAxis");
    uniformBuffer.updateFloat3(
      "toonBaseColor",
      this.baseColor.r,
      this.baseColor.g,
      this.baseColor.b,
    );
    uniformBuffer.updateFloat("toonRampV", this.rampV);
    uniformBuffer.updateFloat("toonFlatten", this.flatten);
    if (this.rampTexture)
      uniformBuffer.setTexture("toonRampSampler", this.rampTexture);
    if (this.rmoTexture)
      uniformBuffer.setTexture("toonRmoSampler", this.rmoTexture);
    if (this.shadeOffsetTexture) uniformBuffer.setTexture("toonShadeOffsetSampler", this.shadeOffsetTexture);
    if (this.stocking) bindStocking(uniformBuffer, this.stocking);
    if (this.highlightStep) uniformBuffer.updateFloat2("toonHighlightStep", this.highlightStep.threshold, this.highlightStep.feather);
    if (this.shadeTexture) {
      uniformBuffer.updateFloat3(
        "toonShadeTint",
        this.shadeTint.r,
        this.shadeTint.g,
        this.shadeTint.b,
      );
      uniformBuffer.updateFloat2(
        "toonShadeStep",
        this.shadeStep.threshold,
        this.shadeStep.feather,
      );
      uniformBuffer.setTexture("toonShadeSampler", this.shadeTexture);
    }
  }

  public override dispose(forceDisposeTextures?: boolean): void {
    if (!forceDisposeTextures) return;
    this.rampTexture?.dispose();
    this.rmoTexture?.dispose();
    this.faceTexture?.dispose();
    this.shadeTexture?.dispose();
    this.shadeOffsetTexture?.dispose();
    this.stocking?.map.dispose();
    this.stocking?.mask.dispose();
  }

  public override getActiveTextures(activeTextures: Texture[]): void {
    if (this.rampTexture) activeTextures.push(this.rampTexture);
    if (this.rmoTexture) activeTextures.push(this.rmoTexture);
    if (this.faceTexture) activeTextures.push(this.faceTexture);
    if (this.shadeTexture) activeTextures.push(this.shadeTexture);
    if (this.shadeOffsetTexture) activeTextures.push(this.shadeOffsetTexture);
    if (this.stocking) activeTextures.push(this.stocking.map, this.stocking.mask);
  }

  public override hasTexture(texture: Texture): boolean {
    return (
      texture === this.rampTexture ||
      texture === this.rmoTexture ||
      texture === this.faceTexture ||
      texture === this.shadeTexture ||
      texture === this.shadeOffsetTexture ||
      texture === this.stocking?.map ||
      texture === this.stocking?.mask
    );
  }

  public override getCustomCode(
    shaderType: string,
  ): { [pointName: string]: string } | null {
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `
#ifdef UNITY_TOON_FACE
varying vec2 vToonUV2;
varying vec3 vToonFaceForward;
varying vec3 vToonFaceRight;
#endif`,
        CUSTOM_VERTEX_MAIN_END: `
#ifdef UNITY_TOON_FACE
vToonUV2 = uv2Updated;
vToonFaceForward = mat3(finalWorld) * toonFaceForward;
vToonFaceRight = mat3(finalWorld) * toonFaceRight;
#endif`,
      };
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef UNITY_TOON_SHADE
#define TOON_SHADOW_NDL 0.4
uniform sampler2D toonShadeSampler;
#else
#define TOON_SHADOW_NDL 0.6
#endif
#ifdef UNITY_TOON_SHADE_OFFSET
uniform sampler2D toonShadeOffsetSampler;
#endif
#ifdef UNITY_TOON_STOCKING${STOCKING_GLSL}
#endif
#ifdef UNITY_TOON_RAMP
uniform sampler2D toonRampSampler;
#endif
#ifdef UNITY_TOON_RMO
uniform sampler2D toonRmoSampler;
#endif
#ifdef UNITY_TOON_CAST_SHADOW
uniform sampler2D toonDepthSampler;
#endif
#ifdef UNITY_TOON_SHADOW_MAP
uniform sampler2D toonShadowMapSampler;
#endif
#ifdef UNITY_TOON_FACE
uniform sampler2D toonFaceSampler;
varying vec2 vToonUV2;
varying vec3 vToonFaceForward;
varying vec3 vToonFaceRight;
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#ifdef UNITY_TOON
vec3 toonView = normalize(vEyePosition.xyz - vPositionW);
vec3 toonNormal = dot(normalW, toonView) < -0.2 ? -normalW : normalW;
${keyLightGlsl("toonLight", "toonLightAt", "toonLightAxis", "toonNormal")}
float toonLightFacing = dot(toonLight, toonView);
if (toonLightAxis.w <= 0.0 && toonLightFacing < 0.0) toonLight = normalize(toonLight - 2.0 * toonLightFacing * toonView);
float toonNdl = mix(0.1, 1.0, dot(toonNormal, toonLight) * 0.5 + 0.5);
#if defined(UNITY_TOON_RMO) && defined(DIFFUSE)
toonNdl *= mix(1.0, texture2D(toonRmoSampler, vDiffuseUV).b, 0.6);
#endif
#ifdef UNITY_TOON_FACE
vec3 toonL = toonLight;
float toonLightX = dot(toonL, normalize(vToonFaceRight));
float toonLightAngle = atan(abs(toonLightX), dot(toonL, normalize(vToonFaceForward))) / 3.14159265;
vec2 toonFaceUV = vec2(toonLightX >= 0.0 ? vToonUV2.x : 1.0 - vToonUV2.x, vToonUV2.y);
float toonFaceLit = smoothstep(toonLightAngle - 0.02, toonLightAngle + 0.02, texture2D(toonFaceSampler, toonFaceUV).r);
vec4 toonFaceMap = texture2D(toonFaceSampler, vToonUV2);
float toonFaceNdl = min(mix(TOON_SHADOW_NDL, 1.0, toonFaceLit), mix(toonNdl, 1.0, 0.5));
toonNdl = mix(toonNdl, toonFaceNdl, toonFaceMap.a);
float toonNose = (toonLightX >= 0.0 ? toonFaceMap.b : toonFaceMap.g) * smoothstep(0.05, 0.35, abs(toonLightX));
#endif
#ifndef UNITY_TOON_FACE
toonNdl = mix(toonNdl, 1.0, toonFlatten);
#endif
#ifdef UNITY_TOON_SHADOW_MAP${shadowMapGlsl("toonNormal")}
toonNdl = mix(min(toonNdl, TOON_SHADOW_NDL), toonNdl, toonShadowLit);
#endif
#ifdef UNITY_TOON_CAST_SHADOW
float toonViewZ = abs((view * vec4(vPositionW, 1.0)).z);
float toonOccluderZ = abs(texture2D(toonDepthSampler, gl_FragCoord.xy / toonScreenSize + toonShadowStep / toonViewZ).r);
float toonDepthGap = toonViewZ - toonOccluderZ;
if (toonOccluderZ > 0.0 && toonDepthGap > 0.01 && toonDepthGap < 0.15) toonNdl = min(toonNdl, TOON_SHADOW_NDL);
#endif
#ifdef UNITY_TOON_SHADE_OFFSET
vec4 toonDef = texture2D(toonShadeOffsetSampler, vDiffuseUV);
toonNdl += (toonDef.r * 2.0 - 1.0) * 0.45;
#endif
#if defined(UNITY_TOON_SHADE)
float toonLit = smoothstep(toonShadeStep.x - toonShadeStep.y, toonShadeStep.x + toonShadeStep.y, toonNdl);
vec3 toonShadeColor = texture2D(toonShadeSampler, vDiffuseUV).rgb * vDiffuseInfos.y * toonShadeTint;
color.rgb = mix(toonShadeColor, baseColor.rgb, toonLit) * toonBaseColor;
#else
#ifdef UNITY_TOON_RAMP
vec3 toonShade = pow(texture2D(toonRampSampler, vec2(clamp(toonNdl, 0.02, 0.98), toonRampV)).rgb, vec3(1.0 / 2.2));
#else
vec3 toonShade = vec3(mix(0.75, 1.0, smoothstep(0.45, 0.55, toonNdl)));
#endif
color.rgb = baseColor.rgb * toonShade * toonBaseColor;
#endif
#ifdef UNITY_TOON_STOCKING
float toonFacing = dot(toonNormal, toonView);
vec3 toonUnshaded = toonStockingOver(baseColor.rgb * toonBaseColor, vDiffuseUV, 1.0, toonFacing);
color.rgb = toonStockingOver(color.rgb, vDiffuseUV, toonNdl, toonFacing);
#endif
#ifdef UNITY_TOON_BAND
float toonBand = clamp(dot(toonNormal, toonLightAxis.w > 0.0 ? normalize(toonLight + toonView) : toonView), 0.0, 1.0);
toonBand = smoothstep(toonHighlightStep.x - toonHighlightStep.y, toonHighlightStep.x + toonHighlightStep.y, toonBand * toonBand * toonBand * toonBand);
float toonHighlight = 1.0 + 1.5 * toonBand * toonDef.a;
color.rgb *= pow(toonHighlight, 1.0 / 2.2);
#endif
#ifdef UNITY_TOON_FACE
color.rgb += toonNose * 0.12;
#endif
#endif`,
    };
  }
}

export const usesFaceShadowMap = (info: UnityMaterialInfo): boolean =>
  !!info.blend &&
  info.keywords.includes("_USE_BLEND_TEX") &&
  info.keywords.includes("_BLEND_UV2");

const readShadeStep = (
  info: UnityMaterialInfo,
): { threshold: number; feather: number } => {
  const f = info.floats;
  if (f._BaseColor_Step !== undefined)
    return {
      threshold: f._BaseColor_Step,
      feather: Math.max(0.005, (f._BaseShade_Feather ?? 0.0001) * 0.5),
    };
  if (f._ShadeShift !== undefined || f._ShadeToony !== undefined)
    return {
      threshold: 0.5 - (f._ShadeShift ?? 0) * 0.5,
      feather: Math.max(0.005, (1 - (f._ShadeToony ?? 0.9)) * 0.5),
    };
  return { threshold: 0.5, feather: 0.02 };
};

export const configureUnityToonPlugin = (
  plugin: UnityToonPlugin,
  info: UnityMaterialInfo,
  mode: UnityToonMode,
): void => {
  const base = info.colors._BaseColor ||
    info.colors._Color || { r: 1, g: 1, b: 1, a: 1 };
  const tint = info.colors._FinalTint || { r: 1, g: 1, b: 1, a: 1 };
  plugin.baseColor = {
    r: base.r * tint.r,
    g: base.g * tint.g,
    b: base.b * tint.b,
  };
  plugin.toonMode = mode;
  const shadeTint = info.shadeTint;
  plugin.shadeTint = shadeTint
    ? { r: shadeTint.r, g: shadeTint.g, b: shadeTint.b }
    : { r: 1, g: 1, b: 1 };
  plugin.shadeStep = readShadeStep(info);
  const threshold = info.colors._SpecularThreshold;
  plugin.highlightStep = info.bandHighlight && threshold ? { threshold: threshold.r, feather: Math.max(threshold.g, 1e-4) } : null;
  plugin.flatten =
    mode === "toon" ? (info.keywords.includes("_GI_FLATTEN") ? 0.2 : 0.1) : 1;
  plugin.shadowRole =
    mode !== "toon"
      ? null
      : usesFaceShadowMap(info) || /face/i.test(info.name)
        ? "face"
        : /hair|fringe/i.test(info.name)
          ? "hair"
          : /skin/i.test(info.name)
            ? "skin"
            : null;
};
