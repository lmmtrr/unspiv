import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { NodeKeys } from "../../pose_sampler";
import { ClipWriter, morphTargetsOf, packKeys, type Channel, type Curve, type PoseRequest } from "../../pose_request";
import type { AnimationBoneData, AnimationData } from "../../types";

export interface UnrealPose {
  parts: Array<{ mesh: string; hidden: number[]; weights: number[]; pose: Array<[number, number[]]> }>;
}

const hiddenSections = (mesh: Mesh): number[] => {
  const all: SubMesh[] = mesh.metadata?.originalSubMeshes ?? mesh.subMeshes;
  return all.map((_, i) => i).filter((i) => !mesh.isEnabled() || !mesh.subMeshes.includes(all[i]));
};

const boneChannels = ({ position: p, rotation: r, scale: s, initialPos, initialScale }: AnimationBoneData): Array<[Channel, Curve[]]> => [
  ["translation", [{ keys: p.x, rest: initialPos?.x ?? 0 }, { keys: p.y, rest: initialPos?.y ?? 0 }, { keys: p.z, rest: initialPos?.z ?? 0 }]],
  ["rotation", [{ keys: r.x, rest: 0 }, { keys: r.y, rest: 0 }, { keys: r.z, rest: 0 }, { keys: r.w, rest: 1 }]],
  ["scale", [{ keys: s.x, rest: initialScale?.x ?? 1 }, { keys: s.y, rest: initialScale?.y ?? 1 }, { keys: s.z, rest: initialScale?.z ?? 1 }]],
];

const stillPose = (mesh: Mesh, sampled: Map<TransformNode, NodeKeys>): Array<[number, number[]]> =>
  (mesh.skeleton?.bones ?? []).flatMap((bone, node): Array<[number, number[]]> => {
    const linked = bone.getTransformNode();
    const key = linked && sampled.get(linked)?.rotKeys[0];
    return key ? [[node, key.value.asArray()]] : [];
  });

export const collectUnrealPose = (
  meshes: Mesh[],
  animation: AnimationData | null,
  sampled: Map<TransformNode, NodeKeys>,
  overridden: ReadonlySet<MorphTarget>,
): PoseRequest<UnrealPose> => {
  const sources = meshes.filter((m) => m.metadata?.unrealPath && !m.metadata.isOutlineHull);
  const parts = sources.map((m) => ({
    mesh: m.metadata.unrealPath as string,
    hidden: hiddenSections(m),
    weights: morphTargetsOf(m).map((t) => t.influence),
    pose: animation ? [] : stillPose(m, sampled),
  }));
  if (!animation) return { pose: { parts }, clip: null, values: [] };
  const writer = new ClipWriter(animation);
  sources.forEach((m, part) => {
    m.skeleton?.bones.forEach((bone, node) => {
      const linked = bone.getTransformNode();
      if (!linked) return;
      const data = animation.bones.get(linked);
      const rotation = sampled.get(linked)?.rotKeys;
      if (rotation?.length) writer.add({ part, node }, "rotation", 4, packKeys(rotation, 4));
      if (!data) return;
      boneChannels(data).forEach(([channel, curves]) => {
        if (channel === "rotation" && rotation?.length) return;
        if (curves.some((c) => c.keys)) writer.addCurves({ part, node }, channel, curves);
      });
    });
    writer.addMorphs(part, morphTargetsOf(m), animation, overridden);
  });
  return { pose: { parts }, clip: writer.clip, values: writer.values };
};
