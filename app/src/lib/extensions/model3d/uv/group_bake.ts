import { Animation } from "@babylonjs/core/Animations/animation";
import type { AnimationGroup } from "@babylonjs/core/Animations/animationGroup";
import type { TargetedAnimation } from "@babylonjs/core/Animations/animationGroup";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { DynamicBoneSystem } from "./dynamic_bone";
import { advancePhysics, physicsNodes, settlePhysics, warmUpClip } from "./physics_bake";

const KEY_RATE = 30;
const CHANNELS = new Set(["position", "rotationQuaternion", "scaling"]);

const rotationOf = (node: TransformNode): Quaternion => node.rotationQuaternion?.clone() ?? Quaternion.FromEulerVector(node.rotation);

const keepPose = (nodes: Iterable<TransformNode>): (() => void) => {
  const saved = [...nodes].map((node) => ({ node, position: node.position.clone(), rotation: node.rotationQuaternion?.clone() ?? null, euler: node.rotation.clone(), scaling: node.scaling.clone() }));
  return () =>
    saved.forEach(({ node, position, rotation, euler, scaling }) => {
      node.position = position.clone();
      node.rotation = euler.clone();
      node.rotationQuaternion = rotation?.clone() ?? null;
      node.scaling = scaling.clone();
    });
};

const poseTracks = (group: AnimationGroup): TargetedAnimation[] =>
  group.targetedAnimations.filter(({ target, animation }) => target instanceof TransformNode && CHANNELS.has(animation.targetProperty));

const poseAt = (tracks: TargetedAnimation[], frame: number) => {
  for (const { target, animation } of tracks) {
    const value = animation.evaluate(frame) as Vector3 | Quaternion;
    target[animation.targetProperty] = value.clone();
  }
};

const bakeGroup = (group: AnimationGroup, systems: DynamicBoneSystem[]): (() => void) | null => {
  const tracks = poseTracks(group);
  const length = group.to - group.from;
  if (tracks.length === 0 || !(length > 0)) return null;
  const nodes = physicsNodes(systems);
  const restore = keepPose(new Set([...nodes, ...tracks.map(({ target }) => target as TransformNode)]));
  const rate = tracks[0].animation.framePerSecond || KEY_RATE;
  const count = Math.max(1, Math.ceil((length / rate) * KEY_RATE - 1e-6));
  const frameAt = (key: number) => Math.min(group.from + (key * rate) / KEY_RATE, group.to);
  const pose = (key: number) => poseAt(tracks, frameAt(key));
  const keys = new Map([...nodes].map((node) => [node, [] as Array<{ frame: number; value: Quaternion }>]));
  warmUpClip(systems, KEY_RATE, count, true, pose);
  for (let key = 0; key <= count; key++) {
    advancePhysics(systems, 1 / KEY_RATE, () => pose(key));
    keys.forEach((list, node) => {
      const value = rotationOf(node);
      const last = list[list.length - 1]?.value;
      if (last && Quaternion.Dot(last, value) < 0) value.scaleInPlace(-1);
      list.push({ frame: frameAt(key), value });
    });
  }
  systems.forEach((system) => system.initTransforms());
  restore();
  const original = [...group.targetedAnimations];
  original.forEach(({ target, animation }) => {
    if (nodes.has(target) && animation.targetProperty === "rotationQuaternion") group.removeTargetedAnimation(animation);
  });
  keys.forEach((list, node) => {
    const animation = new Animation(`${node.name}_physics`, "rotationQuaternion", rate, Animation.ANIMATIONTYPE_QUATERNION, Animation.ANIMATIONLOOPMODE_CYCLE);
    const isStill = list.every(({ value }) => value.equalsWithEpsilon(list[0].value, 1e-5));
    animation.setKeys(isStill ? [list[0], list[list.length - 1]] : list);
    group.addTargetedAnimation(animation, node);
  });
  return () => group.targetedAnimations.splice(0, Infinity, ...original);
};

export const bakePhysicsForExport = (groups: AnimationGroup[], systems: DynamicBoneSystem[]): (() => void) => {
  if (systems.length === 0) return () => {};
  const undo = groups.map((group) => bakeGroup(group, systems)).filter((restore): restore is () => void => !!restore);
  if (undo.length === 0) {
    const nodes = physicsNodes(systems);
    const restore = keepPose(nodes);
    settlePhysics(systems, () => {});
    undo.push(restore);
  }
  return () => {
    undo.forEach((restore) => restore());
    systems.forEach((system) => system.reset());
  };
};
