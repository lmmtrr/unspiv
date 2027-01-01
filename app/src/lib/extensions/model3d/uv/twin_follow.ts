import type { Bone } from "@babylonjs/core/Bones/bone";
import type { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Node } from "@babylonjs/core/node";
import { state } from "./state";
import type { AnimationData } from "./types";

type Skin = { positions: ArrayLike<number>; joints: ArrayLike<number>; weights: ArrayLike<number> };
type Match = { vertex: number; weight: number };
type Influence = { node: TransformNode; offset: Matrix };
interface Follower {
  node: TransformNode;
  anchor: TransformNode;
  twinAnchor: TransformNode;
  influences: Influence[];
}

const MAX_SAMPLES = 48;
const MAJORITY = 0.5;
const SCRATCH = new Matrix();
const followers = new WeakMap<AnimationData, Follower[]>();
const matches = new WeakMap<Mesh, Map<string, Match[]>>();

const skinOf = (mesh: Mesh): Skin | null => {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind);
  const joints = mesh.getVerticesData(VertexBuffer.MatricesIndicesKind);
  const weights = mesh.getVerticesData(VertexBuffer.MatricesWeightsKind);
  return positions && joints && weights ? { positions, joints, weights } : null;
};

const restOf = (bone: Bone): Matrix => Matrix.Invert(bone.getAbsoluteInverseBindMatrix());

const pointAt = (positions: ArrayLike<number>, vertex: number): Vector3 => new Vector3(positions[vertex * 3], positions[vertex * 3 + 1], positions[vertex * 3 + 2]);

const samplesOf = ({ joints, weights }: Skin, bone: number): Match[] => {
  const found: Match[] = [];
  for (let i = 0; i < joints.length; i++) if (joints[i] === bone && weights[i] > 0) found.push({ vertex: i >> 2, weight: weights[i] });
  return found.sort((a, b) => b.weight - a.weight).slice(0, MAX_SAMPLES);
};

const nearestVertex = (positions: ArrayLike<number>, { x, y, z }: Vector3): { vertex: number; distance: number } => {
  let vertex = -1;
  let least = Infinity;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const [dx, dy, dz] = [positions[i] - x, positions[i + 1] - y, positions[i + 2] - z];
    const squared = dx * dx + dy * dy + dz * dz;
    if (squared >= least) continue;
    least = squared;
    vertex = i / 3;
  }
  return { vertex, distance: Math.sqrt(least) };
};

const matchBone = (mesh: Mesh, twin: Mesh, bone: Bone, toTwin: Matrix): Match[] => {
  const known = matches.get(mesh) ?? new Map<string, Match[]>();
  matches.set(mesh, known);
  const key = `${twin.uniqueId}|${bone.name}|${bone.getIndex()}`;
  const cached = known.get(key);
  if (cached) return cached;
  const [own, other] = [skinOf(mesh), skinOf(twin)];
  const samples = own && other ? samplesOf(own, bone.getSkeleton().bones.indexOf(bone)) : [];
  const points = samples.map(({ vertex }) => Vector3.TransformCoordinates(pointAt(own!.positions, vertex), toTwin));
  const center = points.reduce((sum, point) => sum.addInPlace(point), new Vector3()).scaleInPlace(1 / Math.max(points.length, 1));
  const reach = Math.max(0, ...points.map((point) => Vector3.Distance(point, center)));
  const found = points.flatMap((point, i) => {
    const { vertex, distance } = nearestVertex(other!.positions, point);
    return distance <= reach ? [{ vertex, weight: samples[i].weight }] : [];
  });
  const result = found.length > samples.length * MAJORITY ? found : [];
  known.set(key, result);
  return result;
};

const nodeOf = (bone: Bone | TransformNode): TransformNode | null => ("getTransformNode" in bone ? (bone as Bone).getTransformNode() : (bone as TransformNode));

const ancestorsOf = (bone: Bone): Bone[] => {
  const parent = bone.getParent();
  return parent ? [parent, ...ancestorsOf(parent)] : [];
};

const twinPairs = (meshes: Mesh[]): Array<[Mesh, Mesh]> => {
  const variants = meshes.filter((mesh) => mesh.skeleton && mesh.metadata?.prefabVariant);
  const isTwin = (a: Mesh, b: Mesh) => a.skeleton !== b.skeleton && a.metadata.prefabVariant !== b.metadata.prefabVariant && a.name.toLowerCase() === b.name.toLowerCase();
  return variants.flatMap((mesh) => variants.filter((other) => isTwin(mesh, other)).map((other): [Mesh, Mesh] => [mesh, other]));
};

