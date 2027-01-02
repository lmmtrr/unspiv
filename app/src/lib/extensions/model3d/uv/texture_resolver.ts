import type { PartTexture } from "./part_textures";
import type { TextureMeta, MeshMeta, UnityObject, JSONValue } from "./types";
import { pickBestMesh } from "./renderer_utils";
import { getPointerFileId, type ExternalRefIndex, resolvePointer } from "./external_refs";
import { getRawPathId } from "./id_space";
import { fromNeutral, readTiling, readTint, type Tint } from "./material_tint";
import { readUnityMaterialInfo, type ShaderTraits } from "./unity_toon";
import { readLilMaterial } from "./lil_material";
import { isStockingOn } from "./stocking";
import { readMaterialFloats, readMaterialKeywords, readPairs } from "./utils";

export const isValidPathId = (id: string | number | null | undefined) =>
  id !== undefined && id !== null && String(id) !== "0";

const UNITY_RENDER_QUEUE = {
  Background: 1000,
  Geometry: 2000,
  AlphaTest: 2450,
  GeometryLast: 2500,
  Transparent: 3000,
  Overlay: 4000,
} as const;
const UNITY_RENDER_QUEUE_FROM_SHADER = -1;
const UNITY_BLEND_MODE_ZERO = 0;
const UNITY_ZWRITE_OFF = 0;
const TRANSPARENT_KEYWORDS = [
  "_ALPHATEST_ON",
  "_ALPHABLEND_ON",
  "_ALPHAPREMULTIPLY_ON",
  "_SURFACE_TYPE_TRANSPARENT",
];
const TRANSPARENT_RENDER_TYPES = [
  "transparent",
  "transparentcutout",
  "fade",
  "grasstransparentcutout",
];

const parseShaderQueue = (value: JSONValue | undefined): number | null => {
  const match = /^\s*([a-z]+)?\s*([+-]?\s*\d+)?\s*$/i.exec(String(value ?? ""));
  if (!match || (!match[1] && !match[2])) return null;
  const offset = match[2] ? Number(match[2].replace(/\s+/g, "")) : 0;
  if (!match[1]) return offset;
  const base = Object.entries(UNITY_RENDER_QUEUE).find(
    ([name]) => name.toLowerCase() === match[1].toLowerCase(),
  )?.[1];
  return base === undefined ? null : base + offset;
};

const blendsWithoutDepth = (floats: Record<string, JSONValue>): boolean =>
  floats._DstBlend !== undefined &&
  Number(floats._DstBlend) !== UNITY_BLEND_MODE_ZERO &&
  Number(floats._ZWrite) === UNITY_ZWRITE_OFF;

export type BlendFactors = { src: number; dst: number };

const surfacePasses = (shader: UnityObject | null | undefined, floats: Record<string, JSONValue>, hasExplicitQueue: boolean): Array<Record<string, JSONValue>> => {
  const { passes } = (shader ?? {}) as unknown as Record<string, JSONValue>;
  const all = (Array.isArray(passes) ? passes : []) as Array<Record<string, JSONValue>>;
  const dstOf = ({ dstBlend }: Record<string, JSONValue>) => floats[String((dstBlend as Record<string, JSONValue> | undefined)?.name ?? "")];
  const chosen = all.find((pass) => dstOf(pass) !== undefined);
  return chosen && (hasExplicitQueue || Number(dstOf(chosen)) !== UNITY_BLEND_MODE_ZERO) ? [chosen] : all;
};

const readBlend = (shader: UnityObject | null, floats: Record<string, JSONValue>, hasExplicitQueue: boolean): BlendFactors | null => {
  const passes = surfacePasses(shader, floats, hasExplicitQueue);
  const read = (state: JSONValue | undefined): number => {
    const { name, val } = (state ?? {}) as Record<string, JSONValue>;
    return Number(floats[String(name ?? "")] ?? val);
  };
  const blends = passes.map((pass) => ({ src: read(pass.srcBlend), dst: read(pass.dstBlend) })).filter(({ src, dst }) => Number.isFinite(src) && Number.isFinite(dst));
  const blended = blends.find(({ dst }) => dst !== UNITY_BLEND_MODE_ZERO) ?? blends.find(({ src }) => src !== 1);
  if (blended) return blended;
  const own = { src: Number(floats._SrcBlend), dst: Number(floats._DstBlend) };
  return Number.isFinite(own.src) && Number.isFinite(own.dst) && own.dst !== UNITY_BLEND_MODE_ZERO ? own : null;
};

