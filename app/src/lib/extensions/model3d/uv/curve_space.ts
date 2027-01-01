import type { Bone } from "@babylonjs/core/Bones/bone";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Node } from "@babylonjs/core/node";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { interpolate } from "./animation_interpolator";
import { betweenFrames, isBaked, readEuler } from "./euler_order";
import type { AnimationBoneData, AnimationData } from "./types";

type Place = { position: Vector3; rotation: Quaternion; scale: Vector3 };
type Moved = { node: TransformNode; bone: AnimationBoneData; space: TransformNode; frames: Map<number, Place> | null };
type Rig = { moved: Moved[]; bones: Map<TransformNode, AnimationBoneData> };

const rigs = new WeakMap<AnimationData, Rig>();

const nodeOf = (bone: Bone | TransformNode): TransformNode | null => ("getTransformNode" in bone ? (bone as Bone).getTransformNode() : (bone as TransformNode));

const poseOf = (node: TransformNode): Matrix =>
  Matrix.Compose(node.scaling, node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation), node.position);

const restOf = (node: TransformNode): Matrix => {
  const rest = node.metadata ?? {};
  return Matrix.Compose(
    rest.initialScaling ?? node.scaling,
    rest.initialRotationQuaternion ?? node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation),
    rest.initialPosition ?? node.position,
  );
};

const relativeTo = (node: Node | null, space: Node, read: (node: TransformNode) => Matrix): Matrix => {
  const above = (from: Node | null, end: Node | null): Matrix => {
    let result = Matrix.Identity();
    for (let at = from; at && at !== end; at = at.parent) result = result.multiply(read(at as TransformNode));
    return result;
  };
  if (!node || node === space || node.isDescendantOf(space)) return above(node, space);
  return above(node, null).multiply(Matrix.Invert(above(space, null)));
};

const placeOf = (matrix: Matrix): Place => {
  const place = { position: new Vector3(), rotation: new Quaternion(), scale: new Vector3() };
  matrix.decompose(place.scale, place.rotation, place.position);
  return place;
};

const depthOf = (node: Node): number => (node.parent ? depthOf(node.parent) + 1 : 0);

export const curveSpaceOf = (bone: Bone | TransformNode, path: string | null | undefined): TransformNode | undefined => {
  const node = nodeOf(bone);
  if (!node) return undefined;
  const source = node.metadata?.sourceParent as TransformNode | undefined;
  if (source) return source;
  const parentName = path?.split("/").at(-2);
  if (!parentName || !node.parent || node.parent.name === parentName) return undefined;
  for (let at = node.parent.parent; at; at = at.parent) if (at.name === parentName) return at as TransformNode;
  return undefined;
};

export const restIn = (node: TransformNode, space: TransformNode): Place => placeOf(relativeTo(node, space, restOf));

export const enterSpace = (bone: Bone | TransformNode, data: AnimationBoneData, path: string | null | undefined): AnimationBoneData => {
  const space = curveSpaceOf(bone, path);
  if (!space) return data;
  const { position, rotation, scale } = restIn(nodeOf(bone)!, space);
  return { ...data, space, initialPos: position, initialRot: rotation, initialScale: scale };
};

const curveMatrix = ({ initialPos: p, initialRot: q, initialScale: s, position, rotation, scale, eulerOrder }: AnimationBoneData, frame: number): Matrix => {
  const read = (channel: AnimationBoneData["position"], axis: string, rest: number) => (channel[axis] ? interpolate(channel[axis], frame) : null) ?? rest;
  const isEuler = !rotation.w && (rotation.x || rotation.y || rotation.z);
  const turn = isEuler
    ? readEuler(rotation, frame, eulerOrder)
    : new Quaternion(read(rotation, "x", q.x), read(rotation, "y", q.y), read(rotation, "z", q.z), read(rotation, "w", q.w)).normalize();
  return Matrix.Compose(
    new Vector3(read(scale, "x", s!.x), read(scale, "y", s!.y), read(scale, "z", s!.z)),
    turn,
    new Vector3(read(position, "x", p!.x), read(position, "y", p!.y), read(position, "z", p!.z)),
  );
};

const localMatrix = (node: TransformNode, space: TransformNode, bone: AnimationBoneData, frame: number, read: (node: TransformNode) => Matrix): Matrix =>
  curveMatrix(bone, frame).multiply(Matrix.Invert(relativeTo(node.parent, space, read)));

const keyedMatrix = ({ bones }: Rig, frame: number) => {
  const read = (node: TransformNode): Matrix => {
    const bone = bones.get(node);
    if (!bone) return poseOf(node);
    if (bone.space) return localMatrix(node, bone.space, bone, frame, read);
    return curveMatrix(bone, frame);
  };
  return read;
};

const keyedPlace = (rig: Rig, { node, bone, space, frames }: Moved, frame: number): Place => {
  let place = frames!.get(frame);
  if (!place) {
    place = placeOf(localMatrix(node, space, bone, frame, keyedMatrix(rig, frame)));
    frames!.set(frame, place);
  }
  return place;
};

const rigOf = (data: AnimationData): Rig => {
  const bones = new Map([...data.bones].flatMap(([bone, item]) => (nodeOf(bone) ? [[nodeOf(bone)!, item] as const] : [])));
  const isDriven = (node: Node | null, space: TransformNode): boolean => node === space || (!!node && bones.has(node as TransformNode) && isDriven(node.parent, space));
  const followsFrames = (node: TransformNode, space: TransformNode, { position, rotation, scale }: AnimationBoneData) =>
    data.muscles.size === 0 && isDriven(node.parent, space) && [position, rotation, scale].every((channel) => Object.values(channel).every(isBaked));
  const moved = [...bones]
    .flatMap(([node, bone]) => (bone.space ? [{ node, bone, space: bone.space, frames: followsFrames(node, bone.space, bone) ? new Map<number, Place>() : null }] : []))
    .sort((a, b) => depthOf(a.node) - depthOf(b.node));
  return { moved, bones };
};

export const applyCurveSpaces = (data: AnimationData, frame: number): void => {
  let rig = rigs.get(data);
  if (!rig) {
    rig = rigOf(data);
    rigs.set(data, rig);
  }
  const between = betweenFrames(frame);
  for (const item of rig.moved) {
    const { node, bone, space } = item;
    if (between && item.frames) {
      const [from, to] = [between.start, between.start + 1].map((at) => keyedPlace(rig, item, at));
      Vector3.LerpToRef(from.position, to.position, between.share, node.position);
      node.rotationQuaternion = Quaternion.Slerp(from.rotation, to.rotation, between.share);
      Vector3.LerpToRef(from.scale, to.scale, between.share, node.scaling);
      continue;
    }
    const place = placeOf(localMatrix(node, space, bone, frame, poseOf));
    node.position.copyFrom(place.position);
    node.rotationQuaternion = place.rotation;
    node.scaling.copyFrom(place.scale);
  }
};
