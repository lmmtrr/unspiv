import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { JSONValue, UnityObject } from "./types";

type Json = Record<string, JSONValue>;
type Xform = { t: Vector3; q: Quaternion };
type MassPoint = { bone: number; mass: number; offset: Vector3 };
type FootAxis = { length: number; twist: Quaternion };
type HumanRig = { points: MassPoint[]; rest: Map<number, Xform>; parent: Xform; facing: Quaternion; center: Vector3; feet: Map<number, FootAxis>; scale: number };
export type HumanBody = { hips: TransformNode; nodes: Map<number, TransformNode>; rig: HumanRig };
export type BodyPose = { position: Vector3; rotation: Quaternion };

const HIPS = 0;
const LEFT_LEG = 1;
const RIGHT_LEG = 2;
const LEFT_ARM = 14;
const RIGHT_ARM = 15;
const FEET = [5, 6];
const REQUIRED = [HIPS, LEFT_LEG, RIGHT_LEG, LEFT_ARM, RIGHT_ARM];
const rigs = new WeakMap<UnityObject, HumanRig | null>();

const unwrap = (value: JSONValue | undefined): Json | undefined => {
  const json = value as Json | null | undefined;
  return (json?.data as Json | undefined) ?? json ?? undefined;
};

const vectorOf = (value: JSONValue | undefined): Vector3 => {
  const v = unwrap(value) as Record<string, number> | undefined;
  return new Vector3(v?.x ?? 0, v?.y ?? 0, v?.z ?? 0);
};

const rotationOf = (value: JSONValue | undefined): Quaternion => {
  const v = unwrap(value) as Record<string, number> | undefined;
  return new Quaternion(v?.x ?? 0, v?.y ?? 0, v?.z ?? 0, v?.w ?? 1);
};

const orientation = (at: (bone: number) => Vector3): Quaternion | null => {
  const [leftLeg, rightLeg, leftArm, rightArm] = [LEFT_LEG, RIGHT_LEG, LEFT_ARM, RIGHT_ARM].map(at);
  const up = leftArm.add(rightArm).subtract(leftLeg).subtract(rightLeg);
  const side = rightArm.add(rightLeg).subtract(leftArm).subtract(leftLeg);
  const front = Vector3.Cross(side, up);
  if (up.length() < 1e-6 || front.length() < 1e-9) return null;
  up.normalize();
  front.normalize();
  return Quaternion.RotationQuaternionFromAxis(Vector3.Cross(up, front), up, front).normalize();
};

const massCenter = (points: MassPoint[], at: (bone: number) => Xform): Vector3 => {
  const sum = Vector3.Zero();
  let total = 0;
  for (const { bone, mass, offset } of points) {
    const { t, q } = at(bone);
    sum.addInPlace(offset.applyRotationQuaternion(q).add(t).scale(mass));
    total += mass;
  }
  return total > 0 ? sum.scale(1 / total) : sum;
};