const strayBones = (skeleton: Skeleton, names: Set<string>, driven: Set<Node>): Set<Bone> => {
  const isDriven = (bone: Bone) => driven.has(bone.getTransformNode()!);
  return new Set(skeleton.bones.filter((bone) => !names.has(bone.name) && [bone, ...ancestorsOf(bone)].some((at) => !names.has(at.name) && isDriven(at))));
};

const buildFollowers = (data: AnimationData): Follower[] => {
  const driven = new Set<Node>([...data.bones.keys(), ...data.muscles.keys()].flatMap((bone) => nodeOf(bone) ?? []));
  const simulated = new Set<Node>([...state.dynamicBones.flatMap((system) => system.nodes), ...state.constraints.map(({ node }) => node)]);
  const found = new Map<TransformNode, Follower>();
  twinPairs(state.createdMeshes).forEach(([mesh, twin]) => {
    const bones = mesh.skeleton!.bones;
    const twinBones = twin.skeleton!.bones;
    const strays = strayBones(twin.skeleton!, new Set(bones.map((bone) => bone.name)), driven);
    if (strays.size === 0) return;
    const twinByName = new Map(twinBones.map((bone) => [bone.name, bone]));
    const holding = new Set(bones.filter((bone) => driven.has(bone.getTransformNode()!)).flatMap((bone) => [bone, ...ancestorsOf(bone)]));
    const skin = skinOf(twin);
    if (!skin) return;
    bones.forEach((bone) => {
      const node = bone.getTransformNode();
      if (!node || holding.has(bone) || simulated.has(node) || found.has(node)) return;
      const anchor = ancestorsOf(bone).find((at) => driven.has(at.getTransformNode()!) && twinByName.has(at.name));
      const twinAnchor = anchor && twinByName.get(anchor.name)!;
      if (!anchor || !twinAnchor?.getTransformNode()) return;
      const toTwin = anchor.getAbsoluteInverseBindMatrix().multiply(restOf(twinAnchor));
      const shares = new Map<Bone, number>();
      let [following, total] = [0, 0];
      matchBone(mesh, twin, bone, toTwin).forEach(({ vertex, weight }) => {
        const parts = [0, 1, 2, 3].map((k) => ({ bone: twinBones[skin.joints[vertex * 4 + k]], share: skin.weights[vertex * 4 + k] * weight })).filter(({ share }) => share > 0);
        total += weight;
        if (!parts.some((part) => strays.has(part.bone))) return;
        following += weight;
        parts.forEach((part) => shares.set(part.bone, (shares.get(part.bone) ?? 0) + part.share));
      });
      if (following <= total * MAJORITY) return;
      const sum = [...shares.values()].reduce((a, b) => a + b, 0);
      const rest = restOf(bone).multiply(toTwin);
      const influences = [...shares].map(([source, share]) => ({ node: source.getTransformNode()!, offset: rest.multiply(source.getAbsoluteInverseBindMatrix()).scale(share / sum) }));
      if (influences.every((influence) => influence.node)) found.set(node, { node, anchor: anchor.getTransformNode()!, twinAnchor: twinAnchor.getTransformNode()!, influences });
    });
  });
  const depthOf = (node: Node): number => (node.parent ? depthOf(node.parent) + 1 : 0);
  return [...found.values()].sort((a, b) => depthOf(a.node) - depthOf(b.node));
};

const followersOf = (data: AnimationData): Follower[] => {
  const known = followers.get(data);
  if (known) return known;
  const built = buildFollowers(data);
  followers.set(data, built);
  return built;
};

export const twinFollowerNodes = (data: AnimationData): TransformNode[] => followersOf(data).map(({ node }) => node);

export const applyTwinFollowers = (data: AnimationData): void => {
  const items = followersOf(data);
  if (items.length === 0) return;
  const worlds = new Map<Node, Matrix>();
  const worldOf = (node: Node | null): Matrix => {
    if (!node) return Matrix.IdentityReadOnly as Matrix;
    const known = worlds.get(node);
    if (known) return known;
    const { scaling, rotation, rotationQuaternion, position } = node as TransformNode;
    const world = Matrix.Compose(scaling, rotationQuaternion ?? Quaternion.FromEulerVector(rotation), position).multiply(worldOf(node.parent));
    worlds.set(node, world);
    return world;
  };
  items.forEach(({ node, anchor, twinAnchor, influences }) => {
    const blended = Matrix.Zero();
    influences.forEach((influence) => blended.addInPlace(influence.offset.multiplyToRef(worldOf(influence.node), SCRATCH)));
    const local = blended.multiply(Matrix.Invert(worldOf(twinAnchor))).multiply(worldOf(anchor)).multiply(Matrix.Invert(worldOf(node.parent)));
    const [scale, rotation, position] = [new Vector3(), new Quaternion(), new Vector3()];
    if (!local.decompose(scale, rotation, position)) return;
    node.position.copyFrom(position);
    node.rotationQuaternion = rotation;
  });
};
