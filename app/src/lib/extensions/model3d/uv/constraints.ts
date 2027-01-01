import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Node } from "@babylonjs/core/node";
import { interpolate } from "./animation_interpolator";
import type { AnimationCurveKey, AnimationData, JSONValue, UnityObject } from "./types";

type Json = Record<string, JSONValue>;
type Axes = [boolean, boolean, boolean];
type Pose = { position: Vector3; rotation: Quaternion; scale: Vector3 };
type World = { matrix: Matrix; rotation: Quaternion; scale: Vector3 };
type Source = { node: TransformNode; index: number };
type Aim = { forward: Vector3; up: Vector3; upType: number; worldUp: Vector3; upNode: TransformNode | null; roll: number };

export type ConstraintKind = "ParentConstraint" | "PositionConstraint" | "RotationConstraint" | "ScaleConstraint" | "AimConstraint" | "LookAtConstraint";
export type ConstraintValues = { enabled: number; active: number; weight: number; weights: number[]; translations: number[][]; rotations: number[][] };
export type ConstraintField = { name: "enabled" | "active" | "weight" } | { name: "weights"; index: number } | { name: "translations" | "rotations"; index: number; axis: number };
export type ConstraintTrack = { constraint: Constraint; field: ConstraintField; keys: AnimationCurveKey[] };
export interface Constraint {
  kind: ConstraintKind;
  node: TransformNode;
  sources: Source[];
  aim: Aim | null;
  rest: Pose;
  axes: { position: Axes; rotation: Axes; scale: Axes };
  initial: ConstraintValues;
  values: ConstraintValues;
  base: Pose | null;
  applied: Pose | null;
}

export const CONSTRAINT_KINDS: Record<number, ConstraintKind> = {
  1773428102: "ParentConstraint",
  1818360608: "PositionConstraint",
  1818360609: "RotationConstraint",
  1818360610: "ScaleConstraint",
  895512359: "AimConstraint",
  1183024399: "LookAtConstraint",
};

const KINDS = new Set<string>(Object.values(CONSTRAINT_KINDS));
const SCENE_ROOTS = new Set(["sceneRoot", "fileRoot"]);
const TO_RAD = Math.PI / 180;
const NO_AXES: Axes = [false, false, false];
const ALL_AXES: Axes = [true, true, true];
const UP_OBJECT = 1;
const UP_OBJECT_ROTATION = 2;
const UP_VECTOR = 3;
const UP_NONE = 4;
const PARALLEL = 1 - 1e-6;

const idOf = (value: JSONValue | undefined): string => {
  const pointer = value as Json | null | undefined;
  const id = String(pointer?.path_id ?? pointer?.m_PathID ?? "");
  return id === "0" ? "" : id;
};

const triple = (value: JSONValue | undefined, fallback: number): number[] => {
  const v = value as Record<string, number> | null | undefined;
  return [v?.x ?? fallback, v?.y ?? fallback, v?.z ?? fallback];
};

const flag = (value: JSONValue | undefined): number => (value === false || value === 0 ? 0 : 1);

const axesOf = (data: Json, name: string): Axes => ["X", "Y", "Z"].map((axis) => flag(data[`m_Affect${name}${axis}`]) === 1) as Axes;

const fromDegrees = ([x, y, z]: number[]): Quaternion => Quaternion.FromEulerAngles(x * TO_RAD, y * TO_RAD, z * TO_RAD);

const rotationOf = (node: TransformNode): Quaternion => node.rotationQuaternion?.clone() ?? Quaternion.FromEulerVector(node.rotation);

const poseOf = (node: TransformNode): Pose => ({ position: node.position.clone(), rotation: rotationOf(node), scale: node.scaling.clone() });

const isSamePose = (a: Pose, b: Pose): boolean => a.position.equals(b.position) && a.rotation.equals(b.rotation) && a.scale.equals(b.scale);

const copyValues = (v: ConstraintValues): ConstraintValues => ({
  ...v,
  weights: [...v.weights],
  translations: v.translations.map((t) => [...t]),
  rotations: v.rotations.map((r) => [...r]),
});

const parentOf = (node: Node): TransformNode | null => {
  const parent = node.parent as TransformNode | null;
  return parent && !SCENE_ROOTS.has(parent.name) ? parent : null;
};