const readRig = (avatar: UnityObject): HumanRig | null => {
  const asset = unwrap(avatar.m_Avatar as JSONValue) ?? (avatar as Json);
  const human = unwrap(asset.m_Human);
  const skeleton = unwrap(human?.m_Skeleton);
  const nodes = skeleton?.m_Node as Json[] | undefined;
  const axes = skeleton?.m_AxesArray as Json[] | undefined;
  const locals = unwrap(human?.m_SkeletonPose)?.m_X as JSONValue[] | undefined;
  const indices = human?.m_HumanBoneIndex as number[] | undefined;
  const masses = human?.m_HumanBoneMass as number[] | undefined;
  const root = unwrap(human?.m_RootX);
  if (!human || !nodes || !axes || !locals || !indices || !masses || !root || !REQUIRED.every((bone) => indices[bone] >= 0 && indices[bone] < locals.length)) return null;
  const globals: Xform[] = [];
  nodes.forEach((node, i) => {
    const local = unwrap(locals[i]);
    const [t, q] = [vectorOf(local?.t), rotationOf(local?.q)];
    const parent = globals[Number(node.m_ParentId ?? -1)];
    globals.push(parent ? { t: t.applyRotationQuaternion(parent.q).add(parent.t), q: parent.q.multiply(q) } : { t, q });
  });
  const rest = new Map<number, Xform>();
  const points: MassPoint[] = [];
  const feet = new Map<number, FootAxis>();
  indices.forEach((node, bone) => {
    if (node < 0 || !globals[node]) return;
    rest.set(bone, globals[node]);
    const mass = Number(masses[bone] ?? 0);
    const axis = axes[Number(nodes[node].m_AxesId ?? -1)];
    if (axis && FEET.includes(bone)) feet.set(bone, { length: Number(axis.m_Length ?? 0), twist: rotationOf(axis.m_PostQ) });
    if (mass <= 0) return;
    const offset = axis ? new Vector3(Number(axis.m_Length ?? 0) / 2, 0, 0).applyRotationQuaternion(rotationOf(axis.m_PostQ)) : Vector3.Zero();
    points.push({ bone, mass, offset });
  });
  const facing = orientation((bone) => rest.get(bone)!.t);
  if (!facing) return null;
  const center = vectorOf(root.t)
    .subtract(massCenter(points, (bone) => rest.get(bone)!))
    .applyRotationQuaternion(Quaternion.Inverse(facing));
  const scale = Number(human.m_Scale ?? 1);
  const parent = globals[Number(nodes[indices[HIPS]].m_ParentId ?? -1)] ?? { t: Vector3.Zero(), q: Quaternion.Identity() };
  return { points, rest, parent, facing: rotationOf(root.q), center, feet, scale: scale > 0 ? scale : 1 };
};

const rigOf = (avatar: UnityObject): HumanRig | null => {
  if (!rigs.has(avatar)) rigs.set(avatar, readRig(avatar));
  return rigs.get(avatar)!;
};

export const createHumanBody = (avatar: UnityObject, hips: TransformNode, nodeOf: (bone: number) => TransformNode | null): HumanBody | null => {
  const rig = rigOf(avatar);
  if (!rig) return null;
  const nodes = new Map<number, TransformNode>();
  for (const bone of rig.rest.keys()) {
    const node = bone === HIPS ? hips : nodeOf(bone);
    if (node && (node === hips || node.isDescendantOf(hips))) nodes.set(bone, node);
  }
  const points = rig.points.filter(({ bone }) => nodes.has(bone));
  return REQUIRED.every((bone) => nodes.has(bone)) && points.length === rig.points.length ? { hips, nodes, rig } : null;
};

const inHips = ({ hips, nodes }: HumanBody): ((bone: number) => Xform) => {
  const known = new Map<TransformNode, { matrix: Matrix; q: Quaternion }>([[hips, { matrix: Matrix.Identity(), q: Quaternion.Identity() }]]);
  const resolve = (node: TransformNode): { matrix: Matrix; q: Quaternion } => {
    const found = known.get(node);
    if (found) return found;
    const parent = resolve(node.parent as TransformNode);
    const local = node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation);
    const result = { matrix: Matrix.Compose(node.scaling, local, node.position).multiply(parent.matrix), q: parent.q.multiply(local) };
    known.set(node, result);
    return result;
  };
  return (bone) => {
    const { matrix, q } = resolve(nodes.get(bone)!);
    return { t: matrix.getTranslation(), q };
  };
};

export const placeHips = (body: HumanBody, target: BodyPose): BodyPose | null => {
  const { points, center, scale, parent, facing: rest } = body.rig;
  const at = inHips(body);
  const facing = orientation((bone) => at(bone).t);
  if (!facing) return null;
  const rotation = target.rotation.multiply(rest).multiply(Quaternion.Inverse(facing)).normalize();
  const middle = massCenter(points, at).add(center.applyRotationQuaternion(facing));
  const position = target.position.scale(scale).subtract(middle.applyRotationQuaternion(rotation));
  const back = Quaternion.Inverse(parent.q);
  return { position: position.subtract(parent.t).applyRotationQuaternion(back), rotation: back.multiply(rotation).normalize() };
};

