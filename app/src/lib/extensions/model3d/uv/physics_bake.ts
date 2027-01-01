import type { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { applyConstraints, constrainedChannels, type Constraint } from "./constraints";
import type { DynamicBoneSystem } from "./dynamic_bone";
import type { NodeKeys } from "./pose_sampler";

const STEP = 1 / 60;
const MAX_ADVANCE = 1 / 30;
const SETTLE_SECONDS = 2;

export const physicsNodes = (systems: DynamicBoneSystem[]): Set<TransformNode> => new Set(systems.flatMap((s) => s.nodes));

export const advancePhysics = (systems: DynamicBoneSystem[], seconds: number, pose: () => void) => {
  const count = Math.max(1, Math.ceil(seconds / MAX_ADVANCE - 1e-6));
  for (let i = 0; i < count; i++) {
    systems.forEach((s) => s.initTransforms());
    pose();
    systems.forEach((s) => s.update(seconds / count + 1e-9));
  }
};

export const settlePhysics = (systems: DynamicBoneSystem[], pose: () => void) => {
  systems.forEach((s) => s.initTransforms());
  pose();
  systems.forEach((s) => s.reset());
  for (let i = 0; i < SETTLE_SECONDS / STEP; i++) advancePhysics(systems, STEP, pose);
};

export const warmUpClip = (systems: DynamicBoneSystem[], frameRate: number, maxFrame: number, loop: boolean, pose: (frame: number) => void) => {
  if (!loop || maxFrame <= 1) return settlePhysics(systems, () => pose(0));
  const count = Math.ceil(SETTLE_SECONDS * frameRate);
  const frameAt = (i: number) => (((-i % maxFrame) + maxFrame) % maxFrame);
  systems.forEach((s) => s.initTransforms());
  pose(frameAt(count));
  systems.forEach((s) => s.reset());
  for (let i = count; i > 0; i--) advancePhysics(systems, 1 / frameRate, () => pose(frameAt(i)));
};

export const sampleRestPose = (systems: DynamicBoneSystem[], constraints: Constraint[] = []): Map<TransformNode, NodeKeys> => {
  const keys = new Map<TransformNode, NodeKeys>();
  applyConstraints(constraints);
  for (const constraint of constraints) {
    const { node } = constraint;
    const { hasPos, hasRot, hasScale } = constrainedChannels(constraint);
    const known = keys.get(node) ?? { posKeys: [], rotKeys: [], scaleKeys: [] };
    if (hasPos) known.posKeys = [{ frame: 0, value: node.position.clone() }];
    if (hasRot) known.rotKeys = [{ frame: 0, value: node.rotationQuaternion?.clone() ?? node.rotation.toQuaternion() }];
    if (hasScale) known.scaleKeys = [{ frame: 0, value: node.scaling.clone() }];
    keys.set(node, known);
  }
  if (systems.length === 0) return keys;
  settlePhysics(systems, () => applyConstraints(constraints));
  for (const node of physicsNodes(systems)) {
    keys.set(node, {
      posKeys: [{ frame: 0, value: node.position.clone() as Vector3 }],
      rotKeys: [{ frame: 0, value: (node.rotationQuaternion?.clone() ?? node.rotation.toQuaternion()) as Quaternion }],
      scaleKeys: keys.get(node)?.scaleKeys ?? [],
    });
  }
  systems.forEach((s) => s.initTransforms());
  return keys;
};
