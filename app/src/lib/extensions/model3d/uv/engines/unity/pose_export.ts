import type { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Matrix } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import type { NodeKeys } from "../../pose_sampler";
import { ClipWriter, morphTargetsOf, packKeys, type PoseRequest } from "../../pose_request";
import { isEverVisible } from "../../property_tracks";
import type { AnimationData } from "../../types";

interface Source {
  file: string;
  pathId: string;
}

export interface UnityPose {
  nodes: Array<Source & { parent: number | null; translation: number[]; rotation: number[]; scale: number[] }>;
  parts: Array<Source & {
    triangles: Array<[number, number, number]> | null;
    skin: { nodes: number[]; bindPoses: number[] } | null;
    weights: Array<[string, number]>;
  }>;
}

const isStored = (source: Source | undefined): source is Source => !!source?.file && /^-?\d+$/.test(source.pathId);

const isShown = (mesh: Mesh, animation: AnimationData | null): boolean => {
  const track = animation?.visibility?.get(mesh);
  return !mesh.metadata?.isOutlineHull && mesh.isEnabled() && (track ? isEverVisible(track) : mesh.isVisible) && mesh.subMeshes.length > 0;
};

const visibleTriangles = (mesh: Mesh): Array<[number, number, number]> | null => {
  const all: SubMesh[] = mesh.metadata.originalSubMeshes ?? mesh.subMeshes;
  if (mesh.subMeshes.length === all.length) return null;
  return all.flatMap((sub, i) => (mesh.subMeshes.includes(sub) ? (mesh.metadata.subMeshTriangles?.[i] ?? []) : []));
};

const rotationOf = ({ initialRotationQuaternion: q, initialRotation: r }: { initialRotationQuaternion: Quaternion | null; initialRotation: Vector3 | null }) => {
  const rotation = q ?? r?.toQuaternion();
  return rotation ? [rotation.x, rotation.y, rotation.z, rotation.w] : [0, 0, 0, 1];
};

export const collectUnityPose = (
  meshes: Mesh[],
  transformNodes: TransformNode[],
  animation: AnimationData | null,
  sampled: Map<TransformNode, NodeKeys>,
  overridden: ReadonlySet<MorphTarget>,
): PoseRequest<UnityPose> | null => {
  const shown = meshes.filter((mesh) => isShown(mesh, animation));
  if (shown.length === 0 || !shown.every((m) => isStored(m.metadata?.rendererSource)) || !transformNodes.every((n) => isStored(n.metadata?.source))) return null;
  const indexOf = new Map<unknown, number>(transformNodes.map((node, i) => [node, i]));
  const nodes = transformNodes.map((node) => {
    const still = animation ? undefined : sampled.get(node);
    return {
      ...(node.metadata.source as Source),
      parent: indexOf.get(node.parent) ?? null,
      translation: (still?.posKeys[0]?.value ?? node.metadata.initialPosition).asArray() as number[],
      rotation: still?.rotKeys[0]?.value.asArray() ?? rotationOf(node.metadata),
      scale: (still?.scaleKeys[0]?.value ?? node.metadata.initialScaling).asArray() as number[],
    };
  });
  const skinOf = (mesh: Mesh) => {
    const skin = mesh.metadata.skin as { nodes: Array<TransformNode | null>; bindPoses: Matrix[] } | undefined;
    return skin ? { nodes: skin.nodes.map((n) => indexOf.get(n) ?? -1), bindPoses: skin.bindPoses.flatMap((m) => [...m.m]) } : null;
  };
  const parts = shown.map((mesh) => ({
    ...(mesh.metadata.rendererSource as Source),
    triangles: visibleTriangles(mesh),
    skin: skinOf(mesh),
    weights: morphTargetsOf(mesh).map((t): [string, number] => [t.name, t.influence]),
  }));
  if (parts.some((p) => p.skin?.nodes.includes(-1))) return null;
  if (!animation) return { pose: { nodes, parts }, clip: null, values: [] };
  const writer = new ClipWriter(animation);
  sampled.forEach(({ posKeys, rotKeys, scaleKeys }, target) => {
    const node = indexOf.get(target);
    if (node === undefined) return;
    if (posKeys.length > 0) writer.add({ node }, "translation", 3, packKeys(posKeys, 3));
    if (rotKeys.length > 0) writer.add({ node }, "rotation", 4, packKeys(rotKeys, 4));
    if (scaleKeys.length > 0) writer.add({ node }, "scale", 3, packKeys(scaleKeys, 3));
  });
  shown.forEach((mesh, part) => writer.addMorphs(part, morphTargetsOf(mesh), animation, overridden));
  return { pose: { nodes, parts }, clip: writer.clip, values: writer.values };
};
