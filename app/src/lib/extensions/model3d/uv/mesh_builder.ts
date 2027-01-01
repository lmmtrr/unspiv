import { triangleRuns } from "../partSelection";
import { getRawPathId } from "./id_space";
import { Scene } from "@babylonjs/core/scene";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import { Bone } from "@babylonjs/core/Bones/bone";
import { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { Matrix, Vector3, Quaternion } from "@babylonjs/core/Maths/math.vector";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { MorphTargetManager } from "@babylonjs/core/Morph/morphTargetManager";
import { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import { createSkeletonForBones, findRoot } from "./bone_system";
import { splitHighlightSides } from "./masked_highlight";
import { createMaterial, createMultiMaterial, highlightOf } from "./renderer_utils";
import { computeCRC32, normalizeHash } from "./utils";
import { humanoidAvatarAboveGameObject, humanoidAvatarAboveTransform } from "./avatar_lookup";
import { firstHumanoidAvatar } from "./humanoid_system";
import { unityWorker } from "./engines/unity/worker_api";
import { state, findSourceFile } from "./state";
import type { MeshMeta, MeshResponse, UnityObject, JSONValue, PathId } from "./types";
import { UNITY_COLOR_KIND, UNITY_TANGENT_KIND } from "./layered_toon";
import { placementKey } from "./lightmap";
import { addUnityRain } from "./wet/unity";

const skeletonPathHashes = new WeakMap<Skeleton, Map<string, Bone>>();
const pathHashesOf = (skeleton: Skeleton): Map<string, Bone> => {
  const cached = skeletonPathHashes.get(skeleton);
  if (cached) return cached;
  const hashes = new Map<string, Bone>();
  skeleton.bones.forEach((b) => {
    if ("fullPath" in b) {
      let currentPath = (b as { fullPath: string }).fullPath;
      while (true) {
        hashes.set(normalizeHash(computeCRC32(currentPath)), b);
        const nextSlash = currentPath.indexOf("/");
        if (nextSlash === -1) break;
        currentPath = currentPath.substring(nextSlash + 1);
      }
    }
  });
  skeletonPathHashes.set(skeleton, hashes);
  return hashes;
};

export const getRelativeMatrix = (
  startPathId: string,
  endPathId: string,
  transformsByPathId: Map<string, UnityObject>,
  ignoreTranslation: boolean = false,
): Matrix => {
  let matrix = Matrix.Identity();
  let currentId = String(startPathId);
  const targetId = String(endPathId);
  const endTransform = transformsByPathId.get(targetId);
  const endFather = endTransform?.m_Father as Record<string, JSONValue> | undefined;
  const endParentId = endFather
    ? String(endFather.path_id || endFather.m_PathID || "0")
    : "0";
  while (currentId !== "0" && currentId !== endParentId) {
    const t = transformsByPathId.get(currentId);
    if (!t) break;
    const scale = t.m_LocalScale as Record<string, JSONValue> | undefined;
    const rot = t.m_LocalRotation as Record<string, JSONValue> | undefined;
    const pos = t.m_LocalPosition as Record<string, JSONValue> | undefined;
    const translation = (!ignoreTranslation && pos)
      ? new Vector3(
          Number(pos.x),
          Number(pos.y),
          Number(pos.z),
        )
      : Vector3.Zero();
    const local = Matrix.Compose(
      scale
        ? new Vector3(Number(scale.x), Number(scale.y), Number(scale.z))
        : new Vector3(1, 1, 1),
      rot
        ? new Quaternion(
            Number(rot.x),
            Number(rot.y),
            Number(rot.z),
            Number(rot.w),
          )
        : Quaternion.Identity(),
      translation,
    );
    matrix = matrix.multiply(local);
    const father = t.m_Father as Record<string, JSONValue> | undefined;
    currentId = String(father?.path_id || father?.m_PathID || "0");
  }
  return matrix;
};

interface MeshLookup {
  filtersByGo: Map<string, UnityObject>;
  transformsByGo: Map<string, UnityObject>;
  transforms: Map<string, UnityObject>;
}
export interface MeshInstanceParams {
  renderer: UnityObject;
  scene: Scene;
  lookup: MeshLookup;
  transformNodes: Map<string, TransformNode>;
  transformChildrenMap: Map<string, Set<string>>;
  skeletons: Map<
    string,
    { skeleton: Skeleton; boneMap: Map<string, Bone>; hierarchyRootId: string }
  >;
  allUsedBones: Set<string>;
  meshBestRendererMap: Map<string, { renderer: UnityObject }>;
  sceneRoot: TransformNode;
  percentStart: number;
  percentEnd: number;
  rendererIndex: number;
  totalRenderers: number;
}

const meshRequests = new WeakMap<object, Promise<MeshResponse>>();

export const skinMeshMatrix = (renderer: UnityObject, lookup: MeshLookup): Matrix | null => {
  const mesh_data = renderer.mesh as never as MeshMeta;
  const bonePathIds = renderer.bone_path_ids as string[] | undefined;
  if (!mesh_data.m_BindPose || !bonePathIds?.some((id) => lookup.transforms.has(String(id)))) return null;
  const go = renderer.m_GameObject as Record<string, JSONValue> | undefined;
  const transform = lookup.transformsByGo.get(String(go?.path_id || ""));
  if (!transform) return Matrix.Identity();
  const transformIdStr = String(transform.path_id || "");
  const rootId = findRoot(transformIdStr, state.transformsByPathId);
  return getRelativeMatrix(transformIdStr, rootId, state.transformsByPathId, true);
};

const skinPose = (
  skeleton: Skeleton,
  localToGlobal: Int32Array,
  meshMatrix: Matrix,
  corrections: Array<Matrix | null>,
): { nodes: Array<TransformNode | null>; bindPoses: Matrix[] } => {
  const bones = Array.from(localToGlobal, (i) => skeleton.bones[i]);
  return {
    nodes: bones.map((bone) => bone.getTransformNode()),
    bindPoses: bones.map((bone, i) => {
      const corrected = corrections[i] ? meshMatrix.multiply(corrections[i]!) : meshMatrix;
      return corrected.multiply(bone.getAbsoluteInverseBindMatrix());
    }),
  };
};

const requestMeshData = (renderer: UnityObject, meshMatrix: Matrix | null): Promise<MeshResponse> | null => {
  const mesh_data = renderer.mesh as never as MeshMeta;
  const file = findSourceFile(mesh_data);
  if (!file || file.fileIndex === undefined) return null;
  const pathId = mesh_data.raw_path_id || mesh_data.path_id || "";
  const normalMatrix = meshMatrix && mesh_data.m_Normals ? Matrix.Invert(meshMatrix).transpose() : null;
  return unityWorker.getMeshData(
    file.fileIndex,
    pathId as PathId,
    mesh_data.sourceFileName || "",
    meshMatrix ? meshMatrix.toArray() : null,
    normalMatrix ? normalMatrix.toArray() : null,
  );
};

export const prefetchMeshData = (renderers: UnityObject[], lookup: MeshLookup) => {
  for (const renderer of renderers) {
    if (!renderer.mesh || renderer.transformedPositions || meshRequests.has(renderer)) continue;
    const request = requestMeshData(renderer, skinMeshMatrix(renderer, lookup));
    if (!request) continue;
    request.catch(() => {});
    meshRequests.set(renderer, request);
  }
};

export const meshInstanceKey = (renderer: object, meshId: unknown): string => {
  const { sourceFileName, variantId } = renderer as Record<string, JSONValue>;
  return `${String(meshId)}_${String(sourceFileName || "default")}_${String(variantId || "")}${placementKey(renderer)}`;
};

export async function instantiateMesh(
  params: MeshInstanceParams,
): Promise<Mesh | null> {
  const {
    renderer,
    scene,
    lookup,
    transformNodes,
    transformChildrenMap,
    skeletons,
    allUsedBones,
    meshBestRendererMap,
    sceneRoot,
  } = params;
  if (!renderer.mesh) {
    return null;
  }
  const mesh_data = renderer.mesh as never as MeshMeta;
  const go = renderer.m_GameObject as Record<string, JSONValue> | undefined;
  const goIdStr = String(go?.path_id || "");
  const filter = lookup.filtersByGo.get(goIdStr);
  const filterMesh = filter?.m_Mesh as Record<string, JSONValue> | undefined;
  const meshId =
    String(renderer.mesh_path_id || "") || String(filterMesh?.path_id || "");
  const key = meshInstanceKey(renderer, meshId);
  const isBest = meshBestRendererMap.get(key)?.renderer === renderer;
  const customMesh = new Mesh(
    String(renderer.name || mesh_data.name || `part_${renderer.path_id || ""}`),
    scene,
  );
  customMesh.alwaysSelectAsActiveMesh = true;
  if (renderer.initiallyEnabled === undefined) {
    renderer.initiallyEnabled = renderer.m_Enabled !== false;
  }
  customMesh.setEnabled(renderer.m_Enabled !== false);
  let activeSkeleton: Skeleton | null = null;
  let activeLocalToGlobal: Int32Array | null = null;
  customMesh.isVisible = isBest;
  customMesh.metadata = {
    gameObjectId: goIdStr,
    rendererPathId: String(renderer.path_id || ""),
    isBest,
    prefabVariant: renderer.prefabVariant,
    hiddenByObject: renderer.hiddenByObject === true,
    rendererDisabled: renderer.sourceEnabled === false && renderer.m_Enabled === false,
    rendererSource: { file: String(renderer.sourceFileName || ""), pathId: getRawPathId(renderer as never) },
  };
  const transform = lookup.transformsByGo.get(goIdStr);
  customMesh.metadata.transformPathId = String(transform?.path_id || "");
  const bonePathIds = renderer.bone_path_ids as string[] | undefined;
  const skinMatrix = skinMeshMatrix(renderer, lookup);
  const hasSkin = !!skinMatrix;
  const meshMatrix = skinMatrix ?? Matrix.Identity();
  if (transform) {
    if (!hasSkin) {
      const node = transformNodes.get(String(transform.path_id || ""));
      if (node) customMesh.parent = node;
    }
  } else {
    customMesh.parent = sceneRoot;
  }
  const pending = meshRequests.get(renderer);
  meshRequests.delete(renderer);
  if (!renderer.transformedPositions) {
    const request = pending ?? requestMeshData(renderer, skinMatrix);
    if (request) {
      const data = await request;
      if (data) {
        if (data.vertices) renderer.transformedPositions = data.vertices as never as JSONValue;
        if (data.normals) renderer.transformedNormals = data.normals as never as JSONValue;
        if (data.uv0) mesh_data.m_UV0 = data.uv0;
        if (data.uv1) mesh_data.m_UV1 = data.uv1;
        if (data.colors) mesh_data.m_Colors = data.colors;
        if (data.tangents) mesh_data.m_Tangents = data.tangents;
        if (data.indices) mesh_data.m_Indices = data.indices;
        if (data.shapeVertices) mesh_data.m_ShapeVertices = data.shapeVertices;
        if (data.skinIndices && data.skinWeights) {
          const count = Math.ceil(data.skinIndices.length / 4) * 4;
          const bones = new Uint32Array(count);
          const weights = new Float32Array(count);
          for (let i = 0; i < count; i++) {
            bones[i] = data.skinIndices[i] ?? 0;
            weights[i] = Math.round((data.skinWeights[i] ?? NaN) * 255.0);
          }
          mesh_data.skinBones = bones;
          mesh_data.skinWeights255 = weights;
        }
      }
    }
  }
  if (!mesh_data.skinBones && mesh_data.m_Skin && mesh_data.m_Skin.length > 0) {
    const bones = new Uint32Array(mesh_data.m_Skin.length * 4);
    const weights = new Float32Array(mesh_data.m_Skin.length * 4);
    mesh_data.m_Skin.forEach((skin, vi) => {
      for (let b = 0; b < 4; b++) {
        bones[vi * 4 + b] = skin.boneIndex[b];
        weights[vi * 4 + b] = skin.weight[b];
      }
    });
    mesh_data.skinBones = bones;
    mesh_data.skinWeights255 = weights;
  }
  const skinBones = mesh_data.skinBones;
  const skinWeights = mesh_data.skinWeights255;
  const skinCount = skinBones && skinWeights ? skinWeights.length / 4 : 0;
  let transformedPositions =
    (renderer.transformedPositions as unknown as Float32Array | undefined) || mesh_data.m_Vertices;
  let transformedNormals = (renderer.transformedNormals as unknown as Float32Array | undefined) || mesh_data.m_Normals;
  let transformedTangents = mesh_data.m_Tangents;
  if (!transformedPositions || transformedPositions.length === 0) {
    customMesh.dispose();
    return null;
  }
  if (!mesh_data.m_Indices || mesh_data.m_Indices.length === 0) {
    customMesh.dispose();
    return null;
  }
  const vertexCount =
    Math.floor(transformedPositions.length / 3) || (mesh_data.m_VertexCount ?? 0);
  if (hasSkin) {
    const skeletonData = createSkeletonForBones(
      bonePathIds,
      scene,
      lookup.transforms,
      transformNodes,
      transformChildrenMap,
      skeletons,
      allUsedBones,
    );
    if (skeletonData) {
      const { skeleton, boneMap, hierarchyRootId } = skeletonData;
      customMesh.skeleton = skeleton;
      (customMesh as { useDualQuaternionSkinning?: boolean }).useDualQuaternionSkinning = true;
      const ownAvatar = humanoidAvatarAboveGameObject(goIdStr) ?? (hierarchyRootId ? humanoidAvatarAboveTransform(String(hierarchyRootId)) : null);
      (skeleton as { avatar?: UnityObject | null }).avatar = ownAvatar ?? firstHumanoidAvatar(state.avatarsByPathId?.values());
      (skeleton as { avatarIsGenuine?: boolean }).avatarIsGenuine = ownAvatar !== null;
      const rootNode = transformNodes.get(hierarchyRootId);
      if (rootNode) customMesh.parent = hasSkin ? sceneRoot : rootNode;
      const pathHashToBone = pathHashesOf(skeleton);
      customMesh.metadata.hashToBoneMap = boneMap;
      let localToGlobal = new Int32Array(0);
      let bindCorrections: Array<Matrix | null> = [];
      let needsBindCorrection = false;
      if (mesh_data.m_BindPose) {
        localToGlobal = new Int32Array(mesh_data.m_BindPose.length);
        const invMeshMatrix = Matrix.Invert(meshMatrix);
        const rigParentId = String(
          (state.transformsByPathId.get(String(hierarchyRootId))?.m_Father as
            | Record<string, JSONValue>
            | undefined)?.path_id || "0",
        );
        const rigParentMatrix =
          rigParentId !== "0"
            ? getRelativeMatrix(rigParentId, rigParentId, state.transformsByPathId)
            : null;
        const withoutParent: Array<Matrix | null> = [];
        const withParent: Array<Matrix | null> = [];
        mesh_data.m_BindPose.forEach(
          (pose: { m?: number[] } | number[], i: number) => {
            let targetBone =
              bonePathIds && bonePathIds[i]
                ? boneMap.get(String(bonePathIds[i]))
                : null;
            if (targetBone) {
              localToGlobal[i] = skeleton.bones.indexOf(targetBone);
              const arr = ("m" in pose ? pose.m : pose) as number[];
              const bindPose = Matrix.FromArray(arr).transpose();
              const restAbsolute = Matrix.Invert(
                targetBone.getAbsoluteInverseBindMatrix(),
              );
              const correction = invMeshMatrix
                .multiply(bindPose)
                .multiply(restAbsolute);
              withoutParent[i] = correction;
              withParent[i] = rigParentMatrix
                ? correction.multiply(rigParentMatrix)
                : correction;
            } else {
              const missingId = bonePathIds ? bonePathIds[i] : "undefined";
              console.warn(
                `[main.ts] Mesh "${mesh_data.name}": local bone index ${i} (pathId: ${missingId}) not found in skeleton! Defaulting localToGlobal to 0.`,
              );
              localToGlobal[i] = 0;
            }
          },
        );
        const im = Matrix.IdentityReadOnly.m;
        const deviation = (corrections: Array<Matrix | null>) => {
          let total = 0;
          corrections.forEach((c) => {
            if (!c) return;
            for (let k = 0; k < 16; k++) total += Math.abs(c.m[k] - im[k]);
          });
          return total;
        };
        bindCorrections =
          rigParentMatrix && deviation(withParent) < deviation(withoutParent)
            ? withParent
            : withoutParent;
        if (rigParentMatrix && !renderer.skipBindPoseCorrection)
          customMesh.metadata.rigParent = { id: rigParentId, isDrawn: bindCorrections === withParent };
        needsBindCorrection = bindCorrections.some(
          (c) => !!c && c.m.some((v, k) => Math.abs(v - im[k]) > 1e-4),
        );
      }
      if (
        needsBindCorrection &&
        !renderer.skipBindPoseCorrection &&
        skinCount > 0
      ) {
        const srcPositions = transformedPositions as ArrayLike<number>;
        const srcNormals = transformedNormals as ArrayLike<number> | undefined;
        const outPositions = new Float32Array(srcPositions.length);
        const outNormals =
          srcNormals && srcNormals.length > 0
            ? new Float32Array(srcNormals.length)
            : null;
        const srcTangents = transformedTangents;
        const outTangents =
          srcTangents && srcTangents.length === srcPositions.length
            ? new Float32Array(srcTangents.length)
            : null;
        const g = new Vector3();
        const p = new Vector3(), n = new Vector3();
        const tp = new Vector3(), tn = new Vector3();
        for (let vi = 0; vi < skinCount; vi++) {
          const o = vi * 3;
          if (o + 2 >= srcPositions.length) continue;
          p.set(srcPositions[o], srcPositions[o + 1], srcPositions[o + 2]);
          if (outNormals) n.set(srcNormals![o], srcNormals![o + 1], srcNormals![o + 2]);
          if (outTangents) g.set(srcTangents![o], srcTangents![o + 1], srcTangents![o + 2]);
          let px = 0, py = 0, pz = 0, nx = 0, ny = 0, nz = 0, gx = 0, gy = 0, gz = 0, total = 0;
          for (let b = 0; b < 4; b++) {
            const w = skinWeights![vi * 4 + b];
            const correction = bindCorrections[skinBones![vi * 4 + b]];
            if (!(w > 0) || !correction) continue;
            Vector3.TransformCoordinatesToRef(p, correction, tp);
            px += tp.x * w; py += tp.y * w; pz += tp.z * w;
            if (outNormals) {
              Vector3.TransformNormalToRef(n, correction, tn);
              nx += tn.x * w; ny += tn.y * w; nz += tn.z * w;
            }
            if (outTangents) {
              Vector3.TransformNormalToRef(g, correction, tn);
              gx += tn.x * w; gy += tn.y * w; gz += tn.z * w;
            }
            total += w;
          }
          if (total <= 0) {
            outPositions.set([p.x, p.y, p.z], o);
            if (outNormals) outNormals.set([n.x, n.y, n.z], o);
            if (outTangents) outTangents.set([g.x, g.y, g.z], o);
            continue;
          }
          outPositions[o] = px / total;
          outPositions[o + 1] = py / total;
          outPositions[o + 2] = pz / total;
          if (outNormals) {
            const len = Math.hypot(nx, ny, nz) || 1;
            outNormals[o] = nx / len;
            outNormals[o + 1] = ny / len;
            outNormals[o + 2] = nz / len;
          }
          if (outTangents) {
            outTangents[o] = gx / total;
            outTangents[o + 1] = gy / total;
            outTangents[o + 2] = gz / total;
          }
        }
        transformedPositions = outPositions as never;
        if (outNormals) transformedNormals = outNormals as never;
        if (outTangents) transformedTangents = outTangents;
      }
      customMesh.metadata.skin = skinPose(
        skeleton,
        localToGlobal,
        meshMatrix,
        needsBindCorrection && !renderer.skipBindPoseCorrection ? bindCorrections : [],
      );
      activeSkeleton = skeleton;
      activeLocalToGlobal = localToGlobal;
      if (skinCount > 0) {
        const indices = new Float32Array(skinCount * 4);
        const weights = new Float32Array(skinCount * 4);
        for (let o = 0; o < indices.length; o += 4) {
          const w0 = skinWeights![o] / 255.0;
          const w1 = skinWeights![o + 1] / 255.0;
          const w2 = skinWeights![o + 2] / 255.0;
          const w3 = skinWeights![o + 3] / 255.0;
          const total = w0 + w1 + w2 + w3;
          const normalized = total > 0.001 ? [w0 / total, w1 / total, w2 / total, w3 / total] : [1, 0, 0, 0];
          for (let b = 0; b < 4; b++) {
            indices[o + b] = normalized[b] > 0 ? (localToGlobal[skinBones![o + b]] ?? 0) : 0;
            weights[o + b] = normalized[b];
          }
        }
        customMesh.setVerticesData(VertexBuffer.MatricesIndicesKind, indices, false);
        customMesh.setVerticesData(VertexBuffer.MatricesWeightsKind, weights, false);
      }
      const hashToBoneMap = new Map<string, Bone>();
      bonePathIds.forEach((id: string | number | null | undefined, i: number) => {
        const bone = boneMap.get(String(id));
        if (bone && mesh_data.m_BoneNameHashes?.[i]) {
          hashToBoneMap.set(normalizeHash(mesh_data.m_BoneNameHashes[i]), bone);
        }
      });
      pathHashToBone.forEach((bone, hash) => {
        hashToBoneMap.set(hash, bone);
      });
      customMesh.metadata.hashToBoneMap = hashToBoneMap;
    }
  }
  let transformedIndices = mesh_data.m_Indices;
  const subMeshDefinitions: Array<{
    materialIndex: number;
    indexStart: number;
    indexCount: number;
    boneIndex: number;
    triangles: Array<[number, number, number]>;
  }> = [];
  const indexSize = mesh_data.m_IndexFormat === 1 ? 4 : 2;
  if (mesh_data.m_SubMeshes && mesh_data.m_SubMeshes.length > 0) {
    if (skinCount > 0 && activeSkeleton && activeLocalToGlobal && activeLocalToGlobal.length > 0) {
      const vertexDominantBone = new Int32Array(vertexCount);
      vertexDominantBone.fill(-1);
      for (let vi = 0; vi < skinCount && vi < vertexDominantBone.length; vi++) {
        let maxWeight = -1;
        let bestBoneLocalIdx = 0;
        for (let b = 0; b < 4; b++) {
          if (skinWeights![vi * 4 + b] > maxWeight) {
            maxWeight = skinWeights![vi * 4 + b];
            bestBoneLocalIdx = skinBones![vi * 4 + b];
          }
        }
        vertexDominantBone[vi] = activeLocalToGlobal![bestBoneLocalIdx] ?? -1;
      }
      const newIndices: number[] = [];
      mesh_data.m_SubMeshes.forEach((sub, si: number) => {
        if (!sub || sub.topology !== 0) return;
        const start = sub.firstByte ? Math.floor(sub.firstByte / indexSize) : 0;
        let count = sub.indexCount;
        if (start >= 0 && count !== undefined && count > 0) {
          const triCount = Math.floor(count / 3);
          const triGroups = new Map<number, number[]>();
          for (let t = 0; t < triCount; t++) {
            const v0 = mesh_data.m_Indices![start + t * 3];
            const v1 = mesh_data.m_Indices![start + t * 3 + 1];
            const v2 = mesh_data.m_Indices![start + t * 3 + 2];
            const b0 = vertexDominantBone[v0] ?? -1;
            const b1 = vertexDominantBone[v1] ?? -1;
            const b2 = vertexDominantBone[v2] ?? -1;
            let dominantBone = b0;
            if (b0 === b1 || b0 === b2) {
              dominantBone = b0;
            } else if (b1 === b2) {
              dominantBone = b1;
            }
            if (!triGroups.has(dominantBone)) {
              triGroups.set(dominantBone, []);
            }
            triGroups.get(dominantBone)!.push(t);
          }
          triGroups.forEach((triOffsets, boneIndex) => {
            const subMeshStart = newIndices.length;
            const subMeshCount = triOffsets.length * 3;
            triOffsets.forEach((t) => {
              newIndices.push(
                mesh_data.m_Indices![start + t * 3],
                mesh_data.m_Indices![start + t * 3 + 1],
                mesh_data.m_Indices![start + t * 3 + 2]
              );
            });
            subMeshDefinitions.push({
              materialIndex: si,
              indexStart: subMeshStart,
              indexCount: subMeshCount,
              boneIndex,
              triangles: triangleRuns(si, triOffsets)
            });
          });
        }
      });
      transformedIndices = new Uint32Array(newIndices);
    } else {
      mesh_data.m_SubMeshes.forEach((sub, si: number) => {
        if (!sub || sub.topology !== 0) return;
        const start = sub.firstByte ? Math.floor(sub.firstByte / indexSize) : 0;
        let count = sub.indexCount;
        if (start >= 0 && count !== undefined && count > 0) {
          subMeshDefinitions.push({
            materialIndex: si,
            indexStart: start,
            indexCount: count - (count % 3),
            boneIndex: -1,
            triangles: [[si, 0, Math.floor(count / 3)]]
          });
        }
      });
    }
  }
  if (mesh_data.m_SubMeshes && mesh_data.m_SubMeshes.length > 0 && subMeshDefinitions.length === 0) {
    customMesh.dispose();
    return null;
  }
  const vertexData = new VertexData();
  vertexData.positions = transformedPositions;
  vertexData.indices = transformedIndices;
  if (transformedNormals) vertexData.normals = transformedNormals;
  if (mesh_data.m_UV0) vertexData.uvs = mesh_data.m_UV0;
  if (mesh_data.m_UV1) vertexData.uvs2 = mesh_data.m_UV1;
  vertexData.applyToMesh(customMesh, renderer.isClothed === true);
  if (mesh_data.m_Colors && mesh_data.m_Colors.length === transformedPositions.length / 3 * 4)
    customMesh.setVerticesData(UNITY_COLOR_KIND, mesh_data.m_Colors, false, 4);
  if (transformedTangents && transformedTangents.length === transformedPositions.length)
    customMesh.setVerticesData(UNITY_TANGENT_KIND, transformedTangents, false, 3);
  const hasNormals = transformedNormals && transformedNormals.length > 0;
  if (!hasNormals) {
    customMesh.createNormals(true);
  }
  if (mesh_data.m_Shapes?.channels && mesh_data.m_Shapes.channels.length > 0) {
    const morphManager = new MorphTargetManager(scene);
    morphManager.areUpdatesFrozen = true;
    customMesh.morphTargetManager = morphManager;
    const baseNormals = customMesh.getVerticesData(VertexBuffer.NormalKind);
    const shapeNormalMatrix = Matrix.Invert(meshMatrix).transpose();
    const shapeHasNormals = (shape: { hasNormals?: boolean | number }) =>
      shape.hasNormals !== false && shape.hasNormals !== 0;
    const morphNormals =
      !!baseNormals &&
      baseNormals.length === transformedPositions.length &&
      (mesh_data.m_Shapes.shapes ?? []).some(shapeHasNormals);
    mesh_data.m_Shapes.channels.forEach((rawChannel: Record<string, JSONValue> | null, channelIdx: number) => {
      const channel = rawChannel as { name?: string; frameCount?: number; frameIndex?: number } | null;
      if (channel && channel.frameCount && channel.frameCount > 0 && channel.frameIndex !== undefined && mesh_data.m_Shapes) {
        const shapes = mesh_data.m_Shapes.shapes;
        const vertices = mesh_data.m_ShapeVertices;
        if (shapes && vertices) {
          const shape = shapes[channel.frameIndex + channel.frameCount - 1];
          if (shape && shape.vertexCount !== undefined && shape.firstVertex !== undefined) {
            const target = new MorphTarget(channel.name || `shape_${channelIdx}`, 0, scene);
            const targetPositions = new Float32Array(transformedPositions.length);
            targetPositions.set(transformedPositions);
            const targetNormals = morphNormals ? new Float32Array(baseNormals!) : null;
            const applyNormals = !!targetNormals && shapeHasNormals(shape);
            const delta = new Vector3();
            const deltaOut = new Vector3();
            const normalDelta = new Vector3();
            for (let i = 0; i < shape.vertexCount; i++) {
              const entry: number = (shape.firstVertex + i) * 7;
              if (entry + 6 < vertices.length && vertices[entry] >= 0) {
                const vIdx = vertices[entry] * 3;
                if (vIdx < targetPositions.length) {
                  delta.set(
                    vertices[entry + 1],
                    vertices[entry + 2],
                    vertices[entry + 3],
                  );
                  const transformedDelta = Vector3.TransformNormalToRef(
                    delta,
                    meshMatrix,
                    deltaOut,
                  );
                  targetPositions[vIdx] += transformedDelta.x;
                  targetPositions[vIdx + 1] += transformedDelta.y;
                  targetPositions[vIdx + 2] += transformedDelta.z;
                  if (targetNormals && applyNormals) {
                    normalDelta.set(
                      vertices[entry + 4],
                      vertices[entry + 5],
                      vertices[entry + 6],
                    );
                    Vector3.TransformNormalToRef(normalDelta, shapeNormalMatrix, normalDelta);
                    const nx = targetNormals[vIdx] + normalDelta.x;
                    const ny = targetNormals[vIdx + 1] + normalDelta.y;
                    const nz = targetNormals[vIdx + 2] + normalDelta.z;
                    const len = Math.hypot(nx, ny, nz) || 1;
                    targetNormals[vIdx] = nx / len;
                    targetNormals[vIdx + 1] = ny / len;
                    targetNormals[vIdx + 2] = nz / len;
                  }
                }
              }
            }
            target.setPositions(targetPositions);
            if (targetNormals) target.setNormals(targetNormals);
            const weights = renderer.m_BlendShapeWeights as number[] | undefined;
            if (
              weights &&
              weights[channelIdx] !== undefined
            ) {
              target.influence = weights[channelIdx] / 100.0;
            }
            morphManager.addTarget(target);
          }
        }
      }
    });
    morphManager.areUpdatesFrozen = false;
  }
  const textures = [...((renderer.textures as Array<{ texture?: { path_id?: string }; path_id?: string; transparent?: boolean | null; materialId?: string; hasSides?: boolean } | null>) || [])];
  textures.forEach((texture, materialIndex) => {
    const flip = highlightOf(texture as Parameters<typeof highlightOf>[0])?.flip;
    const uvs = flip && customMesh.getVerticesData(VertexBuffer.UVKind);
    const split = uvs && splitHighlightSides(uvs, transformedIndices!, subMeshDefinitions.filter((def) => def.materialIndex === materialIndex), flip);
    if (!split) return;
    customMesh.setVerticesData(VertexBuffer.UVKind, split);
    textures[materialIndex] = { ...texture, hasSides: true };
  });
  const textureIdsKey = textures
    .map((t) => {
      if (!t) return "0";
      const id = t.texture ? t.texture.path_id : t.path_id;
      const alpha = t.transparent === true ? "1" : t.transparent === false ? "0" : "?";
      return `${id}:${alpha}${t.materialId ? `:${t.materialId}` : ""}${t.hasSides ? ":sides" : ""}`;
    })
    .join(",")
    .concat(renderer.lightmapKey ? `|${renderer.lightmapKey}` : "");
  if (subMeshDefinitions.length > 1) {
    if (textures.length > 0) {
      customMesh.material = await createMultiMaterial(
        textures,
        textureIdsKey,
        mesh_data.m_SubMeshes as never as UnityObject[],
        mesh_data.name || "",
        scene,
        state.materialCache,
        state.textureCache,
      );
    } else {
      customMesh.material = await createMaterial(
        textures,
        textureIdsKey,
        scene,
        state.materialCache,
        state.textureCache,
      );
    }
    customMesh.subMeshes = [];
    subMeshDefinitions.forEach((def) => {
      const subMesh = new SubMesh(
        def.materialIndex,
        0,
        vertexCount,
        def.indexStart,
        def.indexCount,
        customMesh,
      );
      if (def.boneIndex !== -1 && activeSkeleton) {
        const bone = activeSkeleton.bones[def.boneIndex];
        if (bone) {
          const boneName = bone.name;
          const cleanedName = boneName.split(/[\/:]/).pop() || boneName;
          (subMesh as any).friendlyName = cleanedName;
        }
      }
    });
    customMesh.metadata.originalSubMeshes = [...customMesh.subMeshes];
    customMesh.metadata.subMeshTriangles = subMeshDefinitions.map((def) => def.triangles);
  } else {
    customMesh.material = await createMaterial(
      textures,
      textureIdsKey,
      scene,
      state.materialCache,
      state.textureCache,
    );
    const def = subMeshDefinitions[0];
    if (def && (def.indexStart !== 0 || def.indexCount !== transformedIndices!.length)) {
      customMesh.subMeshes = [];
      new SubMesh(0, 0, vertexCount, def.indexStart, def.indexCount, customMesh);
    }
  }
  addUnityRain(customMesh, scene);
  return customMesh;
}
