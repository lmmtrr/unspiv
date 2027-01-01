import { Bone } from "@babylonjs/core/Bones/bone";
import { Scene } from "@babylonjs/core/scene";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Matrix, Vector3, Quaternion } from "@babylonjs/core/Maths/math.vector";
import { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { state } from "../../state";
import { createSpringBoneSystem, setupSpringBones } from "../../physics_system";
import { createConstraints } from "../../constraints";
import { Lightmaps, placementKey } from "../../lightmap";
import { collectSprites, createSpriteLayers } from "../../sprites";
import { combineSystems, setupDynamicBones } from "../../dynamic_bone";
import { setupSwingBones } from "../../swing";
import { setupSpringManagers } from "../../spring_manager";
import { createClothSystem } from "../../cloth_system";
import { clothedMeshIds, setupMagicaBones, setupMagicaMeshes } from "../../magica_cloth";
import { setupUnityCloths } from "../../unity_cloth";
import { computeCRC32, computeJoinedCRC32, createSorter, normalizeHash, utf8Bytes } from "../../utils";
import { updateProgress } from "../../progress";
import type {
  MeshMeta,
  TextureMeta,
  UnityObject,
  JSONValue,
  LoadedFile,
} from "../../types";
import { bonesInMeshOrder, hasNoOwnBones, linkUnsetMaterials, linkUnsetMeshes } from "../../mesh_links";
import { hiddenDefaultParts } from "../../part_sets";
import { processOrphanedMeshes } from "../../orphan_resolver";
import { linkPartTextures } from "../../part_textures";
import { resolveRendererTextures, isValidPathId } from "../../texture_resolver";
import { instantiateMesh, meshInstanceKey, getRelativeMatrix, prefetchMeshData } from "../../mesh_builder";
import { findRoot, computeGenericPartAttachments, dropUndrawnRootPoses } from "../../bone_system";
import {
  buildExternalRefIndex,
  type ExternalRefIndex,
  resolvePointer,
} from "../../external_refs";
import { normalizeLoadedFileIds, getRawPathId } from "../../id_space";
import type { EngineScene } from "../asset_engine";
type Lookup = {
  gameObjects: Map<string, Record<string, JSONValue>>;
  transforms: Map<string, Record<string, JSONValue>>;
  transformsByGo: Map<string, Record<string, JSONValue>>;
  meshes: Map<string, MeshMeta[]>;
  textures: Map<string, TextureMeta>;
  materials: Map<string, Record<string, JSONValue>>;
  shaders: Map<string, Record<string, JSONValue>>;
  filtersByGo: Map<string, Record<string, JSONValue>>;
  texturesByFile: Map<string, Map<string, TextureMeta>>;
  materialsByFile: Map<string, Map<string, Record<string, JSONValue>>>;
  shadersByFile: Map<string, Map<string, Record<string, JSONValue>>>;
  meshesByFile: Map<string, Map<string, MeshMeta[]>>;
  externalRefs: ExternalRefIndex;
  animationClips: Array<{ name: string; clipData: Record<string, JSONValue> }>;
};
type CustomSkin = {
  bindPoses: number[][];
  skin: Uint32Array;
  shapeNames: string[];
  shapeCounts: number[];
  shapeVertices: Float32Array;
  weightFields?: number[];
};
type RendererRecord = {
  m_GameObject?: { path_id?: string };
  mesh?: MeshMeta | null;
  mesh_path_id?: string;
  m_Materials?: JSONValue[];
  textures?: JSONValue[];
  texture_path_ids?: Array<string>;
  name?: string;
  sourceFileName?: string;
  path_id?: string;
  useDualQuaternionSkinning?: boolean;
  m_Enabled?: boolean;
  excluded?: boolean;
  variantId?: string;
};

export class UnitySceneBuilder {
  private files: LoadedFile[] = [];
  constructor(private scene: Scene) {}

  public async build(
    files: LoadedFile[],
    engine: string,
  ): Promise<EngineScene> {
    this.files = files;
    const objects = this.aggregateObjectsAndHashes();
    const lookup = this.classifyObjects(objects);
    let linkIndex: Map<string, Map<string, string>> | null = null;
    linkUnsetMeshes(objects, lookup.gameObjects as never, lookup.meshes, (bones, hashes) => {
      linkIndex ??= this.indexTransformPathHashes(lookup);
      const own = new Set(bones);
      return [...linkIndex.values()].some((index) => hashes.every((h) => own.has(index.get(normalizeHash(h)) ?? "")));
    });
    const refs = lookup.externalRefs;
    linkUnsetMaterials(
      objects,
      (smr) => String(resolvePointer(refs, { path_id: smr.mesh_path_id, file_id: smr.linkedByName ? 0 : (smr.mesh_file_id ?? 0) }, smr, lookup.meshesByFile, lookup.meshes)?.[0]?.path_id ?? ""),
      (pointer, smr) => String(resolvePointer(refs, pointer, smr, lookup.materialsByFile, lookup.materials)?.path_id ?? ""),
    );
    this.attachParts(objects, lookup);
    this.enableFullyDisabledFiles(objects);
    this.applyGameObjectActiveState(objects, lookup);
    this.applyLODGroups(objects, lookup);
    this.hideDuplicatePrefabs(objects, lookup);
    const meshSourceFiles = new Set<string>();
    this.files.forEach((f) => {
      const hasMesh = f.objects.some((obj) => {
        if (!obj) return false;
        const type = Object.keys(obj)[0];
        return (
          type === "SkinnedMeshRenderer" ||
          type === "MeshRenderer" ||
          type === "Mesh" ||
          type === "MeshFilter" ||
          type === "SpriteRenderer"
        );
      });
      if (hasMesh && f.name) meshSourceFiles.add(f.name);
    });
    const pathHashIndex = this.indexTransformPathHashes(lookup);
    this.alignTwistBones(lookup);
    const transformNodes = this.createTransformNodes(lookup, meshSourceFiles);
    const sceneRoot = new TransformNode("sceneRoot", this.scene);
    this.setupTransformHierarchy(lookup, transformNodes, sceneRoot);
    const rootCounts = new Map<string, number>();
    lookup.transforms.forEach((t, pathIdStr) => {
      const rootId = findRoot(pathIdStr, lookup.transforms);
      rootCounts.set(rootId, (rootCounts.get(rootId) || 0) + 1);
    });
    let mainRigRootId = "";
    let maxCount = 0;
    rootCounts.forEach((count, rootId) => {
      if (count > maxCount) {
        maxCount = count;
        mainRigRootId = rootId;
      }
    });
    if (mainRigRootId) {
      const mainRigTransformsByName = new Map<string, string>();
      lookup.transforms.forEach((t, pathIdStr) => {
        const rootId = findRoot(pathIdStr, lookup.transforms);
        if (rootId === mainRigRootId) {
          const node = transformNodes.get(pathIdStr);
          if (node) {
            mainRigTransformsByName.set(node.name, pathIdStr);
          }
        }
      });
      objects.forEach((obj) => {
        const smr = obj?.SkinnedMeshRenderer as
          | Record<string, JSONValue>
          | undefined;
        if (smr && smr.bone_path_ids && Array.isArray(smr.bone_path_ids)) {
          const meshName = String(smr.name || "").toLowerCase();
          const firstBoneIdStr = String(smr.bone_path_ids[0] || "");
          const originalRootId = findRoot(firstBoneIdStr, lookup.transforms);
          const rootNode = transformNodes.get(originalRootId);
          const rootName = String(rootNode?.name || "").toLowerCase();
          const isModular =
            meshName.includes("face") ||
            meshName.includes("hair") ||
            meshName.includes("tiara") ||
            meshName.includes("accessory") ||
            meshName.includes("acc") ||
            meshName.includes("connect") ||
            meshName.includes("head") ||
            rootName.includes("face") ||
            rootName.includes("hair") ||
            rootName.includes("tiara") ||
            rootName.includes("accessory") ||
            rootName.includes("acc") ||
            rootName.includes("connect") ||
            rootName.includes("head");
          if (isModular) {
            let remapped = false;
            smr.bone_path_ids = smr.bone_path_ids.map((boneId) => {
              const boneIdStr = String(boneId);
              const node = transformNodes.get(boneIdStr);
              if (node) {
                const name = node.name;
                const boneRootId = findRoot(boneIdStr, lookup.transforms);
                if (boneRootId !== mainRigRootId) {
                  const matchingMainBoneId = mainRigTransformsByName.get(name);
                  if (matchingMainBoneId) {
                    remapped = true;
                    return matchingMainBoneId;
                  }
                }
              }
              return boneIdStr;
            });
            if (remapped || originalRootId !== mainRigRootId) {
              smr.skipBindPoseCorrection = true;
            }
          }
        }
      });
    }
    processOrphanedMeshes(objects, lookup as never);
    linkPartTextures(objects, lookup);
    resolveRendererTextures(objects, lookup as never);
    this.applyCustomSkins(objects);
    this.bindBonesByNameHash(objects, lookup, pathHashIndex);
    const { uniqueRenderers, meshBestRendererMap } =
      this.identifyUniqueRenderers(objects, lookup);
    const skeletons = new Map<
      string,
      {
        skeleton: Skeleton;
        boneMap: Map<string, Bone>;
        hierarchyRootId: string;
      }
    >();
    const allUsedBones = new Set<string>();
    objects.forEach((obj) => {
      const smr = obj?.SkinnedMeshRenderer as
        | Record<string, JSONValue>
        | undefined;
      if (smr) {
        const bonePathIds = smr.bone_path_ids as JSONValue[] | undefined;
        if (bonePathIds) {
          bonePathIds.forEach((id: unknown) => {
            if (id !== undefined && id !== null) {
              allUsedBones.add(String(id));
            }
          });
        }
      }
    });
    const transformChildrenMap = new Map<string, Set<string>>();
    lookup.transforms.forEach((t) => {
      const fatherObj = t.m_Father as Record<string, JSONValue> | undefined;
      const fatherId = fatherObj
        ? fatherObj.path_id || fatherObj.m_PathID || null
        : null;
      if (fatherId !== undefined && fatherId !== null) {
        const fatherIdStr = String(fatherId);
        if (fatherIdStr !== "0" && fatherIdStr !== "") {
          const currentId = String(t.path_id || "");
          if (!transformChildrenMap.has(fatherIdStr))
            transformChildrenMap.set(fatherIdStr, new Set());
          transformChildrenMap.get(fatherIdStr)!.add(currentId);
        }
      }
    });
    const clothed = clothedMeshIds(objects);
    uniqueRenderers.forEach((renderer) => {
      const isClothed = clothed.gameObjects.has(String(renderer.m_GameObject?.path_id || "")) || clothed.renderers.has(String(renderer.path_id || ""));
      if (isClothed) (renderer as Record<string, JSONValue>).isClothed = true;
    });
    const createdMeshes = await this.instantiateBabylonMeshes(
      uniqueRenderers,
      lookup,
      transformNodes,
      transformChildrenMap,
      skeletons,
      allUsedBones,
      meshBestRendererMap,
      sceneRoot,
    );
    dropUndrawnRootPoses(createdMeshes, transformNodes);
    lookup.animationClips.sort(createSorter((a) => a.name));
    const mainFiles = new Set(state.loadedFiles.filter((f, i) => (i === 0 || f.part) && f.name).map((f) => f.name!));
    const spriteRenderers = collectSprites(objects, mainFiles);
    resolveRendererTextures(spriteRenderers.map((renderer) => ({ MeshRenderer: renderer }) as never as UnityObject), lookup as never);
    const sprites = await createSpriteLayers(spriteRenderers, objects, lookup, transformNodes, this.scene);
    const meshes = [...createdMeshes, ...sprites.map(({ mesh }) => mesh)];
    const rig = { objects, meshes: createdMeshes, transformNodes, transformsByGo: lookup.transformsByGo };
    return {
      meshes,
      sprites,
      skeletons: [...skeletons.values()].map((data) => data.skeleton),
      partAttachments: computeGenericPartAttachments(skeletons),
      animationClips: lookup.animationClips.map((clip) => ({
        name: clip.name,
        engine,
        clipData: clip.clipData as UnityObject,
      })),
      constraints: createConstraints(objects, transformNodes, lookup.transformsByGo),
      createDynamicBones: () =>
        combineSystems([
          createSpringBoneSystem(setupSpringBones(objects, transformNodes, skeletons as never, lookup.transformsByGo as never)),
          setupDynamicBones(objects, transformNodes, lookup.transforms, lookup.transformsByGo),
          setupSwingBones(objects, transformNodes, lookup.transformsByGo),
          setupSpringManagers(objects, transformNodes, lookup.transformsByGo),
          createClothSystem(setupMagicaBones(rig)),
        ]),
      createCloths: () => createClothSystem([...setupUnityCloths(rig), ...setupMagicaMeshes(rig)]),
    };
  }

  private aggregateObjectsAndHashes(): UnityObject[] {
    normalizeLoadedFileIds(this.files);
    const objects: UnityObject[] = [];
    this.files.forEach((f) => {
      f.objects.forEach((obj) => {
        if (!obj) return;
        const type = Object.keys(obj)[0];
        const actualObj = obj[type] as Record<string, JSONValue> | undefined;
        if (actualObj) {
          actualObj.sourceFileName = f.name;
          actualObj.sourceFileIndex = f.fileIndex;
        }
      });
      objects.push(...f.objects);
      if (f.hash instanceof Map) {
        f.hash.forEach((v, k) => state.allObjectHash.set(normalizeHash(k), v));
      } else if (f.hash) {
        Object.entries(f.hash).forEach(([k, v]) =>
          state.allObjectHash.set(normalizeHash(k), v as string),
        );
      }
    });
    objects.forEach((obj) => {
      const go = obj?.GameObject as Record<string, JSONValue> | undefined;
      if (go && go.name) {
        const hash = computeCRC32(String(go.name));
        const norm = normalizeHash(hash);
        if (!state.allObjectHash.has(norm)) {
          state.allObjectHash.set(norm, String(go.name));
        }
      }
    });
    state.allObjects = objects;
    return objects;
  }

  private indexTransformPathHashes(lookup: Lookup): Map<string, Map<string, string>> {
    const paths = new Map<string, { root: string; parts: Uint8Array[] }>();
    const resolvePath = (id: string, visiting: Set<string>): { root: string; parts: Uint8Array[] } => {
      const cached = paths.get(id);
      if (cached) return cached;
      visiting.add(id);
      const t = lookup.transforms.get(id)!;
      const father = t.m_Father as Record<string, JSONValue> | undefined;
      const fatherId = String(father?.path_id || father?.m_PathID || "0");
      const goId = String((t.m_GameObject as Record<string, JSONValue> | undefined)?.path_id || "");
      const name = utf8Bytes(String(lookup.gameObjects.get(goId)?.name || ""));
      const parent =
        fatherId !== "0" && lookup.transforms.has(fatherId) && !visiting.has(fatherId)
          ? resolvePath(fatherId, visiting)
          : null;
      const result = parent
        ? { root: parent.root, parts: [...parent.parts, name] }
        : { root: id, parts: [name] };
      paths.set(id, result);
      return result;
    };
    const indexByRoot = new Map<string, Map<string, string>>();
    lookup.transforms.forEach((_, id) => {
      const { root, parts } = resolvePath(id, new Set());
      let index = indexByRoot.get(root);
      if (!index) {
        index = new Map<string, string>();
        indexByRoot.set(root, index);
      }
      for (let i = 0; i < parts.length; i++) {
        const key = normalizeHash(computeJoinedCRC32(parts, i));
        if (!index.has(key)) index.set(key, id);
      }
    });
    return indexByRoot;
  }

  private bindBonesByNameHash(
    objects: UnityObject[],
    lookup: Lookup,
    indexByRoot: Map<string, Map<string, string>>,
  ): void {
    objects.forEach((obj) => {
      const smr = obj?.SkinnedMeshRenderer as Record<string, JSONValue> | undefined;
      const mesh = smr?.mesh as MeshMeta | null | undefined;
      const hashes = mesh?.m_BoneNameHashes;
      if (!smr || !mesh || !mesh.m_BindPose || !Array.isArray(hashes) || hashes.length === 0) return;
      const current = Array.isArray(smr.bone_path_ids)
        ? (smr.bone_path_ids as JSONValue[]).map((id) => String(id ?? ""))
        : [];
      const isResolved = (id: string | undefined) => !!id && id !== "0" && lookup.transforms.has(id);
      const poses = mesh.m_BindPose.length;
      if (current.length === poses && current.every(isResolved)) {
        if (!smr.linkedByName) return;
        for (const index of indexByRoot.values()) {
          const ordered = bonesInMeshOrder(current, hashes, (h) => index.get(normalizeHash(h)));
          if (!ordered) continue;
          const fileIds = Array.isArray(smr.bone_file_ids) ? smr.bone_file_ids : [];
          smr.bone_file_ids = ordered.map((id) => fileIds[current.indexOf(id)] ?? 0);
          smr.bone_path_ids = ordered;
          return;
        }
        return;
      }
      if (hashes.length !== poses) return;
      for (const index of indexByRoot.values()) {
        const mapped = hashes.map((h) => index.get(normalizeHash(h)) || "");
        if (!mapped.every(Boolean)) continue;
        smr.bone_path_ids = mapped;
        smr.bone_file_ids = mapped.map(() => 0);
        return;
      }
    });
  }

  private applyLODGroups(objects: UnityObject[], lookup: Lookup): void {
    const lod0 = new Set<string>();
    const lowerLods = new Set<string>();
    objects.forEach((obj) => {
      const group = obj?.LODGroup as Record<string, JSONValue> | undefined;
      if (!group || !Array.isArray(group.m_LODs)) return;
      (group.m_LODs as JSONValue[]).forEach((levelValue, levelIndex) => {
        const level = levelValue as Record<string, JSONValue> | null;
        const renderers = level?.renderers;
        if (!Array.isArray(renderers)) return;
        (renderers as JSONValue[]).forEach((entryValue) => {
          const entry = entryValue as Record<string, JSONValue> | null;
          const ref = entry?.renderer as Record<string, JSONValue> | undefined;
          const refId = ref ? String(ref.path_id || ref.m_PathID || "") : "";
          if (!refId || refId === "0") return;
          if (levelIndex === 0) lod0.add(refId);
          else lowerLods.add(refId);
        });
      });
    });
    const namedGroups = new Map<
      string,
      Array<{ renderer: Record<string, JSONValue>; rank: number }>
    >();
    objects.forEach((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as
        | Record<string, JSONValue>
        | undefined;
      if (!renderer) return;
      const rendererId = String(renderer.path_id || "");
      if (!rendererId) return;
      if (lowerLods.has(rendererId) && !lod0.has(rendererId)) {
        renderer.m_Enabled = false;
        return;
      }
      if (lod0.has(rendererId)) return;
      const goId = String(
        (renderer.m_GameObject as Record<string, JSONValue> | undefined)
          ?.path_id || "",
      );
      const goName = String(lookup.gameObjects.get(goId)?.name || "");
      const match = /^(.*)_lod(m?)(\d+)(_.*)?$/i.exec(goName);
      if (!match) return;
      const father = lookup.transformsByGo.get(goId)?.m_Father as
        | Record<string, JSONValue>
        | undefined;
      const fatherId = String(father?.path_id || father?.m_PathID || "0");
      const key = `${renderer.sourceFileName || "default"}/${fatherId}/${match[1].toLowerCase()}/${(match[4] ?? "").toLowerCase()}`;
      const rank = (match[2] ? 1000 : 0) + Number(match[3]);
      if (!namedGroups.has(key)) namedGroups.set(key, []);
      namedGroups.get(key)!.push({ renderer, rank });
    });
    namedGroups.forEach((entries) => {
      if (entries.length < 2) return;
      const best = Math.min(...entries.map((e) => e.rank));
      entries.forEach((e) => {
        if (e.rank !== best) e.renderer.m_Enabled = false;
      });
    });
  }

  private attachParts(objects: UnityObject[], lookup: Lookup): void {
    const host = state.loadedFiles[0]?.name;
    const parts = new Set(state.loadedFiles.filter((f) => f.part && f.name).map((f) => f.name!));
    if (!host || parts.size === 0) return;
    const idOf = (ref: JSONValue | undefined): string => {
      const r = ref as Record<string, JSONValue> | undefined;
      return r ? String(r.path_id || r.m_PathID || "0") : "0";
    };
    const nameOf = (t: Record<string, JSONValue>) => String(lookup.gameObjects.get(idOf(t.m_GameObject))?.name || "");
    const hostBones = new Map<string, Record<string, JSONValue>>();
    lookup.transforms.forEach((t) => {
      if (t.sourceFileName !== host) return;
      const name = nameOf(t);
      if (!hostBones.has(name)) hostBones.set(name, t);
    });
    const pointer = (id: string): JSONValue => ({ file_id: 0, m_FileID: 0, m_PathID: id, path_id: id });
    const reparent = (t: Record<string, JSONValue>, father: Record<string, JSONValue>, target: Record<string, JSONValue>) => {
      const id = String(t.path_id);
      father.m_Children = ((father.m_Children ?? []) as JSONValue[]).filter((c) => idOf(c) !== id);
      target.m_Children = [...((target.m_Children ?? []) as JSONValue[]), pointer(id)];
      t.m_Father = pointer(String(target.path_id));
    };
    const attached = new Set<string>();
    lookup.transforms.forEach((t) => {
      const file = String(t.sourceFileName || "");
      if (!parts.has(file)) return;
      const father = lookup.transforms.get(idOf(t.m_Father));
      if (!father || idOf(father.m_Father) !== "0") return;
      const name = nameOf(t);
      let target: Record<string, JSONValue> | undefined;
      for (let cut = name.lastIndexOf("_"); cut > 0 && !target; cut = name.lastIndexOf("_", cut - 1)) {
        target = hostBones.get(name.slice(0, cut));
      }
      if (!target) return;
      reparent(t, father, target);
      attached.add(file);
    });
    const rest = new Map<Record<string, JSONValue>, Matrix>();
    const restOf = (t: Record<string, JSONValue>, depth = 0): Matrix => {
      const cached = rest.get(t);
      if (cached) return cached;
      const p = (t.m_LocalPosition ?? {}) as Record<string, number>;
      const r = (t.m_LocalRotation ?? {}) as Record<string, number>;
      const s = (t.m_LocalScale ?? {}) as Record<string, number>;
      const local = Matrix.Compose(
        new Vector3(s.x ?? 1, s.y ?? 1, s.z ?? 1),
        new Quaternion(r.x ?? 0, r.y ?? 0, r.z ?? 0, r.w ?? 1),
        new Vector3(p.x ?? 0, p.y ?? 0, p.z ?? 0),
      );
      const father = lookup.transforms.get(idOf(t.m_Father));
      const world = father && father !== t && depth < 256 ? local.multiply(restOf(father, depth + 1)) : local;
      rest.set(t, world);
      return world;
    };
    const modelFileIds = new Set(state.loadedFiles.flatMap((f) => (f.modelFileObjects ?? []).map((id) => id + (f.idSuffix ?? ""))));
    const rootOf = (t: Record<string, JSONValue>): Record<string, JSONValue> => {
      let cur = t;
      for (let depth = 0; depth < 256; depth++) {
        const father = lookup.transforms.get(idOf(cur.m_Father));
        if (!father || father === cur) break;
        cur = father;
      }
      return cur;
    };
    const inModelFile = (t: Record<string, JSONValue>): boolean => modelFileIds.has(idOf(rootOf(t).m_GameObject));
    const rigs = new Map<Record<string, JSONValue>, Map<string, Record<string, JSONValue>>>();
    objects.forEach((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as Record<string, JSONValue> | undefined;
      const t = renderer && (lookup.transformsByGo.get(idOf(renderer.m_GameObject)) as Record<string, JSONValue> | undefined);
      if (t && t.sourceFileName === host && !inModelFile(t)) rigs.set(rootOf(t), new Map());
    });
    lookup.transforms.forEach((t) => {
      if (t.sourceFileName !== host || inModelFile(t)) return;
      const root = rootOf(t);
      if (!rigs.has(root)) rigs.set(root, new Map());
      const bones = rigs.get(root)!;
      const name = nameOf(t);
      if (!bones.has(name)) bones.set(name, t);
    });
    const sortedRigs = [...rigs].sort(createSorter(([root]) => `0${nameOf(root)}`));
    const prefixOf = (name: string) => name.slice(0, Math.max(name.lastIndexOf("_"), 0)).toLowerCase();
    const rigsFor = (t: Record<string, JSONValue>) => {
      const prefix = prefixOf(nameOf(rootOf(t)));
      return [...sortedRigs.filter(([root]) => prefix !== "" && prefixOf(nameOf(root)) === prefix), ...sortedRigs];
    };
    const mergeTarget = (t: Record<string, JSONValue>): Record<string, JSONValue> | undefined => {
      const name = nameOf(t);
      if (sortedRigs.length === 0) return hostBones.get(name);
      return rigsFor(t).find(([, bones]) => bones.has(name))?.[1].get(name);
    };
    const renderedGos = new Set<string>();
    const simulatedFiles = new Set<string>();
    objects.forEach((obj) => {
      if (!obj) return;
      const type = Object.keys(obj)[0];
      const data = obj[type] as Record<string, JSONValue> | undefined;
      if (type === "SkinnedMeshRenderer" || type === "MeshRenderer") renderedGos.add(idOf(data?.m_GameObject));
      if (/^(MonoBehaviour|DynamicBone|Swing|Spring|Cloth|Magica|\w+Constraint$)/.test(type)) simulatedFiles.add(String(data?.sourceFileName || ""));
    });
    const hasRenderer = (t: Record<string, JSONValue>, depth = 0): boolean =>
      renderedGos.has(idOf(t.m_GameObject)) ||
      (depth < 256 && ((t.m_Children ?? []) as JSONValue[]).some((c) => {
        const child = lookup.transforms.get(idOf(c));
        return !!child && hasRenderer(child, depth + 1);
      }));
    const relativeTo = (t: Record<string, JSONValue>, target: Record<string, JSONValue>) => restOf(t).multiply(Matrix.Invert(restOf(target)));
    const isAtOrigin = (rest: Matrix) => rest.getTranslation().length() < 1e-3;
    const isSameRest = (t: Record<string, JSONValue>, target: Record<string, JSONValue>) =>
      relativeTo(t, target).m.every((v, i) => Math.abs(v - Matrix.IdentityReadOnly.m[i]) < 1e-3);
    const shared = new Map<string, Record<string, JSONValue>>();
    const added = new Map<Record<string, JSONValue>, Map<string, Record<string, JSONValue>>>();
    const isPartBone = (t: Record<string, JSONValue>) => {
      const file = String(t.sourceFileName || "");
      return parts.has(file) && !attached.has(file) && !inModelFile(t);
    };
    const canShare = (t: Record<string, JSONValue>) =>
      isPartBone(t) && idOf(t.m_Father) !== "0" && !renderedGos.has(idOf(t.m_GameObject)) && !simulatedFiles.has(String(t.sourceFileName || ""));
    const sharingRoots = new Set<Record<string, JSONValue>>();
    lookup.transforms.forEach((t, id) => {
      if (!canShare(t)) return;
      const target = mergeTarget(t);
      if (!target || !isSameRest(t, target)) return;
      shared.set(id, target);
      sharingRoots.add(rootOf(t));
    });
    const moves: Array<{ t: Record<string, JSONValue>; father: Record<string, JSONValue>; target: Record<string, JSONValue>; local?: Matrix }> = [];
    lookup.transforms.forEach((t, id) => {
      if (shared.has(id) || !canShare(t) || mergeTarget(t) || !sharingRoots.has(rootOf(t))) return;
      const rigRoot = rigsFor(t)[0]?.[0];
      if (!rigRoot) return;
      if (!added.has(rigRoot)) added.set(rigRoot, new Map());
      const bones = added.get(rigRoot)!;
      const same = bones.get(nameOf(t));
      if (same && isSameRest(t, same)) {
        shared.set(id, same);
        return;
      }
      if (!same) bones.set(nameOf(t), t);
      const father = lookup.transforms.get(idOf(t.m_Father));
      if (father && father !== rigRoot && idOf(father.m_Father) === "0" && !hasRenderer(t)) {
        moves.push({ t, father, target: rigRoot, local: relativeTo(t, rigRoot) });
      }
    });
    lookup.transforms.forEach((t, id) => {
      if (shared.has(id)) return;
      const father = lookup.transforms.get(idOf(t.m_Father));
      const target = father && shared.get(String(father.path_id));
      if (father && target) moves.push({ t, father, target });
    });
    const merges: typeof moves = [];
    lookup.transforms.forEach((t, id) => {
      if (shared.has(id) || !isPartBone(t)) return;
      const father = lookup.transforms.get(idOf(t.m_Father));
      const target = mergeTarget(t);
      if (!father || !target) return;
      const local = relativeTo(t, target);
      if (isAtOrigin(restOf(t)) && !isAtOrigin(restOf(target))) local.setTranslationFromFloats(0, 0, 0);
      merges.push({ t, father, target, local });
    });
    const merged = new Set(merges.map(({ t }) => t));
    [...moves.filter(({ t }) => !merged.has(t)), ...merges].forEach(({ t, father, target, local }) => {
      reparent(t, father, target);
      if (!local) return;
      const scale = new Vector3();
      const rotation = new Quaternion();
      const position = new Vector3();
      local.decompose(scale, rotation, position);
      t.m_LocalPosition = { x: position.x, y: position.y, z: position.z };
      t.m_LocalRotation = { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w };
      t.m_LocalScale = { x: scale.x, y: scale.y, z: scale.z };
    });
    if (shared.size === 0) return;
    objects.forEach((obj) => {
      const smr = obj?.SkinnedMeshRenderer as Record<string, JSONValue> | undefined;
      if (!Array.isArray(smr?.bone_path_ids)) return;
      smr.bone_path_ids = smr.bone_path_ids.map((id) => shared.get(String(id))?.path_id ?? id);
    });
    shared.forEach((_, id) => {
      const t = lookup.transforms.get(id)!;
      const father = lookup.transforms.get(idOf(t.m_Father));
      if (father) father.m_Children = ((father.m_Children ?? []) as JSONValue[]).filter((c) => idOf(c) !== id);
    });
    shared.forEach((_, id) => lookup.transforms.delete(id));
  }

  private applyCustomSkins(objects: UnityObject[]): void {
    objects.forEach((obj) => {
      const smr = obj?.SkinnedMeshRenderer as Record<string, JSONValue> | undefined;
      const custom = smr?.customSkin as unknown as CustomSkin | undefined;
      const mesh = smr?.mesh as MeshMeta | null | undefined;
      if (!smr || !custom || !mesh) return;
      const skinBones = new Uint32Array(custom.skin.length);
      const skinWeights255 = new Float32Array(custom.skin.length);
      custom.skin.forEach((packed, i) => {
        skinBones[i] = packed & 0xffff;
        skinWeights255[i] = ((packed >>> 16) / 65535) * 255;
      });
      custom.weightFields?.forEach((hash, i) => state.morphFieldNames.set(hash, custom.shapeNames[i]));
      let firstVertex = 0;
      const shapes = custom.shapeCounts.map((vertexCount) => {
        const shape = { firstVertex, vertexCount, hasNormals: false };
        firstVertex += vertexCount;
        return shape;
      });
      smr.mesh = {
        ...mesh,
        m_BindPose: custom.bindPoses,
        skinBones,
        skinWeights255,
        m_Shapes: { channels: custom.shapeNames.map((name, i) => ({ name, frameIndex: i, frameCount: 1 })), shapes },
        m_ShapeVertices: custom.shapeVertices,
      } as never;
    });
  }

  private hideDuplicatePrefabs(objects: UnityObject[], lookup: Lookup): void {
    const first = state.loadedFiles[0];
    if (!first?.name) return;
    const mainFiles = new Set([first.name, ...state.loadedFiles.filter((f) => f.part && f.name).map((f) => f.name!)]);
    const isMain = (root: Record<string, JSONValue>) => mainFiles.has(String(root.sourceFileName || ""));
    const idOf = (ref: JSONValue | undefined): string => {
      const r = ref as Record<string, JSONValue> | undefined;
      return r ? String(r.path_id || r.m_PathID || "0") : "0";
    };
    const hierarchyRoot = (goId: string): Record<string, JSONValue> | undefined => {
      let t = lookup.transformsByGo.get(goId) as Record<string, JSONValue> | undefined;
      const seen = new Set<Record<string, JSONValue>>();
      while (t && !seen.has(t)) {
        seen.add(t);
        const fatherId = idOf(t.m_Father);
        const father = fatherId !== "0" ? (lookup.transforms.get(fatherId) as Record<string, JSONValue> | undefined) : undefined;
        if (!father) break;
        t = father;
      }
      return t;
    };
    const meshlessNames = new Set<string>();
    type Entry = { renderer: Record<string, JSONValue>; name: string; meshId: string; skinned: boolean };
    const groups = new Map<Record<string, JSONValue>, Entry[]>();
    const allEntries = new Map<Record<string, JSONValue>, Entry[]>();
    objects.forEach((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as Record<string, JSONValue> | undefined;
      if (!renderer) return;
      const goId = idOf(renderer.m_GameObject);
      const meshSource = obj?.SkinnedMeshRenderer ? renderer : lookup.filtersByGo.get(goId);
      const meshId = meshSource?.mesh_path_id !== undefined ? String(meshSource.mesh_path_id) : idOf(meshSource?.m_Mesh);
      const root = hierarchyRoot(goId);
      if (!root) return;
      const name = String(lookup.gameObjects.get(goId)?.name || "").toLowerCase();
      if (!meshId || meshId === "0") {
        if (isMain(root) && renderer.m_Enabled !== false) meshlessNames.add(name);
        return;
      }
      const entry = { renderer, name, meshId, skinned: !!obj?.SkinnedMeshRenderer };
      if (!allEntries.has(root)) allEntries.set(root, []);
      allEntries.get(root)!.push(entry);
      if (renderer.m_Enabled === false) return;
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root)!.push(entry);
    });
    const rootNames = new Set<string>();
    const rootMeshes = new Set<string>();
    groups.forEach((entries, root) => {
      if (!isMain(root)) return;
      entries.forEach((e) => {
        rootNames.add(e.name);
        rootMeshes.add(e.meshId);
      });
    });
    if (rootNames.size === 0) return;
    const tracedFiles = new Set<string>();
    const referencedRoots = new Set<Record<string, JSONValue>>();
    state.loadedFiles.forEach((f) => {
      if (!f.referenced || !f.name) return;
      tracedFiles.add(f.name);
      f.referenced.forEach((id) => {
        const root = hierarchyRoot(id + (f.idSuffix ?? ""));
        if (root) referencedRoots.add(root);
      });
    });
    const isUnrelated = (root: Record<string, JSONValue>, entries: Array<{ name: string }>) =>
      tracedFiles.has(String(root.sourceFileName || "")) && !referencedRoots.has(root) && !entries.some((e) => meshlessNames.has(e.name));
    const rootName = (root: Record<string, JSONValue>) => String(lookup.gameObjects.get(idOf(root.m_GameObject))?.name || "");
    const signatureOf = (entries: Array<{ name: string }>) => [...new Set(entries.map((e) => e.name))].sort().join("\n");
    const signatureCounts = new Map<string, number>();
    groups.forEach((_, root) => {
      if (!isMain(root)) return;
      const signature = signatureOf(allEntries.get(root)!);
      signatureCounts.set(signature, (signatureCounts.get(signature) || 0) + 1);
    });
    const exclude = (root: Record<string, JSONValue>) => allEntries.get(root)!.forEach((e) => {
      e.renderer.m_Enabled = false;
      e.renderer.excluded = true;
    });
    const lookOf = (root: Record<string, JSONValue>) =>
      allEntries.get(root)!
        .map((e) => [e.name, e.meshId, ...((e.renderer.m_Materials ?? []) as JSONValue[]).map(idOf)].join("/"))
        .sort()
        .join("\n");
    const keptLooks = new Map<string, Set<string>>();
    const shownRoots: Record<string, JSONValue>[] = [];
    const listed = new Map(
      state.loadedFiles
        .flatMap((f) => (f.bundleObjects ?? []).map((id) => id + (f.idSuffix ?? "")))
        .map((id, i): [string, number] => [id, i]),
    );
    const listedAt = (root: Record<string, JSONValue>) => listed.get(idOf(root.m_GameObject)) ?? listed.size;
    const byName = createSorter(([root]: [Record<string, JSONValue>, Entry[]]) => `${isMain(root) ? 0 : 1}${rootName(root)}`);
    [...groups.entries()]
      .sort((a, b) => byName(a, b) || listedAt(a[0]) - listedAt(b[0]))
      .forEach(([root, entries]) => {
        if (!isMain(root)) {
          const sameMeshes = mainFiles.size > 1 && entries.every((e) => rootMeshes.has(e.meshId));
          if (sameMeshes || isUnrelated(root, entries) || entries.every((e) => rootNames.has(e.name))) {
            exclude(root);
          }
          return;
        }
        const signature = signatureOf(allEntries.get(root)!);
        const looks = keptLooks.get(signature);
        const look = lookOf(root);
        if (looks?.has(look)) {
          exclude(root);
          return;
        }
        keptLooks.set(signature, (looks ?? new Set()).add(look));
        if (!looks) shownRoots.push(root);
        if ((signatureCounts.get(signature) || 0) < 2) return;
        allEntries.get(root)!.forEach((e) => {
          e.renderer.prefabVariant = rootName(root);
          if (!looks) return;
          e.renderer.m_Enabled = false;
          e.renderer.variantId = String(root.path_id);
        });
      });
    const modelFileIds = new Set(state.loadedFiles.flatMap((f) => (f.modelFileObjects ?? []).map((id) => id + (f.idSuffix ?? ""))));
    const isModelFile = (root: Record<string, JSONValue>) => modelFileIds.has(idOf(root.m_GameObject));
    const meshesOf = new Map(shownRoots.map((root) => [root, new Set(allEntries.get(root)!.map((e) => e.meshId))]));
    shownRoots
      .filter((root) =>
        shownRoots.some((other) => {
          const [part, whole] = [meshesOf.get(root)!, meshesOf.get(other)!];
          if (root === other || !allEntries.get(other)!.some((e) => e.skinned)) return false;
          const shared = [...part].filter((id) => whole.has(id)).length;
          if (isModelFile(root) && !isModelFile(other)) return shared * 2 > part.size;
          return part.size < whole.size && shared === part.size;
        }),
      )
      .forEach(exclude);
    const isDrawn = (e: Entry) => e.renderer.m_Enabled !== false;
    const entriesOf = (root: Record<string, JSONValue>) => allEntries.get(root)!;
    if (shownRoots.some((root) => entriesOf(root).some((e) => isDrawn(e) && e.renderer.linkedByName))) {
      const isLoosePart = (root: Record<string, JSONValue>) => {
        const skinned = entriesOf(root).filter((e) => e.skinned);
        return skinned.length > 0 && skinned.every((e) => hasNoOwnBones(e.renderer));
      };
      shownRoots.filter(isLoosePart).forEach((root) => entriesOf(root).forEach((e) => (e.renderer.m_Enabled = false)));
    }
    const partKey = (e: Entry) => `${e.name}/${e.meshId}`;
    const drawnLooks = new Map<string, Set<string>>();
    shownRoots.forEach((root) => {
      const drawn = entriesOf(root).filter(isDrawn);
      if (!drawn.some((e) => e.skinned)) return;
      const look = drawn.map((e) => [partKey(e), ...((e.renderer.m_Materials ?? []) as JSONValue[]).map(idOf)].join("/")).sort().join("\n");
      const kept = drawnLooks.get(look);
      if (!kept) {
        drawnLooks.set(look, new Set(entriesOf(root).map(partKey)));
        return;
      }
      entriesOf(root).forEach((e) => {
        e.renderer.m_Enabled = false;
        if (kept.has(partKey(e))) e.renderer.excluded = true;
      });
    });
    const shownNames = new Set(shownRoots.map((root) => rootName(root).toLowerCase()));
    shownRoots.forEach((root) => {
      const name = rootName(root).toLowerCase();
      const high = name.split("_").map((token) => (token === "low" ? "high" : token)).join("_");
      if (high === name || !shownNames.has(high)) return;
      allEntries.get(root)!.forEach((e) => {
        e.renderer.m_Enabled = false;
        e.renderer.variantId = String(root.path_id);
      });
    });
  }

  private enableFullyDisabledFiles(objects: UnityObject[]): void {
    const byFile = new Map<string, Record<string, JSONValue>[]>();
    objects.forEach((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as Record<string, JSONValue> | undefined;
      if (!renderer || renderer.sourceEnabled !== undefined) return;
      renderer.sourceEnabled = renderer.m_Enabled !== false && renderer.m_Enabled !== 0;
      const file = String(renderer.sourceFileName || "");
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file)!.push(renderer);
    });
    byFile.forEach((renderers) => {
      if (renderers.every((r) => r.sourceEnabled === false)) renderers.forEach((r) => (r.m_Enabled = true));
    });
  }

  private applyGameObjectActiveState(
    objects: UnityObject[],
    lookup: Lookup,
  ): void {
    const activeCache = new Map<string, boolean>();
    const isGameObjectActive = (goIdStr: string): boolean => {
      if (!goIdStr || goIdStr === "0") return true;
      const cached = activeCache.get(goIdStr);
      if (cached !== undefined) return cached;
      activeCache.set(goIdStr, true);
      const go = lookup.gameObjects.get(goIdStr);
      const selfActive = !(go?.m_IsActive === false || go?.m_IsActive === 0);
      const transform = lookup.transformsByGo.get(goIdStr);
      const father = transform?.m_Father as
        | Record<string, JSONValue>
        | undefined;
      const fatherIdStr = father
        ? String(father.path_id || father.m_PathID || "0")
        : "0";
      let fatherGoIdStr = "";
      if (fatherIdStr && fatherIdStr !== "0") {
        const fatherTransform = lookup.transforms.get(fatherIdStr);
        const fatherGo = fatherTransform?.m_GameObject as
          | Record<string, JSONValue>
          | undefined;
        fatherGoIdStr = fatherGo ? String(fatherGo.path_id || "") : "";
      }
      let active = fatherGoIdStr ? selfActive : true;
      if (active && fatherGoIdStr) active = isGameObjectActive(fatherGoIdStr);
      activeCache.set(goIdStr, active);
      return active;
    };
    const toDisable: Record<string, JSONValue>[] = [];
    const defaults = this.defaultPartObjects(objects, lookup, isGameObjectActive);
    let enabledCount = 0;
    objects.forEach((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as
        | Record<string, JSONValue>
        | undefined;
      if (!renderer) return;
      if (renderer.m_Enabled === false) return;
      const go = renderer.m_GameObject as Record<string, JSONValue> | undefined;
      const goIdStr = go ? String(go.path_id || "") : "";
      if (!goIdStr) return;
      if (isGameObjectActive(goIdStr) || defaults.has(goIdStr)) enabledCount++;
      else toDisable.push(renderer);
    });
    if (enabledCount === 0) return;
    toDisable.forEach((renderer) => {
      renderer.m_Enabled = false;
      renderer.hiddenByObject = true;
    });
  }

  private defaultPartObjects(objects: UnityObject[], lookup: Lookup, isActive: (goId: string) => boolean): Set<string> {
    const idOf = (ref: JSONValue | undefined): string => {
      const r = ref as Record<string, JSONValue> | undefined;
      return r ? String(r.path_id || r.m_PathID || "0") : "0";
    };
    const siblings = new Map<string, Set<string>>();
    objects.forEach((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as Record<string, JSONValue> | undefined;
      if (!renderer || renderer.m_Enabled === false) return;
      const goId = idOf(renderer.m_GameObject);
      const father = idOf(lookup.transformsByGo.get(goId)?.m_Father);
      if (father === "0" || !isActive(idOf(lookup.transforms.get(father)?.m_GameObject))) return;
      siblings.set(father, (siblings.get(father) ?? new Set<string>()).add(goId));
    });
    const chosen = new Set<string>();
    siblings.forEach((group) => {
      const ids = [...group];
      const parts = ids.map((id) => ({ name: String(lookup.gameObjects.get(id)?.name || ""), isShown: isActive(id) }));
      hiddenDefaultParts(parts).forEach((i) => chosen.add(ids[i]));
    });
    return chosen;
  }

  private classifyObjects(objects: UnityObject[]): Lookup {
    const lookup: Lookup = {
      gameObjects: new Map<string, Record<string, JSONValue>>(),
      transforms: new Map<string, Record<string, JSONValue>>(),
      transformsByGo: new Map<string, Record<string, JSONValue>>(),
      meshes: new Map<string, MeshMeta[]>(),
      textures: new Map<string, TextureMeta>(),
      materials: new Map<string, Record<string, JSONValue>>(),
      shaders: new Map<string, Record<string, JSONValue>>(),
      filtersByGo: new Map<string, Record<string, JSONValue>>(),
      texturesByFile: new Map<string, Map<string, TextureMeta>>(),
      materialsByFile: new Map<
        string,
        Map<string, Record<string, JSONValue>>
      >(),
      shadersByFile: new Map<
        string,
        Map<string, Record<string, JSONValue>>
      >(),
      meshesByFile: new Map<string, Map<string, MeshMeta[]>>(),
      externalRefs: buildExternalRefIndex(this.files),
      animationClips: [],
    };
    const indexByFile = <T>(
      byFile: Map<string, Map<string, T>>,
      fileName: string,
      pathId: string,
      value: T,
    ) => {
      if (!fileName || !pathId) return;
      let perFile = byFile.get(fileName);
      if (!perFile) {
        perFile = new Map<string, T>();
        byFile.set(fileName, perFile);
      }
      perFile.set(pathId, value);
    };
    objects.forEach((obj) => {
      if (!obj) return;
      const type = Object.keys(obj)[0];
      const data = obj[type] as Record<string, JSONValue> | undefined;
      const dataPathIdStr = data?.path_id ? String(data.path_id) : "";
      const gameObj = data?.m_GameObject as
        | Record<string, JSONValue>
        | undefined;
      const dataGOPathIdStr = gameObj?.path_id ? String(gameObj.path_id) : "";
      switch (type) {
        case "GameObject":
          if (data) lookup.gameObjects.set(dataPathIdStr, data);
          break;
        case "Transform":
          if (data) {
            state.transformsByPathId.set(
              dataPathIdStr,
              data as never as UnityObject,
            );
            state.transformsByGameObjectId.set(
              dataGOPathIdStr,
              data as never as UnityObject,
            );
            lookup.transforms.set(dataPathIdStr, data);
            lookup.transformsByGo.set(dataGOPathIdStr, data);
          }
          break;
        case "Mesh":
          if (data) {
            if (!lookup.meshes.has(dataPathIdStr))
              lookup.meshes.set(dataPathIdStr, []);
            lookup.meshes.get(dataPathIdStr)!.push(data as never as MeshMeta);
            const meshFile = String(data.sourceFileName || "");
            const meshRawId = getRawPathId(data);
            if (meshFile && meshRawId) {
              let perFile = lookup.meshesByFile.get(meshFile);
              if (!perFile) {
                perFile = new Map<string, MeshMeta[]>();
                lookup.meshesByFile.set(meshFile, perFile);
              }
              if (!perFile.has(meshRawId)) perFile.set(meshRawId, []);
              perFile.get(meshRawId)!.push(data as never as MeshMeta);
            }
          }
          break;
        case "Texture2D":
          if (data) {
            lookup.textures.set(dataPathIdStr, data as never as TextureMeta);
            indexByFile(
              lookup.texturesByFile,
              String(data.sourceFileName || ""),
              getRawPathId(data),
              data as never as TextureMeta,
            );
          }
          break;
        case "MeshFilter":
          if (data) lookup.filtersByGo.set(dataGOPathIdStr, data);
          break;
        case "AnimationClip":
          if (data) {
            const clip = data;
            const mMuscleClip = clip.m_MuscleClip as
              | Record<string, JSONValue>
              | undefined;
            const mmClip = mMuscleClip?.m_Clip as
              | Record<string, JSONValue>
              | undefined;
            const mmClipData = mmClip?.data;
            let streamClip = mmClip?.m_StreamedClip as
              | Record<string, JSONValue>
              | undefined;
            let denseClip = mmClip?.m_DenseClip as
              | Record<string, JSONValue>
              | undefined;
            if (
              mmClipData &&
              typeof mmClipData === "object" &&
              !Array.isArray(mmClipData) &&
              !(mmClipData instanceof ArrayBuffer)
            ) {
              const clipDataObj = mmClipData as Record<string, JSONValue>;
              if (!streamClip)
                streamClip = clipDataObj.m_StreamedClip as
                  | Record<string, JSONValue>
                  | undefined;
              if (!denseClip)
                denseClip = clipDataObj.m_DenseClip as
                  | Record<string, JSONValue>
                  | undefined;
            }
            const hasMuscleClipData =
              (mmClipData &&
                ((Array.isArray(mmClipData) && mmClipData.length > 0) ||
                  mmClipData instanceof ArrayBuffer)) ||
              (streamClip &&
                Number(streamClip.curveCount ?? 0) > 0 &&
                (((streamClip.data ?? streamClip.keys) as ArrayLike<unknown> | undefined)?.length ??
                  0) > 0) ||
              (denseClip &&
                Number(denseClip.m_CurveCount ?? 0) > 0 &&
                ((denseClip.m_FrameCount ?? 0) as number) > 0);
            const hasCurves =
              (Array.isArray(clip.m_RotationCurves) &&
                clip.m_RotationCurves.length > 0) ||
              (Array.isArray(clip.m_PositionCurves) &&
                clip.m_PositionCurves.length > 0) ||
              (Array.isArray(clip.m_ScaleCurves) &&
                clip.m_ScaleCurves.length > 0) ||
              (Array.isArray(clip.m_EulerCurves) &&
                clip.m_EulerCurves.length > 0) ||
              (Array.isArray(clip.m_FloatCurves) &&
                clip.m_FloatCurves.length > 0);
            if (hasMuscleClipData || hasCurves) {
              const clipName = String(data.name || "");
              if (!clipName.includes("Recorded")) {
                lookup.animationClips.push({ name: clipName, clipData: data });
              }
            }
          }
          break;
        case "Animator":
          if (data)
            state.animatorsByGameObjectId.set(
              dataGOPathIdStr,
              data as never as UnityObject,
            );
          break;
        case "Avatar":
          if (data)
            state.avatarsByPathId.set(
              dataPathIdStr,
              data as never as UnityObject,
            );
          break;
        case "Shader":
          if (data) {
            lookup.shaders.set(dataPathIdStr, data);
            indexByFile(
              lookup.shadersByFile,
              String(data.sourceFileName || ""),
              getRawPathId(data),
              data,
            );
          }
          break;
        case "Material":
          if (data) {
            lookup.materials.set(dataPathIdStr, data);
            indexByFile(
              lookup.materialsByFile,
              String(data.sourceFileName || ""),
              getRawPathId(data),
              data,
            );
          }
          break;
      }
    });
    return lookup;
  }

  private alignTwistBones(lookup: Lookup): void {
    let rootPathId = "0";
    for (const [pathId, t] of lookup.transforms) {
      const gameObj = t.m_GameObject as Record<string, JSONValue> | undefined;
      const goId = gameObj?.path_id || "";
      const go = lookup.gameObjects.get(String(goId));
      if (go && go.name) {
        const goNameStr = String(go.name).toLowerCase();
        if (
          goNameStr === "root" ||
          goNameStr === "hips" ||
          goNameStr === "bip001"
        ) {
          rootPathId = pathId;
          break;
        }
      }
    }
    if (rootPathId !== "0") {
      const findRootLocal = (
        startId: string,
        transforms: Map<string, Record<string, JSONValue>>,
      ): string => {
        let currentId = String(startId);
        let visited = new Set<string>();
        while (true) {
          if (visited.has(currentId)) break;
          visited.add(currentId);
          const t = transforms.get(currentId);
          if (!t) break;
          const fatherObj = t.m_Father as Record<string, JSONValue> | undefined;
          const fatherId = fatherObj
            ? fatherObj.path_id || fatherObj.m_PathID || null
            : null;
          if (fatherId === null || fatherId === 0 || String(fatherId) === "0") {
            break;
          }
          currentId = String(fatherId);
        }
        return currentId;
      };
      const treeOf = new Map<string, Array<[string, Record<string, JSONValue>]>>();
      const rootById = new Map<string, string>();
      lookup.transforms.forEach((t, pathId) => {
        const rootId = findRootLocal(pathId, lookup.transforms);
        rootById.set(pathId, rootId);
        const tree = treeOf.get(rootId);
        if (tree) tree.push([pathId, t]);
        else treeOf.set(rootId, [[pathId, t]]);
      });
      const findTransformIdInSameTree = (
        twistBonePathId: string,
        nameTargets: string[],
        lookupData: Lookup,
      ): string | null => {
        const twistRootId =
          rootById.get(twistBonePathId) ??
          findRootLocal(twistBonePathId, lookupData.transforms);
        const tree = treeOf.get(twistRootId) ?? [];
        const fatherOf = (id: string) => {
          const father = lookupData.transforms.get(id)?.m_Father as Record<string, JSONValue> | undefined;
          return String(father?.path_id || father?.m_PathID || "0");
        };
        const nameOf = (t: Record<string, JSONValue>) => {
          const gameObj = t.m_GameObject as Record<string, JSONValue> | undefined;
          return String(lookupData.gameObjects.get(String(gameObj?.path_id || ""))?.name || "").toLowerCase();
        };
        const clean = (name: string) => name.replace(/[^a-z0-9]/g, "");
        const targets = nameTargets.map((target) => target.toLowerCase());
        const isExact = (name: string) => targets.some((target) => name === target || name.endsWith("/" + target));
        const isSimilar = (name: string) =>
          targets.map(clean).some((target) => clean(name).includes(target) || (clean(name).length >= 4 && target.endsWith(clean(name))));
        const ancestors = new Map<string, number>();
        for (let id = fatherOf(twistBonePathId); id !== "0" && !ancestors.has(id); id = fatherOf(id)) ancestors.set(id, ancestors.size);
        const fatherId = fatherOf(twistBonePathId);
        const father = lookupData.transforms.get(fatherId);
        if (father && (isExact(nameOf(father)) || isSimilar(nameOf(father)))) return null;
        const distanceTo = (candidate: string) => {
          const visited = new Set<string>();
          for (let id = candidate; id !== "0" && !visited.has(id); id = fatherOf(id)) {
            const distance = ancestors.get(id);
            if (distance !== undefined) return distance;
            visited.add(id);
          }
          return Infinity;
        };
        for (const isMatch of [isExact, isSimilar]) {
          const matches = tree.filter(([, t]) => isMatch(nameOf(t))).map(([id]) => id);
          if (matches.length === 0) continue;
          if (matches[0] === twistBonePathId) return twistBonePathId;
          const others = matches.filter((id) => id !== twistBonePathId);
          const distances = others.map(distanceTo);
          return others[distances.indexOf(Math.min(...distances))];
        }
        return null;
      };
      lookup.transforms.forEach((t, path_idStr) => {
        const gameObj = t.m_GameObject as Record<string, JSONValue> | undefined;
        const goId = gameObj?.path_id || "";
        const go = lookup.gameObjects.get(String(goId));
        if (!go || !go.name) return;
        const goNameLower = String(go.name).toLowerCase();
        const fatherObj = t.m_Father as Record<string, JSONValue> | undefined;
        const fatherId = fatherObj
          ? String(fatherObj.path_id || fatherObj.m_PathID || "0")
          : "0";
        let fatherIsTwist = false;
        if (fatherId !== "0" && fatherId !== "") {
          const fatherTransform = lookup.transforms.get(fatherId);
          const fatherGameObj = fatherTransform?.m_GameObject as
            | Record<string, JSONValue>
            | undefined;
          const fatherGoId = fatherGameObj?.path_id || "";
          const fatherGo = lookup.gameObjects.get(String(fatherGoId));
          if (
            fatherGo &&
            String(fatherGo.name).toLowerCase().includes("twist")
          ) {
            fatherIsTwist = true;
          }
        }
        if (!fatherIsTwist && goNameLower.includes("twist")) {
          let targets: string[] = [];
          const sideOf = (side: "l" | "r") => {
            const word = side === "l" ? "left" : "right";
            const tokens = goNameLower.split(/[^a-z0-9]+/).filter(Boolean);
            return (
              tokens.some(
                (t) =>
                  t === side ||
                  t.startsWith(word) ||
                  t.endsWith(word) ||
                  (t[0] === side && /^(thigh|calf|uparm|fore|hand)/.test(t.slice(1))),
              ) ||
              new RegExp(`[a-z0-9]${side.toUpperCase()}$`).test(String(go.name))
            );
          };
          const isRight =
            (goNameLower.includes("002") && !goNameLower.includes("bip002")) ||
            sideOf("r");
          const isLeft =
            (goNameLower.includes("001") && !goNameLower.includes("bip001")) ||
            sideOf("l");
          if (goNameLower.includes("uparm") || goNameLower.includes("upper")) {
            if (isLeft) {
              targets = [
                "Bip001 L UpperArm",
                "L_UpperArm",
                "LeftUpperArm",
                "L_UpArm",
                "UpperArm.L",
              ];
            } else if (isRight) {
              targets = [
                "Bip001 R UpperArm",
                "R_UpperArm",
                "RightUpperArm",
                "R_UpArm",
                "UpperArm.R",
              ];
            }
          } else if (
            goNameLower.includes("fore") ||
            goNameLower.includes("lowarm") ||
            goNameLower.includes("forearm")
          ) {
            if (isLeft) {
              targets = [
                "Bip001 L Forearm",
                "Bip001 L ForeArm",
                "L_ForeArm",
                "LeftLowerArm",
                "Forearm.L",
              ];
            } else if (isRight) {
              targets = [
                "Bip001 R Forearm",
                "Bip001 R ForeArm",
                "R_ForeArm",
                "RightLowerArm",
                "Forearm.R",
              ];
            }
          } else if (
            goNameLower.includes("thigh") ||
            goNameLower.includes("upleg") ||
            goNameLower.includes("upperleg")
          ) {
            if (isLeft) {
              targets = [
                "Bip001 L Thigh",
                "L_Thigh",
                "LeftUpperLeg",
                "Thigh.L",
              ];
            } else if (isRight) {
              targets = [
                "Bip001 R Thigh",
                "R_Thigh",
                "RightUpperLeg",
                "Thigh.R",
              ];
            }
          } else if (
            goNameLower.includes("calf") ||
            goNameLower.includes("lowleg") ||
            goNameLower.includes("lowerleg")
          ) {
            if (isLeft) {
              targets = ["Bip001 L Calf", "L_Calf", "LeftLowerLeg", "Calf.L"];
            } else if (isRight) {
              targets = ["Bip001 R Calf", "R_Calf", "RightLowerLeg", "Calf.R"];
            }
          }
          if (targets.length > 0) {
            const logicalParentPathId = findTransformIdInSameTree(
              path_idStr,
              targets,
              lookup,
            );
            if (logicalParentPathId && logicalParentPathId !== path_idStr) {
              t.sourceFather = fatherId;
              const oldWorldMatrix = getRelativeMatrix(
                path_idStr,
                "0",
                lookup.transforms as never as Map<string, UnityObject>,
              );
              const newParentWorldMatrix = getRelativeMatrix(
                logicalParentPathId,
                "0",
                lookup.transforms as never as Map<string, UnityObject>,
              );
              const invNewParentWorldMatrix =
                Matrix.Invert(newParentWorldMatrix);
              const newLocalMatrix = oldWorldMatrix.multiply(
                invNewParentWorldMatrix,
              );
              const newTranslation = new Vector3();
              const newRotation = new Quaternion();
              const newScaling = new Vector3();
              newLocalMatrix.decompose(newScaling, newRotation, newTranslation);
              t.m_LocalPosition = {
                x: newTranslation.x,
                y: newTranslation.y,
                z: newTranslation.z,
              };
              t.m_LocalRotation = {
                x: newRotation.x,
                y: newRotation.y,
                z: newRotation.z,
                w: newRotation.w,
              };
              t.m_LocalScale = {
                x: newScaling.x,
                y: newScaling.y,
                z: newScaling.z,
              };
              t.m_Father = {
                file_id: 0,
                path_id: logicalParentPathId,
                m_FileID: 0,
                m_PathID: logicalParentPathId,
              };
            }
          }
        }
      });
    }
  }

  private createTransformNodes(
    lookup: Lookup,
    meshSourceFiles: Set<string>,
  ): Map<string, TransformNode> {
    const transformNodes = new Map<string, TransformNode>();
    lookup.transforms.forEach((t, path_idStr) => {
      if (
        t.sourceFileName &&
        meshSourceFiles.size > 0 &&
        !meshSourceFiles.has(String(t.sourceFileName))
      )
        return;
      const gameObj = t.m_GameObject as Record<string, JSONValue> | undefined;
      const goPathIdStr = gameObj?.path_id ? String(gameObj.path_id) : "";
      const go = lookup.gameObjects.get(goPathIdStr);
      const node = new TransformNode(
        go?.name ? String(go.name) : `node_${path_idStr}`,
        this.scene,
      );
      const localPos = t.m_LocalPosition as Record<string, number> | undefined;
      const localRot = t.m_LocalRotation as Record<string, number> | undefined;
      const localScale = t.m_LocalScale as Record<string, number> | undefined;
      if (localPos)
        node.position = new Vector3(
          localPos.x ?? 0,
          localPos.y ?? 0,
          localPos.z ?? 0,
        );
      if (localRot)
        node.rotationQuaternion = new Quaternion(
          localRot.x ?? 0,
          localRot.y ?? 0,
          localRot.z ?? 0,
          localRot.w ?? 1,
        );
      if (localScale)
        node.scaling = new Vector3(
          localScale.x ?? 1,
          localScale.y ?? 1,
          localScale.z ?? 1,
        );
      node.metadata = {
        initialPosition: node.position.clone(),
        initialRotationQuaternion: node.rotationQuaternion
          ? node.rotationQuaternion.clone()
          : null,
        initialRotation: node.rotation ? node.rotation.clone() : null,
        initialScaling: node.scaling.clone(),
        gameObjectId: goPathIdStr,
        activeSelf: !(go?.m_IsActive === false || go?.m_IsActive === 0),
        source: { file: String(t.sourceFileName || ""), pathId: getRawPathId(t as never) },
      };
      transformNodes.set(path_idStr, node);
      state.transformNodesByPathId.set(path_idStr, node);
    });
    return transformNodes;
  }

  private setupTransformHierarchy(
    lookup: Lookup,
    transformNodes: Map<string, TransformNode>,
    sceneRoot: TransformNode,
  ): void {
    lookup.transforms.forEach((t, path_idStr) => {
      const node = transformNodes.get(path_idStr);
      if (!node) return;
      const fatherObj = t.m_Father as Record<string, JSONValue> | undefined;
      if (fatherObj && fatherObj.path_id !== "0") {
        const fatherIdStr = String(fatherObj.path_id || "");
        const parent = transformNodes.get(fatherIdStr);
        if (parent) node.parent = parent;
      } else {
        node.parent = sceneRoot;
      }
      const source = transformNodes.get(String(t.sourceFather ?? ""));
      if (source) node.metadata.sourceParent = source;
    });
  }

  private identifyUniqueRenderers(
    objects: UnityObject[],
    lookup: Lookup,
  ): {
    uniqueRenderers: RendererRecord[];
    meshBestRendererMap: Map<
      string,
      { renderer: RendererRecord; textureCount: number }
    >;
  } {
    const getRendererTextureScore = (renderer: RendererRecord) => {
      const validTextures = (renderer.textures || []).filter((t) => {
        if (!t) return false;
        const texObj = t as Record<string, JSONValue>;
        const id = texObj.texture
          ? String((texObj.texture as Record<string, JSONValue>).path_id || "")
          : String(texObj.path_id || "");
        return isValidPathId(id);
      }) as Array<Record<string, JSONValue>>;
      const guessedTextureCount = validTextures.filter(
        (t) => t.isFallback === true,
      ).length;
      const resolvedTextureCount = validTextures.length - guessedTextureCount;
      const legacyTextureCount = (renderer.texture_path_ids || []).filter(
        (id: unknown) => isValidPathId(id as string),
      ).length;
      return (
        Math.max(resolvedTextureCount, legacyTextureCount) * 1000 +
        guessedTextureCount
      );
    };
    const getOwner = (renderer: RendererRecord) => {
      let goId = String(renderer.m_GameObject?.path_id || "");
      let transform = lookup.transformsByGo.get(goId);
      while (transform && !state.animatorsByGameObjectId.has(goId)) {
        const fatherId = String(
          (transform.m_Father as Record<string, JSONValue> | undefined)
            ?.path_id || "0",
        );
        const father = lookup.transforms.get(fatherId);
        if (fatherId === "0" || !father) break;
        transform = father;
        goId = String(
          (father.m_GameObject as Record<string, JSONValue> | undefined)
            ?.path_id || "",
        );
      }
      return {
        id: goId,
        name: String(lookup.gameObjects.get(goId)?.name || ""),
      };
    };
    const renderers = objects
      .map((obj) => ({
        renderer: (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as
          | RendererRecord
          | undefined,
        isSkinned: !!obj?.SkinnedMeshRenderer,
      }))
      .filter(
        (r): r is { renderer: RendererRecord; isSkinned: boolean } =>
          !!r.renderer && !r.renderer.excluded,
      )
      .map((r) => ({ ...r, owner: getOwner(r.renderer) }));
    const ownerKey = (r: (typeof renderers)[number]) =>
      `${r.owner.name}_${r.renderer.sourceFileName || "default"}_${r.renderer.variantId || ""}`;
    const canonicalOwnerByName = new Map<string, string>();
    renderers.forEach((r) => {
      if (r.isSkinned && !canonicalOwnerByName.has(ownerKey(r)))
        canonicalOwnerByName.set(ownerKey(r), r.owner.id);
    });
    renderers.forEach((r) => {
      if (!canonicalOwnerByName.has(ownerKey(r)))
        canonicalOwnerByName.set(ownerKey(r), r.owner.id);
    });
    const bestRendererByMeshName = new Map<
      string,
      { renderer: RendererRecord; textureCount: number; isCanonical: boolean }
    >();
    renderers.forEach((r) => {
      const { renderer } = r;
      const name =
        renderer.name || renderer.mesh?.name || `part_${renderer.path_id}`;
      const key = `${r.owner.name}/${name}_${renderer.sourceFileName || "default"}_${renderer.variantId || ""}${placementKey(renderer)}`;
      const textureCount = getRendererTextureScore(renderer);
      const isCanonical = canonicalOwnerByName.get(ownerKey(r)) === r.owner.id;
      const current = bestRendererByMeshName.get(key);
      if (
        !current ||
        (isCanonical && !current.isCanonical) ||
        (isCanonical === current.isCanonical &&
          textureCount > current.textureCount)
      ) {
        bestRendererByMeshName.set(key, {
          renderer,
          textureCount,
          isCanonical,
        });
      }
    });
    const uniqueRenderers = Array.from(bestRendererByMeshName.values())
      .sort(
        createSorter(
          (v) =>
            v.renderer.name ||
            v.renderer.mesh?.name ||
            `part_${v.renderer.path_id}`,
        ),
      )
      .map((v) => v.renderer);
    const rigUsage = new Map<string, number>();
    uniqueRenderers.forEach((renderer) => {
      const bones = (renderer as Record<string, JSONValue>).bone_path_ids;
      const first = Array.isArray(bones) ? String(bones[0] ?? "") : "";
      if (!renderer.mesh || !first || !lookup.transforms.has(first)) return;
      const root = findRoot(first, lookup.transforms);
      rigUsage.set(root, (rigUsage.get(root) || 0) + 1);
    });
    const rigScore = (renderer: RendererRecord) => {
      const transform = lookup.transformsByGo.get(String(renderer.m_GameObject?.path_id || ""));
      const id = String(transform?.path_id || "");
      return id ? rigUsage.get(findRoot(id, lookup.transforms)) || 0 : 0;
    };
    const meshBestRendererMap = new Map<
      string,
      { renderer: RendererRecord; textureCount: number }
    >();
    uniqueRenderers.forEach((renderer) => {
      const goIdStr = renderer.m_GameObject?.path_id || "";
      const meshFilter = lookup.filtersByGo.get(goIdStr);
      const mMesh = meshFilter?.m_Mesh as Record<string, JSONValue> | undefined;
      const meshId = renderer.mesh_path_id || mMesh?.path_id;
      if (!meshId) return;
      const key = meshInstanceKey(renderer, meshId);
      const textureCount = getRendererTextureScore(renderer);
      const existing = meshBestRendererMap.get(key);
      const isShown = renderer.m_Enabled !== false;
      const isExistingShown = existing?.renderer.m_Enabled !== false;
      if (
        !existing ||
        (isShown && !isExistingShown) ||
        (isShown === isExistingShown &&
          (textureCount > existing.textureCount ||
            (textureCount === existing.textureCount && rigScore(renderer) > rigScore(existing.renderer))))
      ) {
        meshBestRendererMap.set(key, { renderer, textureCount });
      }
    });
    return { uniqueRenderers, meshBestRendererMap };
  }

  private async instantiateBabylonMeshes(
    uniqueRenderers: RendererRecord[],
    lookup: Lookup,
    transformNodes: Map<string, TransformNode>,
    transformChildrenMap: Map<string, Set<string>>,
    skeletons: Map<
      string,
      {
        skeleton: Skeleton;
        boneMap: Map<string, Bone>;
        hierarchyRootId: string;
      }
    >,
    allUsedBones: Set<string>,
    meshBestRendererMap: Map<
      string,
      { renderer: RendererRecord; textureCount: number }
    >,
    sceneRoot: TransformNode,
  ): Promise<Mesh[]> {
    const createdMeshes: Mesh[] = [];
    prefetchMeshData(uniqueRenderers as never, lookup as never);
    const lightmaps = new Lightmaps(this.files.flatMap((f) => f.objects), lookup, transformNodes, this.scene);
    let litCount = 0;
    let rendererIndex = 0;
    for (const renderer of uniqueRenderers) {
      const percent = 85 + (rendererIndex / uniqueRenderers.length) * 14;
      updateProgress(
        percent,
        "Building Scene...",
        `Instantiating mesh ${rendererIndex + 1} of ${uniqueRenderers.length}: ${renderer.name || "part"}`,
      );
      lightmaps.mark(renderer as never as UnityObject);
      const mesh = await instantiateMesh({
        renderer: renderer as never as UnityObject,
        scene: this.scene,
        lookup: lookup as never,
        transformNodes,
        transformChildrenMap,
        skeletons: skeletons as never,
        allUsedBones,
        meshBestRendererMap: meshBestRendererMap as never,
        sceneRoot,
        percentStart: 85,
        percentEnd: 99,
        rendererIndex,
        totalRenderers: uniqueRenderers.length,
      });
      if (this.scene.isDisposed) throw new Error("scene disposed");
      if (mesh) {
        createdMeshes.push(mesh);
        const uvs = mesh.getVerticesData(VertexBuffer.UV2Kind) ?? mesh.getVerticesData(VertexBuffer.UVKind);
        if (await lightmaps.apply(renderer as never as UnityObject, mesh, uvs)) litCount++;
      }
      rendererIndex++;
    }
    if (litCount > 0) console.info(`[model3d] lightmaps applied to ${litCount} meshes`);
    return createdMeshes;
  }
}