const isShaderTransparent = (
  shader: UnityObject | null | undefined,
  floats: Record<string, JSONValue>,
  hasExplicitQueue: boolean,
): boolean | null => {
  if (!shader) return null;
  const data = shader as unknown as Record<string, JSONValue>;
  const tags = (data.tags || {}) as Record<string, JSONValue>;
  const passes = surfacePasses(shader, floats, hasExplicitQueue);
  const stateValue = (state: JSONValue | undefined): number | null => {
    const s = state as Record<string, JSONValue> | null | undefined;
    const name = String(s?.name || "");
    const fromMaterial = name && name !== "<noninit>" ? floats[name] : undefined;
    const value = fromMaterial ?? s?.val;
    return value === undefined || value === null ? null : Number(value);
  };
  const renderType = String(tags.rendertype || "").toLowerCase();
  if (TRANSPARENT_RENDER_TYPES.includes(renderType)) return true;
  const queue = hasExplicitQueue ? null : parseShaderQueue(tags.queue);
  if (queue !== null && queue >= UNITY_RENDER_QUEUE.AlphaTest) return true;
  if (data.flatAlpha === true) return false;
  const blends = passes.some((pass) => {
    const dst = stateValue(pass.dstBlend);
    return dst !== null && dst !== UNITY_BLEND_MODE_ZERO;
  });
  if (blends) return true;
  if (renderType === "opaque" && passes.length > 0) return data.cutsOut === true || (data.discards === true && blendsWithoutDepth(floats));
  return null;
};

const readSurfaceQueue = (material: UnityObject, shader: UnityObject | null): number | null => {
  const custom = Number((material as unknown as Record<string, JSONValue>).m_CustomRenderQueue ?? UNITY_RENDER_QUEUE_FROM_SHADER);
  const tags = ((shader as unknown as Record<string, JSONValue> | null)?.tags ?? {}) as Record<string, JSONValue>;
  const queue = custom === UNITY_RENDER_QUEUE_FROM_SHADER ? parseShaderQueue(tags.queue) : null;
  return queue !== null && queue < UNITY_RENDER_QUEUE.AlphaTest ? queue : null;
};

export type SurfaceLayer = { queue: number; isDecal: boolean };

export const readSurfaceLayer = (material: UnityObject, shader: UnityObject | null): SurfaceLayer | null => {
  const queue = readSurfaceQueue(material, shader);
  if (queue === null) return null;
  const passes = ((shader as unknown as Record<string, JSONValue>).passes ?? []) as Array<Record<string, JSONValue>>;
  const fixed = (state: JSONValue | undefined): number | null => {
    const { name, val } = (state ?? {}) as Record<string, JSONValue>;
    return name === "" || name === "<noninit>" ? Number(val) : null;
  };
  const drawsOver = ({ zWrite, srcBlend, dstBlend }: Record<string, JSONValue>): boolean =>
    fixed(zWrite) === UNITY_ZWRITE_OFF && [1, 5].includes(fixed(srcBlend) ?? -1) && fixed(dstBlend) === 10;
  return { queue, isDecal: passes.length > 0 && passes.every(drawsOver) };
};

export type SoftBlend = { queue: number; zWrite: number; cull: number };

export const readSoftBlend = (material: UnityObject, shader: UnityObject | null): SoftBlend | null => {
  const data = (shader ?? {}) as unknown as Record<string, JSONValue>;
  const floats = readMaterialFloats(material as unknown as Record<string, JSONValue>);
  const [pass] = surfacePasses(shader, floats, true);
  const read = (state: JSONValue | undefined, fallback: number): number => {
    const { name, val } = (state ?? {}) as Record<string, JSONValue>;
    return Number(floats[String(name ?? "")] ?? val ?? fallback);
  };
  const isChosen = floats[String((pass?.dstBlend as Record<string, JSONValue> | undefined)?.name ?? "")] !== undefined;
  if (!isChosen || data.flatAlpha === true || read(pass.srcBlend, 1) !== 5 || read(pass.dstBlend, 0) !== 10) return null;
  const custom = Number((material as unknown as Record<string, JSONValue>).m_CustomRenderQueue ?? UNITY_RENDER_QUEUE_FROM_SHADER);
  const tags = (data.tags ?? {}) as Record<string, JSONValue>;
  const queue = custom === UNITY_RENDER_QUEUE_FROM_SHADER ? parseShaderQueue(tags.queue) ?? UNITY_RENDER_QUEUE.Geometry : custom;
  return { queue, zWrite: read(pass.zWrite, 1), cull: read(pass.cull, 0) };
};

