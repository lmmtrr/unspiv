import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Bone } from "@babylonjs/core/Bones/bone";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { lossyScaleX, syncWorld } from "../../dynamic_bone";

const THIGH = /thigh|up(per)?[-_ ]?leg/i;
const CALF = /calf|low(er)?[-_ ]?leg|shin|knee/i;
const FOOT = /foot|ankle/i;
const GARMENT = /skirt|cloth|cape|coat|maedare|frill/i;
const MIN_VERTICES = 20;
const SURFACE_RANK = 0.9;
const POINTS = [0.25, 0.5, 0.75, 1];
const MARGIN = 1.2;
const TURNS = 8;
const REFINEMENTS = 9;
const TOLERANCE = 1e-4;
const V_START = new Vector3();
const V_END = new Vector3();
const V_FROM = new Vector3();
const V_ALONG = new Vector3();
const V_TURNED = new Vector3();
const V_BEST = new Vector3();
const V_POINT = new Vector3();

type Radii = [number, number];

export interface LegPart {
  node: TransformNode;
  bone: Bone;
  end: Vector3;
  radii: Radii;
}

export interface LegGuard {
  leg: LegPart;
  along: Vector3;
  clearances: number[];
}

export const isGarmentBone = (name: string): boolean => GARMENT.test(name);

const legChains = (bones: Bone[]): Array<[Bone, Bone]> =>
  bones.flatMap((calf) => {
    const thigh = calf.getParent();
    const foot = calf.children.find((child) => FOOT.test(child.name)) as Bone | undefined;
    if (!thigh || !foot || !CALF.test(calf.name) || !THIGH.test(thigh.name)) return [];
    return [[thigh, calf], [calf, foot]] as Array<[Bone, Bone]>;
  });

const alongAxis = (point: Vector3, end: Vector3): number => Math.min(1, Math.max(0, Vector3.Dot(point, end) / end.lengthSquared()));

const distanceTo = (point: Vector3, end: Vector3, t: number): number => Math.hypot(point.x - end.x * t, point.y - end.y * t, point.z - end.z * t);

const radiusAt = ([start, end]: Radii, t: number): number => start + (end - start) * t;

const endOf = (bone: Bone, next: Bone): Vector3 => Vector3.TransformCoordinates(next.getAbsoluteInverseBindMatrix().clone().invert().getTranslation(), bone.getAbsoluteInverseBindMatrix());

const eachSkinned = (mesh: Mesh, visit: (bone: number, x: number, y: number, z: number) => void) => {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind);
  const indices = mesh.getVerticesData(VertexBuffer.MatricesIndicesKind);
  const weights = mesh.getVerticesData(VertexBuffer.MatricesWeightsKind);
  if (!positions || !indices || !weights) return;
  for (let v = 0; v < positions.length / 3; v++) {
    let strongest = v * 4;
    for (let k = strongest + 1; k < v * 4 + 4; k++) if (weights[k] > weights[strongest]) strongest = k;
    visit(indices[strongest], positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
  }
};

const measureRadii = (mesh: Mesh, chains: Array<[Bone, Bone]>): Map<string, { radii: Radii; count: number }> => {
  const measured = new Map<string, { radii: Radii; count: number }>();
  const bones = mesh.skeleton!.bones;
  const links = new Set(chains.flat());
  const owners = bones.map((bone) => {
    let owner: Bone | null = bone;
    while (owner && !links.has(owner)) owner = isGarmentBone(owner.name) ? null : owner.getParent();
    return owner;
  });
  const samples = new Map(chains.map(([bone, next]) => [bone, { end: endOf(bone, next), toLocal: bone.getAbsoluteInverseBindMatrix(), halves: [[], []] as [number[], number[]] }]));
  const point = new Vector3();
  eachSkinned(mesh, (index, x, y, z) => {
    const owner = owners[index];
    const sample = owner && samples.get(owner);
    if (!sample) return;
    Vector3.TransformCoordinatesFromFloatsToRef(x, y, z, sample.toLocal, point);
    const t = alongAxis(point, sample.end);
    if (t > 0 && t < 1) sample.halves[t < 0.5 ? 0 : 1].push(distanceTo(point, sample.end, t));
  });
  samples.forEach(({ halves }, bone) => {
    const count = halves[0].length + halves[1].length;
    if (halves.some((half) => half.length < MIN_VERTICES)) return;
    const radii = halves.map((half) => half.sort((a, b) => a - b)[Math.floor((half.length - 1) * SURFACE_RANK)]) as Radii;
    measured.set(bone.name, { radii, count });
  });
  return measured;
};

