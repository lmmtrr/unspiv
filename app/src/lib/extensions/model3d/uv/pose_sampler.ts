import type { Bone } from "@babylonjs/core/Bones/bone";
import type { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { followingAttachments } from "./animation_system";
import { applyConstraints, applyConstraintTracks, constrainedChannels, type Constraint } from "./constraints";
import type { DynamicBoneSystem } from "./dynamic_bone";
import { applyBoneCurves } from "./bone_curves";
import { applyCurveSpaces } from "./curve_space";
import type { GenericPartAttachment } from "./bone_system";
import { applyMuscles } from "./humanoid_pose";
import { applyTwinFollowers, twinFollowerNodes } from "./twin_follow";
import { advancePhysics, physicsNodes, settlePhysics, warmUpClip } from "./physics_bake";
import type { AnimationData } from "./types";

type Key<T> = { frame: number; value: T };

export interface NodeKeys {
  posKeys: Key<Vector3>[];
  rotKeys: Key<Quaternion>[];
  scaleKeys: Key<Vector3>[];
}

const isStill = (keys: Key<Vector3>[]): boolean => keys.every((k) => k.value.equalsWithEpsilon(keys[0].value, 1e-6));

export const createPoser = (
  animData: AnimationData,
  genericAttachments: GenericPartAttachment[],
  constraints: Constraint[],
  footIk: boolean,
): { evaluate: (frame: number) => void; attachmentNodes: Set<TransformNode> } => {
  const attachments = followingAttachments(genericAttachments, animData);
  const attachmentNodes = new Set<TransformNode>(
    attachments.map((a) => a.partNode),
  );
  const attachMat1 = new Matrix();
  const attachMat2 = new Matrix();
  const attachMat3 = new Matrix();
  const attachScale = new Vector3();
  const attachRot = new Quaternion();
  const attachPos = new Vector3();
  const preparedSkeletons = new Set<Skeleton>();
  const applyAttachments = () => {
    if (attachments.length === 0) return;
    preparedSkeletons.clear();
    attachments.forEach(
      ({
        partNode,
        humanBone,
        partBindAbsolute,
        humanBoneBindAbsolute,
      }) => {
        const humanSkeleton = humanBone.getSkeleton();
        if (!preparedSkeletons.has(humanSkeleton)) {
          humanSkeleton.prepare(true);
          preparedSkeletons.add(humanSkeleton);
        }
        humanBoneBindAbsolute.invertToRef(attachMat1);
        partBindAbsolute.multiplyToRef(attachMat1, attachMat2);
        attachMat2.multiplyToRef(
          humanBone.getAbsoluteMatrix(),
          attachMat3,
        );
        attachMat3.decompose(attachScale, attachRot, attachPos);
        partNode.position.copyFrom(attachPos);
        if (!partNode.rotationQuaternion) {
          partNode.rotationQuaternion = attachRot.clone();
        } else {
          partNode.rotationQuaternion.copyFrom(attachRot);
        }
      },
    );
  };
  const evaluate = (frame: number) => {
    animData.bones.forEach((boneData, bone) => {
      if (boneData.space) return;
      const node =
        "getTransformNode" in bone
          ? (bone as Bone).getTransformNode()
          : (bone as TransformNode);
      if (!node) return;
      applyBoneCurves(bone, boneData, frame);
    });
    applyMuscles(animData, frame, footIk);
    applyCurveSpaces(animData, frame);
    applyAttachments();
    applyTwinFollowers(animData);
    applyConstraintTracks(animData, frame);
    applyConstraints(constraints);
  };
  return { evaluate, attachmentNodes };
};

export const sampleAnimation = (
  animData: AnimationData,
  genericAttachments: GenericPartAttachment[],
  restoreTime: number | null,
  systems: DynamicBoneSystem[] = [],
  loop = false,
  constraints: Constraint[] = [],
  footIk = false,
): Map<TransformNode, NodeKeys> => {
  const frameRate = animData.frameRate || 24;
  const maxFrame = animData.maxFrame || 1;
  const { evaluate: evaluateFrame, attachmentNodes } = createPoser(animData, genericAttachments, constraints, footIk);
  const animatedNodes = new Set<TransformNode>();
  animData.bones.forEach((_, bone) => {
    const node =
      "getTransformNode" in bone
        ? (bone as Bone).getTransformNode()
        : (bone as TransformNode);
    if (node) animatedNodes.add(node as TransformNode);
  });
  animData.muscles.forEach((_, bone) => {
    const node =
      "getTransformNode" in bone
        ? (bone as Bone).getTransformNode()
        : (bone as TransformNode);
    if (node) animatedNodes.add(node as TransformNode);
  });
  attachmentNodes.forEach((node) => animatedNodes.add(node));
  const nodeKeys = new Map<TransformNode, NodeKeys>();
  animatedNodes.forEach((node) => {
    nodeKeys.set(node, { posKeys: [], rotKeys: [], scaleKeys: [] });
  });
  const channelFlags = new Map<
    TransformNode,
    { hasPos: boolean; hasRot: boolean; hasScale: boolean }
  >();
  animatedNodes.forEach((node) => {
    const isAttachment = attachmentNodes.has(node);
    channelFlags.set(node, {
      hasPos: isAttachment,
      hasRot: isAttachment,
      hasScale: false,
    });
  });
  animData.bones.forEach((boneData, bone) => {
    const bNode =
      "getTransformNode" in bone
        ? (bone as Bone).getTransformNode()
        : (bone as TransformNode);
    const flags = bNode && channelFlags.get(bNode as TransformNode);
    if (!flags) return;
    if (boneData.space) Object.assign(flags, { hasPos: true, hasRot: true, hasScale: true });
    if (boneData.position.x || boneData.position.y || boneData.position.z)
      flags.hasPos = true;
    if (
      boneData.rotation.x ||
      boneData.rotation.y ||
      boneData.rotation.z ||
      boneData.rotation.w
    )
      flags.hasRot = true;
    if (boneData.scale.x || boneData.scale.y || boneData.scale.z)
      flags.hasScale = true;
  });
  animData.muscles.forEach((muscleCurves, bone) => {
    const bNode =
      "getTransformNode" in bone
        ? (bone as Bone).getTransformNode()
        : (bone as TransformNode);
    const flags = bNode && channelFlags.get(bNode as TransformNode);
    if (!flags) return;
    flags.hasRot = true;
    if (
      muscleCurves.some(
        (mc) => mc.humanBoneIndex === 0 && mc.axis.startsWith("pos_"),
      )
    )
      flags.hasPos = true;
  });
  constraints.forEach((constraint) => {
    const { node } = constraint;
    const added = constrainedChannels(constraint);
    animatedNodes.add(node);
    if (!nodeKeys.has(node)) nodeKeys.set(node, { posKeys: [], rotKeys: [], scaleKeys: [] });
    const flags = channelFlags.get(node) ?? { hasPos: false, hasRot: false, hasScale: false };
    channelFlags.set(node, { hasPos: flags.hasPos || added.hasPos, hasRot: flags.hasRot || added.hasRot, hasScale: flags.hasScale || added.hasScale });
  });
  twinFollowerNodes(animData).forEach((node) => {
    animatedNodes.add(node);
    if (!nodeKeys.has(node)) nodeKeys.set(node, { posKeys: [], rotKeys: [], scaleKeys: [] });
    channelFlags.set(node, { hasPos: true, hasRot: true, hasScale: channelFlags.get(node)?.hasScale ?? false });
  });
  const swinging = physicsNodes(systems);
  const freePositions = new Set<TransformNode>();
  swinging.forEach((node) => {
    animatedNodes.add(node);
    if (!nodeKeys.has(node)) nodeKeys.set(node, { posKeys: [], rotKeys: [], scaleKeys: [] });
    const flags = channelFlags.get(node) ?? { hasPos: false, hasRot: false, hasScale: false };
    if (!flags.hasPos) freePositions.add(node);
    channelFlags.set(node, { ...flags, hasPos: true, hasRot: true });
  });
  if (systems.length > 0) warmUpClip(systems, frameRate, maxFrame, loop, evaluateFrame);
  for (let f = 0; f <= maxFrame; f++) {
    if (systems.length > 0) advancePhysics(systems, 1 / frameRate, () => evaluateFrame(f));
    else evaluateFrame(f);
    animatedNodes.forEach((node) => {
      const keys = nodeKeys.get(node)!;
      const { hasPos, hasRot, hasScale } = channelFlags.get(node)!;
      if (hasPos) {
        keys.posKeys.push({ frame: f, value: node.position.clone() });
      }
      if (hasRot) {
        const q = node.rotationQuaternion
          ? node.rotationQuaternion.clone()
          : Quaternion.FromEulerVector(node.rotation);
        keys.rotKeys.push({ frame: f, value: q });
      }
      if (hasScale) {
        keys.scaleKeys.push({ frame: f, value: node.scaling.clone() });
      }
    });
  }
  freePositions.forEach((node) => {
    const keys = nodeKeys.get(node)!;
    if (isStill(keys.posKeys)) keys.posKeys = [];
  });
  const restore = () => {
    if (restoreTime !== null) evaluateFrame(restoreTime * frameRate);
  };
  if (systems.length > 0) {
    settlePhysics(systems, restore);
    systems.forEach((s) => s.initTransforms());
  }
  restore();
  return nodeKeys;
};