type Leg = { upper: number; lower: number; foot: number; goal: number };
export const GOAL_SIZE = 14;

const LEGS: Leg[] = [
  { upper: 1, lower: 3, foot: 5, goal: 0 },
  { upper: 2, lower: 4, foot: 6, goal: 7 },
];

const globalOf = (body: HumanBody, node: TransformNode): { matrix: Matrix; q: Quaternion } => {
  const { hips, rig } = body;
  const local = node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation);
  const parent = node === hips ? { matrix: Matrix.Compose(Vector3.One(), rig.parent.q, rig.parent.t), q: rig.parent.q } : globalOf(body, node.parent as TransformNode);
  return { matrix: Matrix.Compose(node.scaling, local, node.position).multiply(parent.matrix), q: parent.q.multiply(local) };
};

const turn = (body: HumanBody, node: TransformNode, by: Quaternion): void => {
  const { q } = globalOf(body, node);
  const parent = globalOf(body, node.parent as TransformNode).q;
  node.rotationQuaternion = Quaternion.Inverse(parent).multiply(by).multiply(q).normalize();
};

const between = (from: Vector3, to: Vector3): Quaternion => {
  const axis = Vector3.Cross(from, to);
  const angle = Math.atan2(axis.length(), Vector3.Dot(from, to));
  return axis.length() < 1e-9 ? Quaternion.Identity() : Quaternion.RotationAxis(axis.normalize(), angle);
};

const angleAt = (near: number, far: number, across: number): number => Math.acos(Math.max(-1, Math.min(1, (near * near + far * far - across * across) / (2 * near * far))));

export const reachFeet = (body: HumanBody, target: BodyPose, goals: number[]): void => {
  const { nodes, rig } = body;
  for (const { upper, lower, foot, goal } of LEGS) {
    const [upperNode, lowerNode, footNode] = [upper, lower, foot].map((bone) => nodes.get(bone));
    const axis = rig.feet.get(foot);
    const [x, y, z, qx, qy, qz, qw] = goals.slice(goal, goal + 7);
    const facing = new Quaternion(qx, qy, qz, qw);
    if (!upperNode || !lowerNode || !footNode || !axis || ![x, y, z].every(Number.isFinite) || !(facing.length() > 1e-6)) continue;
    const rotation = target.rotation.multiply(facing.normalize());
    const sole = new Vector3(x, y, z).applyRotationQuaternion(target.rotation).add(target.position).scale(rig.scale);
    const ankle = sole.subtract(new Vector3(axis.length, 0, 0).applyRotationQuaternion(rotation));
    const at = (node: TransformNode) => globalOf(body, node).matrix.getTranslation();
    const [hip, knee, end] = [at(upperNode), at(lowerNode), at(footNode)];
    const [thigh, shin] = [Vector3.Distance(hip, knee), Vector3.Distance(knee, end)];
    const hinge = Vector3.Cross(hip.subtract(knee), end.subtract(knee));
    if (thigh < 1e-6 || shin < 1e-6) continue;
    if (hinge.length() > 1e-6 * thigh * shin) {
      const reach = Math.max(Math.abs(thigh - shin), Math.min(thigh + shin, Vector3.Distance(hip, ankle)));
      const bend = angleAt(thigh, shin, reach) - angleAt(thigh, shin, Vector3.Distance(hip, end));
      turn(body, lowerNode, Quaternion.RotationAxis(hinge.normalize(), bend));
    }
    turn(body, upperNode, between(at(footNode).subtract(hip), ankle.subtract(hip)));
    const parent = globalOf(body, footNode.parent as TransformNode).q;
    footNode.rotationQuaternion = Quaternion.Inverse(parent).multiply(rotation).multiply(Quaternion.Inverse(axis.twist)).normalize();
  }
};