const worldOf = (node: TransformNode | null): World => {
  if (!node) return { matrix: Matrix.Identity(), rotation: Quaternion.Identity(), scale: Vector3.One() };
  const parent = worldOf(parentOf(node));
  const rotation = rotationOf(node);
  return {
    matrix: Matrix.Compose(node.scaling, rotation, node.position).multiply(parent.matrix),
    rotation: parent.rotation.multiply(rotation),
    scale: parent.scale.multiply(node.scaling),
  };
};

const inOrder = (constraints: Constraint[]): Constraint[] => {
  const ordered = new Set<Constraint>();
  const visiting = new Set<Constraint>();
  const byNode = new Map<Node, Constraint[]>();
  constraints.forEach((c) => byNode.set(c.node, [...(byNode.get(c.node) ?? []), c]));
  const visit = (constraint: Constraint) => {
    if (ordered.has(constraint) || visiting.has(constraint)) return;
    visiting.add(constraint);
    const starts: Array<Node | null> = [constraint.node.parent, ...constraint.sources.map((s) => s.node), constraint.aim?.upNode ?? null];
    starts.forEach((start) => {
      for (let at = start; at; at = at.parent) byNode.get(at)?.forEach(visit);
    });
    ordered.add(constraint);
  };
  constraints.forEach(visit);
  return [...ordered];
};

const vectorOf = (value: JSONValue | undefined, fallback: Vector3): Vector3 => (value ? Vector3.FromArray(triple(value, 0)) : fallback);

const aimOf = (kind: string, data: Json, node: TransformNode, transformNodes: Map<string, TransformNode>): Aim | null => {
  if (kind !== "AimConstraint" && kind !== "LookAtConstraint") return null;
  const found = transformNodes.get(idOf(data.m_WorldUpObject)) ?? null;
  const upNode = found === node ? null : found;
  if (kind === "LookAtConstraint") {
    const useObject = data.m_UseUpObject === true || data.m_UseUpObject === 1;
    return { forward: Vector3.Forward(), up: Vector3.Up(), upType: useObject ? UP_OBJECT : 0, worldUp: Vector3.Up(), upNode, roll: useObject ? 0 : Number(data.m_Roll ?? 0) };
  }
  return {
    forward: vectorOf(data.m_AimVector, Vector3.Forward()),
    up: vectorOf(data.m_UpVector, Vector3.Up()),
    upType: Number(data.m_UpType ?? 0),
    worldUp: vectorOf(data.m_WorldUpVector, Vector3.Up()),
    upNode,
    roll: 0,
  };
};

export const createConstraints = (objects: UnityObject[], transformNodes: Map<string, TransformNode>, transformsByGo: Map<string, Json>): Constraint[] => {
  const constraints: Constraint[] = [];
  for (const obj of objects) {
    const kind = obj ? Object.keys(obj)[0] : "";
    if (!KINDS.has(kind)) continue;
    const data = obj[kind] as Json;
    const node = transformNodes.get(idOf(transformsByGo.get(idOf(data.m_GameObject))));
    const listed = (data.m_Sources as Json[] | undefined) ?? [];
    const sources = listed.flatMap((s, index) => {
      const source = transformNodes.get(idOf(s.sourceTransform));
      return source && source !== node ? [{ node: source, index }] : [];
    });
    if (!node || sources.length === 0) continue;
    const isParent = kind === "ParentConstraint";
    const offsets = (list: string, single: string, fallback: number) =>
      isParent ? listed.map((_, i) => triple((data[list] as JSONValue[] | undefined)?.[i], fallback)) : [triple(data[single], fallback)];
    const initial: ConstraintValues = {
      enabled: flag(data.m_Enabled),
      active: flag(data.m_Active),
      weight: Number(data.m_Weight ?? 1),
      weights: listed.map((s) => Number(s.weight ?? 0)),
      translations: kind === "ScaleConstraint" ? [triple(data.m_ScaleOffset, 1)] : offsets("m_TranslationOffsets", "m_TranslationOffset", 0),
      rotations: offsets("m_RotationOffsets", "m_RotationOffset", 0),
    };
    constraints.push({
      kind: kind as ConstraintKind,
      node,
      sources,
      aim: aimOf(kind, data, node, transformNodes),
      rest: {
        position: data.m_TranslationAtRest ? Vector3.FromArray(triple(data.m_TranslationAtRest, 0)) : node.position.clone(),
        rotation: data.m_RotationAtRest ? fromDegrees(triple(data.m_RotationAtRest, 0)) : rotationOf(node),
        scale: data.m_ScaleAtRest ? Vector3.FromArray(triple(data.m_ScaleAtRest, 1)) : node.scaling.clone(),
      },
      axes: {
        position: isParent || kind === "PositionConstraint" ? axesOf(data, "Translation") : NO_AXES,
        rotation: kind === "LookAtConstraint" ? ALL_AXES : isParent || kind === "RotationConstraint" || kind === "AimConstraint" ? axesOf(data, "Rotation") : NO_AXES,
        scale: kind === "ScaleConstraint" ? axesOf(data, "Scaling") : NO_AXES,
      },
      initial,
      values: copyValues(initial),
      base: null,
      applied: null,
    });
  }
  return inOrder(constraints);
};