export const findLegs = (meshes: Mesh[]): Map<Mesh, LegPart[]> => {
  const chains = new Map(meshes.filter((mesh) => mesh.skeleton).map((mesh) => [mesh, legChains(mesh.skeleton!.bones)]));
  const best = new Map<string, { radii: Radii; count: number }>();
  chains.forEach((links, mesh) => {
    if (links.length === 0) return;
    measureRadii(mesh, links).forEach((found, name) => {
      if (found.count > (best.get(name)?.count ?? 0)) best.set(name, found);
    });
  });
  return new Map([...chains].map(([mesh, links]) => [mesh, links.flatMap(([bone, next]) => {
    const node = bone.getTransformNode();
    const found = best.get(bone.name);
    return node && found ? [{ node, bone, end: endOf(bone, next), radii: found.radii }] : [];
  })]));
};

export const guardsAgainst = (legs: LegPart[], bone: Bone, localTip: Vector3): LegGuard[] => {
  const rest = bone.getAbsoluteInverseBindMatrix().clone().invert();
  return legs.map((leg) => {
    const toLeg = rest.multiply(leg.bone.getAbsoluteInverseBindMatrix());
    const head = toLeg.getTranslation();
    const along = Vector3.TransformCoordinates(localTip, toLeg).subtractInPlace(head);
    const clearances = POINTS.map((fraction) => {
      const point = head.add(along.scale(fraction));
      const t = alongAxis(point, leg.end);
      return Math.min(MARGIN, distanceTo(point, leg.end, t) / radiusAt(leg.radii, t));
    });
    return { leg, along: along.normalize(), clearances };
  });
};

const overlap = (head: Vector3, direction: Vector3, length: number, { leg, clearances }: LegGuard, scale: number): number => {
  let total = 0;
  for (let i = 0; i < POINTS.length; i++) {
    direction.scaleToRef(POINTS[i] * length, V_POINT).addInPlace(head).subtractInPlace(V_START);
    const t = alongAxis(V_POINT, V_END);
    total += Math.max(0, radiusAt(leg.radii, t) * scale * clearances[i] - distanceTo(V_POINT, V_END, t));
  }
  return total;
};

const turnTo = (amount: number): Vector3 => Vector3.LerpToRef(V_FROM, V_ALONG, amount, V_TURNED).normalize();

const keepOutside = (guard: LegGuard, head: Vector3, tip: Vector3, length: number): boolean => {
  const world: Matrix = guard.leg.node.getWorldMatrix();
  const scale = lossyScaleX(guard.leg.node);
  world.getTranslationToRef(V_START);
  Vector3.TransformNormalToRef(guard.leg.end, world, V_END);
  tip.subtractToRef(head, V_FROM).normalize();
  const allowed = length * TOLERANCE;
  let least = overlap(head, V_FROM, length, guard, scale);
  if (least <= allowed) return false;
  Vector3.TransformNormalToRef(guard.along, world, V_ALONG).normalize();
  V_BEST.copyFrom(V_FROM);
  for (let i = 1; i <= TURNS; i++) {
    const left = overlap(head, turnTo(i / TURNS), length, guard, scale);
    if (left < least) {
      least = left;
      V_BEST.copyFrom(V_TURNED);
    }
    if (left > allowed) continue;
    let [inside, outside] = [(i - 1) / TURNS, i / TURNS];
    for (let k = 0; k < REFINEMENTS; k++) {
      const middle = (inside + outside) / 2;
      if (overlap(head, turnTo(middle), length, guard, scale) > allowed) inside = middle;
      else outside = middle;
    }
    V_BEST.copyFrom(turnTo(outside));
    break;
  }
  V_BEST.scaleToRef(length, tip).addInPlace(head);
  return true;
};

export const keepOutsideLegs = (guards: LegGuard[], head: Vector3, tip: Vector3, length: number): boolean => {
  let touched = false;
  for (const guard of guards) touched = keepOutside(guard, head, tip, length) || touched;
  return touched;
};

export const syncLegs = (legs: Iterable<LegPart>) => {
  for (const { node } of legs) syncWorld(node);
};