export const isMaterialTransparent = (
  material: UnityObject | null | undefined,
  shader?: UnityObject | null,
): boolean | null => {
  if (!material) return null;
  const mat = material as unknown as Record<string, JSONValue>;
  const renderType = String(
    readPairs(mat.stringTagMap).RenderType || "",
  ).toLowerCase();
  const keywords = readMaterialKeywords(mat);
  if (keywords.some((kw) => TRANSPARENT_KEYWORDS.includes(String(kw)))) {
    return true;
  }
  if (TRANSPARENT_RENDER_TYPES.includes(renderType)) return true;
  const queue = Number(
    mat.m_CustomRenderQueue ?? UNITY_RENDER_QUEUE_FROM_SHADER,
  );
  const hasExplicitQueue =
    Number.isFinite(queue) && queue !== UNITY_RENDER_QUEUE_FROM_SHADER;
  if (hasExplicitQueue && queue >= UNITY_RENDER_QUEUE.AlphaTest) return true;
  const floats = readMaterialFloats(mat);
  const fromShader = isShaderTransparent(shader, floats, hasExplicitQueue);
  if (fromShader !== null) return fromShader;
  if (blendsWithoutDepth(floats)) return true;
  if (renderType === "opaque") return false;
  if (hasExplicitQueue) return false;
  return null;
};

const EYE_LAYERS = ["white", "iris", "pupil", "highlight"];
const EYE_ONLY_LAYERS = ["white", "highlight"];

const findEyeLayerEnvs = (
  texEnvs: Record<string, JSONValue>,
  floats: Record<string, JSONValue>,
): Array<Record<string, JSONValue>> => {
  const disabled = (word: string) =>
    Object.entries(floats).some(
      ([name, value]) =>
        [`_is${word}enable`, `_${word}enable`, `_use${word}`].includes(name.toLowerCase()) &&
        Number(value) === 0,
    );
  const slots: Array<Record<string, JSONValue> | null> = EYE_LAYERS.map(() => null);
  Object.entries(texEnvs).forEach(([propName, raw]) => {
    const texEnv = raw as Record<string, JSONValue> | undefined;
    const lower = propName.toLowerCase();
    if (!texEnv || lower.includes("backup") || lower.includes("mask")) return;
    if (!isValidPathId((texEnv.m_Texture as Record<string, JSONValue> | undefined)?.path_id as string | undefined)) return;
    const rank = EYE_LAYERS.findIndex((word) => lower.includes(word));
    if (rank < 0 || slots[rank]) return;
    if (EYE_ONLY_LAYERS.includes(EYE_LAYERS[rank]) && !lower.includes("eye")) return;
    if (disabled(EYE_LAYERS[rank])) return;
    slots[rank] = texEnv;
  });
  return slots.filter((s): s is Record<string, JSONValue> => !!s);
};