const pickAxes = (axes: Axes, from: Vector3, to: Vector3, weight: number, untouched: Vector3): Vector3 => {
  const [a, b, c] = [from.asArray(), to.asArray(), untouched.asArray()];
  return Vector3.FromArray(axes.map((on, i) => (on ? a[i] + (b[i] - a[i]) * weight : c[i])));
};

const facing = (forward: Vector3, up: Vector3): Quaternion => {
  const z = forward.normalizeToNew();
  const wanted = up.normalizeToNew();
  const usable = wanted.lengthSquared() > 0 && Math.abs(Vector3.Dot(z, wanted)) < PARALLEL;
  const fallback = Math.abs(z.y) < 0.9 ? Vector3.Up() : Vector3.Forward();
  const x = Vector3.Cross(usable ? wanted : fallback, z).normalize();
  return Quaternion.RotationQuaternionFromAxis(x, Vector3.Cross(z, x), z);
};

const upFor = ({ upType, upNode, worldUp }: Aim, at: Vector3): Vector3 => {
  if (upType === UP_OBJECT && upNode) return worldOf(upNode).matrix.getTranslation().subtract(at);
  if (upType === UP_OBJECT_ROTATION) return upNode ? worldUp.applyRotationQuaternion(worldOf(upNode).rotation) : worldUp;
  return upType === UP_VECTOR ? worldUp : Vector3.Up();
};

const aimAt = (aim: Aim, node: TransformNode, target: Vector3, offset: Quaternion): Quaternion | null => {
  const world = worldOf(node);
  const at = world.matrix.getTranslation();
  const direction = target.subtract(at);
  if (direction.lengthSquared() < 1e-12 || aim.forward.lengthSquared() < 1e-12) return null;
  if (aim.upType === UP_NONE) {
    const current = aim.forward.applyRotationQuaternion(world.rotation).normalize();
    const turn = Quaternion.FromUnitVectorsToRef(current, direction.normalizeToNew(), new Quaternion());
    return turn.multiply(world.rotation).multiply(offset);
  }
  const roll = Quaternion.RotationAxis(Vector3.Forward(), aim.roll * TO_RAD);
  return facing(direction, upFor(aim, at)).multiply(roll).multiply(Quaternion.Inverse(facing(aim.forward, aim.up))).multiply(offset);
};

