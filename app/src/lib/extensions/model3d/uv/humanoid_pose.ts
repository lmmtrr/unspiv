import type { Bone } from "@babylonjs/core/Bones/bone";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { interpolate } from "./animation_interpolator";
import { createHumanBody, GOAL_SIZE, placeHips, reachFeet, type HumanBody } from "./humanoid_body";
import { applyHumanoidRotation, getBonePathForHumanBone } from "./humanoid_system";
import type { AnimationData, UnityObject } from "./types";

type Pending = { target: Bone | TransformNode; node: TransformNode; values: Record<string, number>; avatar: UnityObject };

const BODY_AXES = ["pos_x", "pos_y", "pos_z", "quat_x", "quat_y", "quat_z", "quat_w"];
const UPPER_CHEST = 9;
const bodies = new WeakMap<TransformNode, { avatar: UnityObject; body: HumanBody | null }>();

const publicBone = (bone: number): number => (bone < UPPER_CHEST ? bone : bone === UPPER_CHEST ? 54 : bone - 1);

const bodyOf = (avatar: UnityObject, hips: TransformNode): HumanBody | null => {
  const known = bodies.get(hips);
  if (known?.avatar === avatar) return known.body;
  const byName = new Map<string, TransformNode>();
  hips.getChildTransformNodes(false).forEach((node) => {
    if (!byName.has(node.name)) byName.set(node.name, node);
  });
  const body = createHumanBody(avatar, hips, (bone) => byName.get(getBonePathForHumanBone(avatar, publicBone(bone))?.split("/").pop() ?? "") ?? null);
  bodies.set(hips, { avatar, body });
  return body;
};

const applyBody = ({ target, node, values, avatar }: Pending, footIk: boolean): void => {
  const body = BODY_AXES.every((axis) => values[axis] !== undefined) ? bodyOf(avatar, node) : null;
  const rotation = new Quaternion(values.quat_x, values.quat_y, values.quat_z, values.quat_w);
  const pose = body && rotation.length() > 1e-6 ? { position: new Vector3(values.pos_x, values.pos_y, values.pos_z), rotation: rotation.normalize() } : null;
  const hips = pose && placeHips(body!, pose);
  if (!pose || !hips) {
    applyHumanoidRotation(target, values, avatar, 0);
    return;
  }
  node.position.copyFrom(hips.position);
  node.rotationQuaternion = hips.rotation;
  if (footIk) reachFeet(body!, pose, Array.from({ length: GOAL_SIZE }, (_, i) => values[`goal_${i}`] ?? NaN));
};

export const applyMuscles = ({ muscles, avatar }: Pick<AnimationData, "muscles" | "avatar">, frame: number, footIk = false): void => {
  const pending: Pending[] = [];
  muscles.forEach((curves, target) => {
    const values: Record<string, number> = {};
    let bone = -1;
    for (const { axis, curve, humanBoneIndex } of curves) {
      const value = interpolate(curve, frame);
      if (value === null) continue;
      values[axis] = value;
      bone = humanBoneIndex;
    }
    if (bone < 0) return;
    const owner = (target as { avatar?: UnityObject }).avatar ?? avatar!;
    const node = "getTransformNode" in target ? (target as Bone).getTransformNode() : (target as TransformNode);
    if (bone === 0 && node) pending.push({ target, node, values, avatar: owner });
    else applyHumanoidRotation(target, values, owner, bone);
  });
  pending.forEach((entry) => applyBody(entry, footIk));
};