export function resolveRendererTextures(
  objects: UnityObject[],
  lookup: {
    gameObjects: Map<string, UnityObject>;
    transformsByGo: Map<string, UnityObject>;
    meshes: Map<string, MeshMeta[]>;
    textures: Map<string, TextureMeta>;
    materials: Map<string, UnityObject>;
    renderersByGo: Map<string, UnityObject>;
    filtersByGo: Map<string, UnityObject>;
    texturesByFile?: Map<string, Map<string, TextureMeta>>;
    materialsByFile?: Map<string, Map<string, UnityObject>>;
    meshesByFile?: Map<string, Map<string, MeshMeta[]>>;
    externalRefs?: ExternalRefIndex;
    shaders?: Map<string, UnityObject>;
    shadersByFile?: Map<string, Map<string, UnityObject>>;
  },
) {
  const resolveRef = <T>(
    ptr: Record<string, JSONValue> | undefined | null,
    owner: Record<string, JSONValue> | undefined | null,
    byFile: Map<string, Map<string, T>> | undefined,
    global: Map<string, T>,
  ): T | null => {
    return resolvePointer(lookup.externalRefs, ptr, owner, byFile, global);
  };
  const fallbackAssignments: Array<{
    renderer: Record<string, JSONValue>;
    textureId: string;
    materialAsset: string | null;
  }> = [];
  objects.forEach((obj) => {
    const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as Record<string, JSONValue> | undefined;
    if (!renderer) return;
    const goIdStr = String((renderer.m_GameObject as Record<string, JSONValue> | undefined)?.path_id || "");
    const filter = lookup.filtersByGo.get(goIdStr);
    const filterMesh = filter?.m_Mesh as Record<string, JSONValue> | undefined;
    const rendererMeshId = String(renderer.mesh_path_id || "");
    const meshPtr: Record<string, JSONValue> = rendererMeshId
      ? { path_id: rendererMeshId, file_id: Number(renderer.mesh_file_id ?? 0) }
      : filterMesh || {};
    const meshOwner = rendererMeshId ? renderer : filter || renderer;
    if (!renderer.mesh) {
      const meshCandidates = resolveRef<MeshMeta[]>(
        meshPtr,
        meshOwner,
        lookup.meshesByFile,
        lookup.meshes as Map<string, MeshMeta[]>,
      );
      renderer.mesh = pickBestMesh(meshCandidates) as never as JSONValue;
    }
    const rendererMaterials = (renderer.m_Materials || []) as Array<Record<string, JSONValue>>;
    renderer.textures = rendererMaterials.map((matPtr) => {
      const material = resolveRef<UnityObject>(
        matPtr,
        renderer,
        lookup.materialsByFile,
        lookup.materials,
      );
      if (material) {
        let texEnvs: Record<string, JSONValue> | Array<Record<string, JSONValue>> | null =
          (material.m_SavedProperties as Record<string, JSONValue> | undefined)?.m_TexEnvs as Record<string, JSONValue> | Array<Record<string, JSONValue>> | null || null;
        if (!texEnvs) return null;
        if (Array.isArray(texEnvs)) {
          texEnvs = readPairs(texEnvs);
        }
        const propNames = [
          "_MainTex",
          "_BaseMap",
          "_BaseColorMap",
          "_Tex",
          "_MainTexture",
          "_MainTexture2D",
          "_BaseTexture",
          "_Diffuse",
          "_DiffuseMap",
          "_IrisTex",
          ...(isStockingOn(readMaterialFloats(material as Record<string, JSONValue>)) ? ["_StockingMap"] : []),
        ];
        let bestTexEnv: Record<string, JSONValue> | null = null;
        for (const propName of propNames) {
          const texEnv = (texEnvs as Record<string, JSONValue>)[propName] as Record<string, JSONValue> | undefined;
          if (texEnv && isValidPathId((texEnv.m_Texture as Record<string, JSONValue> | undefined)?.path_id as string | undefined)) {
            bestTexEnv = texEnv;
            break;
          }
        }
        const layerEnvs = bestTexEnv
          ? []
          : findEyeLayerEnvs(
              texEnvs as Record<string, JSONValue>,
              readMaterialFloats(material as Record<string, JSONValue>),
            );
        if (layerEnvs.length > 1) bestTexEnv = layerEnvs[0];
        if (!bestTexEnv) {
          const entries: Array<[string, JSONValue]> = Object.entries(texEnvs as Record<string, JSONValue>);
          for (const [propName, rawTexEnv] of entries) {
            const texEnv = rawTexEnv as Record<string, JSONValue> | undefined;
            if (texEnv && isValidPathId((texEnv.m_Texture as Record<string, JSONValue> | undefined)?.path_id as string | undefined)) {
              const lowerName = propName.toLowerCase();
              if (
                lowerName.includes("iris") ||
                lowerName.includes("eye") ||
                lowerName.includes("albedo") ||
                lowerName.includes("diff") ||
                lowerName.includes("color")
              ) {
                bestTexEnv = texEnv;
                break;
              }
              if (
                !bestTexEnv &&
                !lowerName.includes("mask") &&
                !lowerName.includes("dissolve") &&
                !lowerName.includes("bump") &&
                !lowerName.includes("normal") &&
                !lowerName.includes("spec") &&
                !lowerName.includes("emission") &&
                !lowerName.includes("occlusion") &&
                !lowerName.includes("metallic") &&
                !lowerName.includes("cube")
              ) {
                bestTexEnv = texEnv;
              }
            }
          }
        }
        const shader = lookup.shaders
          ? resolveRef<UnityObject>(
              material.m_Shader as Record<string, JSONValue> | undefined,
              material,
              lookup.shadersByFile,
              lookup.shaders,
            )
          : null;
        const { tints, onlyGlows = false, tiled, doublesBase = false } = (shader ?? {}) as unknown as { tints?: Tint[] | null; onlyGlows?: boolean; tiled?: string[]; doublesBase?: boolean };
        const part = bestTexEnv ? null : ((renderer.partTexture ?? null) as unknown as PartTexture | null);
        if (bestTexEnv || part || tints?.length || onlyGlows) {
          const texTexture = bestTexEnv?.m_Texture as Record<string, JSONValue> | undefined;
          const tex = bestTexEnv
            ? resolveRef<TextureMeta>(
                texTexture,
                material,
                lookup.texturesByFile,
                lookup.textures,
              )
            : part?.texture ?? null;
          if (tex || !bestTexEnv) {
            const resolveEnv = (texEnv: Record<string, JSONValue> | undefined) =>
              texEnv
                ? resolveRef<TextureMeta>(
                    texEnv.m_Texture as Record<string, JSONValue> | undefined,
                    material,
                    lookup.texturesByFile,
                    lookup.textures,
                  )
                : null;
            const unity = readUnityMaterialInfo(
              material as unknown as Record<string, JSONValue>,
              texEnvs as Record<string, JSONValue>,
              resolveEnv,
              (shader ?? {}) as ShaderTraits,
            );
            const tint = readTint(tints, unity.colors);
            if (tint) unity.colors[tint.name] = fromNeutral(unity.colors[tint.name], tint);
            unity.lil = readLilMaterial(unity, Number(material.m_CustomRenderQueue ?? UNITY_RENDER_QUEUE_FROM_SHADER), texEnvs as Record<string, JSONValue>, resolveEnv);
            const layers =
              layerEnvs.length > 1
                ? layerEnvs
                    .map((env) =>
                      resolveRef<TextureMeta>(
                        env.m_Texture as Record<string, JSONValue> | undefined,
                        material,
                        lookup.texturesByFile,
                        lookup.textures,
                      ),
                    )
                    .filter((t): t is TextureMeta => !!t)
                : [];
            const baseTexture = Object.entries(texEnvs as Record<string, JSONValue>).find(([, env]) => env === bestTexEnv)?.[0] ?? "";
            return {
              texture: tex,
              baseTexture,
              tint,
              ...(layers.length > 1 ? { layers } : {}),
              scale: bestTexEnv?.m_Scale || part?.scale || { x: 1.0, y: 1.0 },
              offset: bestTexEnv?.m_Offset || part?.offset || { x: 0.0, y: 0.0 },
              ...readTiling(tiled, baseTexture, unity.colors),
              transparent: isMaterialTransparent(material, shader),
              doublesBase,
              layer: readSurfaceLayer(material, shader),
              softBlend: readSoftBlend(material, shader),
              blend: readBlend(shader, readMaterialFloats(material as Record<string, JSONValue>), Number(material.m_CustomRenderQueue ?? UNITY_RENDER_QUEUE_FROM_SHADER) !== UNITY_RENDER_QUEUE_FROM_SHADER),
              materialId: String(material.path_id || ""),
              unity: unity as never as JSONValue,
            };
          }
        }
      }
      return null;
    }) as never as JSONValue;
    const rendererTextures = renderer.textures as unknown as Array<{ texture: TextureMeta; scale: { x: number; y: number }; offset: { x: number; y: number } } | null> | undefined;
    const texturePathIds = renderer.texture_path_ids as string[] | undefined;
    if (
      (!rendererTextures || rendererTextures.every((t) => t === null)) &&
      texturePathIds && texturePathIds.length > 0
    ) {
      renderer.textures = texturePathIds.map((texId) => {
        const texIdStr = String(texId);
        const tex = resolveRef<TextureMeta>(
          { path_id: texIdStr },
          renderer,
          lookup.texturesByFile,
          lookup.textures,
        );
        return tex
          ? {
              texture: tex,
              scale: { x: 1.0, y: 1.0 },
              offset: { x: 0.0, y: 0.0 },
            }
          : null;
      }) as never as JSONValue;
    }
    const go = lookup.gameObjects.get(goIdStr);
    const finalTextures = renderer.textures as unknown as Array<{ texture: TextureMeta; scale: { x: number; y: number }; offset: { x: number; y: number } } | null> | undefined;
    if (!finalTextures || finalTextures.every((t) => t === null)) {
      const fileName = (String(renderer.sourceFileName || "").split("/").pop() ?? "").toLowerCase();
      const searchNames = [
        String(renderer.name || "").toLowerCase(),
        String(go?.name || "").toLowerCase(),
        String((renderer.mesh as Record<string, JSONValue> | undefined)?.name || "").toLowerCase(),
        fileName,
      ].filter((n) => n.length > 0);
      const rendererCategory = (() => {
        const names = [
          String(renderer.name || "").toLowerCase(),
          String(go?.name || "").toLowerCase(),
          String((renderer.mesh as Record<string, JSONValue> | undefined)?.name || "").toLowerCase(),
        ];
        for (const n of names) {
          if (n.includes("weapon") || n.includes("wpn")) return "weapon";
          if (n.includes("body")) return "body";
          if (
            n.includes("head") ||
            n.includes("face") ||
            n.includes("eye") ||
            n.includes("mouth") ||
            n.includes("hair")
          )
            return "head_parts";
        }
        return "other";
      })();
      let bestTex: TextureMeta | null = null;
      let maxScore = 0;
      const rendererFile = String(renderer.sourceFileName || "");
      const preferOnTie = (candidate: TextureMeta) => {
        if (!bestTex) return true;
        return String(candidate.path_id) < String(bestTex.path_id);
      };
      lookup.textures.forEach((tex: TextureMeta) => {
        const texName = String(tex?.name || tex?.m_Name || "").toLowerCase();
        if (!texName || tex.path_id === undefined || tex.path_id === null) return;
        const texCategory = (() => {
          if (texName.includes("weapon") || texName.includes("wpn"))
            return "weapon";
          if (texName.includes("body")) return "body";
          if (
            texName.includes("head") ||
            texName.includes("face") ||
            texName.includes("eye") ||
            texName.includes("mouth") ||
            texName.includes("hair")
          )
            return "head_parts";
          return "other";
        })();
        if (
          rendererCategory !== "other" &&
          texCategory !== "other" &&
          rendererCategory !== texCategory
        ) {
          return;
        }
        for (const sName of searchNames) {
          const idMatch =
            sName.match(/[a-z]{2,8}_?\d{4,8}(_\d{2,4})?/) ||
            sName.match(/[a-z]{2,8}_?\d{4,8}/);
          const id = idMatch
            ? idMatch[0]
            : sName.replace(/^(pfb|tex|mdl|mat)_/, "");
          if (texName.includes(id) || id.includes(texName)) {
            let score = id === texName ? 100 : 50;
            for (const sn of searchNames) {
              if (sn === fileName) continue;
              const part = sn.replace(/^m_/, "");
              if (part.length > 2 && texName.includes(part)) {
                score += 40;
                break;
              }
            }
            if (rendererFile && String(tex.sourceFileName || "") === rendererFile) {
              score += 10;
            }
            if (score > maxScore || (score === maxScore && preferOnTie(tex))) {
              maxScore = score;
              bestTex = tex;
            }
          }
        }
      });
      if (bestTex) {
        renderer.textures = [
          {
            texture: bestTex,
            scale: { x: 1.0, y: 1.0 },
            offset: { x: 0.0, y: 0.0 },
            isFallback: true,
          },
        ] as never as JSONValue;
        const matPtr = rendererMaterials[0];
        fallbackAssignments.push({
          renderer,
          textureId: String((bestTex as TextureMeta).path_id),
          materialAsset: matPtr
            ? lookup.externalRefs?.assetName(
                rendererFile,
                getRawPathId(renderer),
                getPointerFileId(matPtr),
              ) ?? null
            : null,
        });
      }
    }
  });
  dropForeignFallbackTextures(fallbackAssignments);
}

function dropForeignFallbackTextures(
  assignments: Array<{
    renderer: Record<string, JSONValue>;
    textureId: string;
    materialAsset: string | null;
  }>,
) {
  const byTexture = new Map<string, typeof assignments>();
  for (const a of assignments) {
    if (!a.materialAsset) continue;
    const list = byTexture.get(a.textureId) || [];
    list.push(a);
    byTexture.set(a.textureId, list);
  }
  byTexture.forEach((list) => {
    const weightByAsset = new Map<string, number>();
    for (const a of list) {
      const mesh = a.renderer.mesh as unknown as MeshMeta | undefined;
      const weight = mesh?.m_VertexCount || 0;
      weightByAsset.set(
        a.materialAsset!,
        (weightByAsset.get(a.materialAsset!) || 0) + weight,
      );
    }
    if (weightByAsset.size < 2) return;
    let ownerAsset = "";
    let maxWeight = -1;
    weightByAsset.forEach((weight, asset) => {
      if (weight > maxWeight) {
        maxWeight = weight;
        ownerAsset = asset;
      }
    });
    for (const a of list) {
      if (a.materialAsset !== ownerAsset) a.renderer.textures = [];
    }
  });
}