const solve = ({ kind, node, sources, aim, rest, axes, values }: Constraint, base: Pose): Pose | null => {
  const used = sources.filter((s) => values.weights[s.index] > 0);
  const total = used.reduce((sum, s) => sum + values.weights[s.index], 0);
  const weight = Math.max(0, Math.min(1, values.weight));
  if (total <= 0 || weight <= 0) return null;
  const position = Vector3.Zero();
  const scale = Vector3.Zero();
  let rotation: Quaternion | null = null;
  let seen = 0;
  for (const { node: source, index } of used) {
    const share = values.weights[index] / total;
    const world = worldOf(source);
    const offset = kind === "ParentConstraint" ? index : 0;
    const turned = world.rotation.multiply(fromDegrees(values.rotations[offset]));
    const at = world.matrix.getTranslation();
    if (kind === "ParentConstraint") at.addInPlace(Vector3.FromArray(values.translations[offset]).applyRotationQuaternion(world.rotation));
    position.addInPlace(at.scale(share));
    scale.addInPlace(world.scale.scale(share));
    seen += share;
    rotation = rotation ? Quaternion.Slerp(rotation, turned, share / seen) : turned;
  }
  if (aim) rotation = aimAt(aim, node, position, fromDegrees(values.rotations[0]));
  if (aim && !rotation) return null;
  const parent = worldOf(parentOf(node));
  const initial = node.metadata?.initialPosition as Vector3 | undefined;
  const initialRotation = node.metadata?.initialRotationQuaternion as Quaternion | undefined;
  const initialScale = node.metadata?.initialScaling as Vector3 | undefined;
  const pose: Pose = { position: base.position.clone(), rotation: base.rotation.clone(), scale: base.scale.clone() };
  if (axes.position.includes(true)) {
    if (kind === "PositionConstraint") position.addInPlace(Vector3.FromArray(values.translations[0]).applyRotationQuaternion(parent.rotation));
    const local = Vector3.TransformCoordinates(position, Matrix.Invert(parent.matrix));
    pose.position = pickAxes(axes.position, initial?.equals(base.position) ? rest.position : base.position, local, weight, base.position);
  }
  if (axes.rotation.includes(true) && rotation) {
    const local = Quaternion.Inverse(parent.rotation).multiply(rotation).normalize();
    const from = initialRotation?.equals(base.rotation) ? rest.rotation : base.rotation;
    const blended = weight < 1 ? Quaternion.Slerp(from, local, weight) : local;
    pose.rotation = axes.rotation.includes(false)
      ? Quaternion.FromEulerVector(pickAxes(axes.rotation, blended.toEulerAngles(), blended.toEulerAngles(), 1, base.rotation.toEulerAngles()))
      : blended;
  }
  if (axes.scale.includes(true)) {
    const local = scale.multiply(Vector3.FromArray(values.translations[0])).divide(parent.scale);
    pose.scale = pickAxes(axes.scale, initialScale?.equals(base.scale) ? rest.scale : base.scale, local, weight, base.scale);
  }
  return [...pose.position.asArray(), ...pose.rotation.asArray(), ...pose.scale.asArray()].every(Number.isFinite) ? pose : null;
};

const setPose = (node: TransformNode, { position, rotation, scale }: Pose): void => {
  node.position.copyFrom(position);
  node.rotationQuaternion = rotation.clone();
  node.scaling.copyFrom(scale);
};

export const applyConstraints = (constraints: Constraint[]): void => {
  for (let i = constraints.length - 1; i >= 0; i--) {
    const constraint = constraints[i];
    if (constraint.applied && constraint.base && isSamePose(poseOf(constraint.node), constraint.applied)) setPose(constraint.node, constraint.base);
    constraint.applied = null;
  }
  for (const constraint of constraints) {
    const { enabled, active } = constraint.values;
    if (enabled <= 0.5 || active <= 0.5) continue;
    const base = poseOf(constraint.node);
    const pose = solve(constraint, base);
    if (!pose) continue;
    constraint.base = base;
    setPose(constraint.node, pose);
    constraint.applied = poseOf(constraint.node);
  }
};

export const resetConstraints = (constraints: Constraint[]): void =>
  constraints.forEach((constraint) => {
    constraint.values = copyValues(constraint.initial);
    constraint.base = null;
    constraint.applied = null;
  });

export const constrainedChannels = ({ axes }: Constraint) => ({
  hasPos: axes.position.includes(true),
  hasRot: axes.rotation.includes(true),
  hasScale: axes.scale.includes(true),
});

export const readConstraintField = (attribute: number): ConstraintField | null => {
  const code = attribute | 0;
  const index = code >> 4;
  const slot = code & 15;
  if (index === -1) return slot === 7 ? { name: "weight" } : slot === 0 ? { name: "active" } : null;
  if (index < 0 || slot < 8) return null;
  if (slot === 15) return { name: "weights", index };
  if (slot > 13) return null;
  return slot < 11 ? { name: "translations", index, axis: slot - 8 } : { name: "rotations", index, axis: slot - 11 };
};

export const applyConstraintTracks = ({ constraints }: AnimationData, frame: number): void =>
  constraints?.forEach(({ constraint: { values }, field, keys }) => {
    const value = interpolate(keys, frame);
    if (value === null) return;
    if (field.name === "weights") values.weights[field.index] = value;
    else if (field.name === "translations" || field.name === "rotations") {
      const offset = values[field.name][field.index];
      if (offset) offset[field.axis] = value;
    } else values[field.name] = value;
  });
