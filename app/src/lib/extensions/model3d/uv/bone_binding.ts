import type { Bone } from "@babylonjs/core/Bones/bone";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import { getTOSKeyAndValue } from "./animation_parser";
import { enterSpace } from "./curve_space";
import type { AnimationBoneData, AnimationCurveKey, AnimationData, JSONValue, UnityObject } from "./types";
import { computeCRC32, normalizeHash } from "./utils";

export type AnimatedNode = Bone | TransformNode;

type PathHash = string | number | null | undefined;

const nodeNameIndex = new WeakMap<Scene, { count: number; byName: Map<string, TransformNode> }>();

const transformNodeByName = (scene: Scene, name: string): TransformNode | undefined => {
  let index = nodeNameIndex.get(scene);
  if (!index || index.count !== scene.transformNodes.length) {
    const byName = new Map<string, TransformNode>();
    for (const node of scene.transformNodes) {
      if (!byName.has(node.name)) byName.set(node.name, node);
    }
    index = { count: scene.transformNodes.length, byName };
    nodeNameIndex.set(scene, index);
  }
  return index.byName.get(name);
};

export const getBoneHash = (path: string | null | undefined): number | null => {
  if (!path) return null;
  return /^\d+$/.test(path) ? parseInt(path, 10) : computeCRC32(path);
};

export const avatarPathOf = (mesh: Mesh, fallback: UnityObject | null | undefined, hash: PathHash): string | null => {
  const avatar = (mesh.skeleton as { avatar?: UnityObject } | null)?.avatar || fallback;
  if (!avatar || hash === undefined || hash === null) return null;
  const wanted = normalizeHash(hash);
  for (const pair of (avatar.m_TOS as JSONValue[] | undefined) ?? []) {
    const entry = getTOSKeyAndValue(pair);
    if (entry && normalizeHash(String(entry.key)) === wanted) return entry.value === undefined || entry.value === null ? null : String(entry.value);
  }
  return null;
};

export const findBone = (mesh: Mesh, scene: Scene | null, path: string | null, hash: PathHash): AnimatedNode | undefined => {
  const byHash = mesh.metadata?.hashToBoneMap as Map<unknown, Bone> | undefined;
  const known = hash === undefined || hash === null ? undefined : byHash?.get(normalizeHash(hash)) || byHash?.get(hash);
  if (known) return known;
  const name = path ? path.split("/").pop()! : "";
  const suffix = `/${name}`;
  const named = mesh.skeleton?.bones.find((b) => b.name === path || (name && (b.name === name || b.name.endsWith(suffix))));
  return named || (scene ? transformNodeByName(scene, path || "") || transformNodeByName(scene, name) : undefined);
};

export const isRootPath = (path: string | null): boolean => !path || path === "0";

export const rootNodeOf = (mesh: Mesh): AnimatedNode => {
  const rootBone = mesh.skeleton?.bones.find((b) => !b.getParent());
  if (rootBone) return rootBone.getTransformNode() || rootBone;
  let node: TransformNode = mesh;
  while (node.parent && node.parent.name !== "sceneRoot") node = node.parent as TransformNode;
  return node;
};

export const restingBone = (bone: AnimatedNode): AnimationBoneData => {
  const node = ("getTransformNode" in bone && bone.getTransformNode()) || (bone as TransformNode);
  return {
    position: {},
    rotation: {},
    scale: {},
    initialPos: node.position.clone(),
    initialRot: node.rotationQuaternion?.clone() ?? Quaternion.FromEulerVector(node.rotation),
    initialScale: node.scaling?.clone() ?? new Vector3(1, 1, 1),
  };
};

export const bindCurve = (
  { bones }: AnimationData,
  bone: AnimatedNode,
  path: string | null,
  { base, component, curve, eulerOrder, isRoot }: { base: string; component: string; curve: AnimationCurveKey[]; eulerOrder?: number; isRoot?: boolean },
): void => {
  let data = bones.get(bone);
  if (!data) {
    data = enterSpace(bone, { ...restingBone(bone), isRoot }, path);
    bones.set(bone, data);
  }
  const channel = base === "position" ? data.position : base === "scaling" ? data.scale : data.rotation;
  channel[component] = curve;
  if (eulerOrder !== undefined) data.eulerOrder = eulerOrder;
};
