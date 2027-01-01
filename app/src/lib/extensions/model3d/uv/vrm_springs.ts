import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { RoundCollider } from "./cloth_system";
import { syncWorld, type Collider, type DynamicBoneSystem } from "./dynamic_bone";

const STEP = 1 / 60;
const MAX_STEPS = 6;
const LEAF_LENGTH = 0.07;

interface Xyz {
  x?: number;
  y?: number;
  z?: number;
}

interface GltfLike {
  nodes?: Array<{ children?: number[] }>;
  extensions?: Record<string, unknown>;
}

interface OldSprings {
  boneGroups?: Array<{ bones?: number[]; center?: number; colliderGroups?: number[]; stiffiness?: number; gravityPower?: number; gravityDir?: Xyz; dragForce?: number; hitRadius?: number }>;
  colliderGroups?: Array<{ node?: number; colliders?: Array<{ offset?: Xyz; radius?: number }> }>;
}

interface NewSprings {
  colliders?: Array<{ node?: number; shape?: { sphere?: { offset?: number[]; radius?: number }; capsule?: { offset?: number[]; radius?: number; tail?: number[] } } }>;
  colliderGroups?: Array<{ colliders?: number[] }>;
  springs?: Array<{ center?: number; colliderGroups?: number[]; joints?: Array<{ node: number; hitRadius?: number; stiffness?: number; gravityPower?: number; gravityDir?: number[]; dragForce?: number }> }>;
}

interface JointSettings {
  stiffness: number;
  drag: number;
  radius: number;
  gravity: Vector3;
}

const scaleOf = (matrix: Matrix): number => Math.hypot(matrix.m[0], matrix.m[1], matrix.m[2]);
const worldOf = (node: TransformNode | null): Matrix => node?.getWorldMatrix() ?? Matrix.Identity();
const vector = (values: number[] | undefined, fallback = [0, 0, 0]): Vector3 => Vector3.FromArray(values ?? fallback);

class SpringJoint {
  private readonly restRotation: Quaternion;
  private readonly tip: Vector3;
  private readonly axis: Vector3;
  private readonly tail = new Vector3();
  private readonly lastTail = new Vector3();

  constructor(
    readonly node: TransformNode,
    child: TransformNode | null,
    private center: TransformNode | null,
    private settings: JointSettings,
    readonly colliders: Collider[],
    private space: TransformNode | null,
  ) {
    this.restRotation = (node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation)).clone();
    this.tip = child ? child.position.clone() : node.position.clone().normalize().scaleInPlace(LEAF_LENGTH);
    this.axis = this.tip.clone().normalize();
  }

  get isUsable(): boolean {
    return this.tip.lengthSquared() > 1e-12;
  }

  private restWorld(): Matrix {
    const parent = this.node.parent as TransformNode | null;
    if (parent) syncWorld(parent);
    return Matrix.Compose(this.node.scaling, this.restRotation, this.node.position).multiply(worldOf(parent));
  }

  syncCenter() {
    if (this.center) syncWorld(this.center);
  }

  restore() {
    if (this.node.rotationQuaternion) this.node.rotationQuaternion.copyFrom(this.restRotation);
    else this.node.rotationQuaternion = this.restRotation.clone();
  }

  reset() {
    this.syncCenter();
    syncWorld(this.node);
    const world = Vector3.TransformCoordinates(this.tip, this.node.getWorldMatrix());
    Vector3.TransformCoordinatesToRef(world, Matrix.Invert(worldOf(this.center)), this.tail);
    this.lastTail.copyFrom(this.tail);
  }

  simulate() {
    const rest = this.restWorld();
    const head = rest.getTranslation();
    const length = Vector3.TransformNormal(this.tip, rest).length();
    const center = worldOf(this.center);
    const next = Vector3.TransformCoordinates(this.tail.add(this.tail.subtract(this.lastTail).scaleInPlace(1 - this.settings.drag)), center);
    next.addInPlace(Vector3.TransformNormal(this.axis, rest).normalize().scaleInPlace(this.settings.stiffness * STEP));
    next.addInPlace(this.pull());
    this.keepLength(next, head, length);
    const radius = this.settings.radius * scaleOf(rest);
    for (const collider of this.colliders) {
      if (collider.collide(next, radius)) this.keepLength(next, head, length);
    }
    this.lastTail.copyFrom(this.tail);
    Vector3.TransformCoordinatesToRef(next, Matrix.Invert(center), this.tail);
    this.aim(rest, next);
  }

  hold() {
    this.aim(this.restWorld(), Vector3.TransformCoordinates(this.tail, worldOf(this.center)));
  }

  private pull(): Vector3 {
    const force = this.settings.gravity.length() * STEP;
    return force === 0 ? Vector3.Zero() : Vector3.TransformNormal(this.settings.gravity, worldOf(this.space)).normalize().scaleInPlace(force);
  }

  private keepLength(tail: Vector3, head: Vector3, length: number) {
    const direction = tail.subtract(head);
    if (direction.lengthSquared() < 1e-18) return;
    tail.copyFrom(head).addInPlace(direction.normalize().scaleInPlace(length));
  }

  private aim(rest: Matrix, tail: Vector3) {
    const wanted = Vector3.TransformCoordinates(tail, Matrix.Invert(rest));
    if (wanted.lengthSquared() < 1e-18) return;
    const turn = Quaternion.FromUnitVectorsToRef(this.axis, wanted.normalize(), new Quaternion());
    const rotation = this.restRotation.multiply(turn).normalize();
    if (this.node.rotationQuaternion) this.node.rotationQuaternion.copyFrom(rotation);
    else this.node.rotationQuaternion = rotation;
    this.node.computeWorldMatrix(true);
  }

  move(q: Quaternion, from: Vector3, to: Vector3) {
    this.syncCenter();
    const center = worldOf(this.center);
    const inverse = Matrix.Invert(center);
    for (const point of [this.tail, this.lastTail]) {
      const world = Vector3.TransformCoordinates(point, center).subtractInPlace(from);
      world.rotateByQuaternionToRef(q, world).addInPlace(to);
      Vector3.TransformCoordinatesToRef(world, inverse, point);
    }
  }
}

type AddJoint = (node: number, child: number | undefined, center: number | undefined, settings: JointSettings, colliders: Collider[]) => void;

const readOld = (gltf: GltfLike, { boneGroups = [], colliderGroups = [] }: OldSprings, nodes: Map<number, TransformNode>, add: AddJoint) => {
  const groups = colliderGroups.map(({ node, colliders = [] }) => {
    const owner = nodes.get(node ?? -1);
    return owner ? colliders.map(({ offset, radius }) => new RoundCollider([{ node: owner, center: new Vector3(offset?.x ?? 0, offset?.y ?? 0, -(offset?.z ?? 0)), radius: radius ?? 0 }])) : [];
  });
  for (const group of boneGroups) {
    const settings: JointSettings = {
      stiffness: group.stiffiness ?? 1,
      drag: group.dragForce ?? 0.5,
      radius: group.hitRadius ?? 0,
      gravity: new Vector3(group.gravityDir?.x ?? 0, group.gravityDir?.y ?? (group.gravityDir ? 0 : -1), group.gravityDir?.z ?? 0).normalize().scaleInPlace(group.gravityPower ?? 0),
    };
    const colliders = (group.colliderGroups ?? []).flatMap((i) => groups[i] ?? []);
    const visit = (index: number) => {
      const children = gltf.nodes?.[index]?.children ?? [];
      add(index, children[0], group.center, settings, colliders);
      children.forEach(visit);
    };
    group.bones?.forEach(visit);
  }
};

const readNew = ({ colliders = [], colliderGroups = [], springs = [] }: NewSprings, nodes: Map<number, TransformNode>, add: AddJoint) => {
  const shapes = colliders.map(({ node: index, shape }) => {
    const node = nodes.get(index ?? -1);
    if (!node) return null;
    if (shape?.sphere) return new RoundCollider([{ node, center: vector(shape.sphere.offset), radius: shape.sphere.radius ?? 0 }]);
    if (!shape?.capsule) return null;
    const { offset, tail, radius = 0 } = shape.capsule;
    return new RoundCollider([{ node, center: vector(offset), radius }, { node, center: vector(tail), radius }]);
  });
  for (const spring of springs) {
    const own = (spring.colliderGroups ?? []).flatMap((i) => colliderGroups[i]?.colliders ?? []).map((i) => shapes[i]).filter((c): c is RoundCollider => !!c);
    const joints = spring.joints ?? [];
    joints.slice(0, -1).forEach((joint, i) => {
      const settings: JointSettings = {
        stiffness: joint.stiffness ?? 1,
        drag: joint.dragForce ?? 0.5,
        radius: joint.hitRadius ?? 0,
        gravity: vector(joint.gravityDir, [0, -1, 0]).normalize().scaleInPlace(joint.gravityPower ?? 0),
      };
      add(joint.node, joints[i + 1].node, spring.center, settings, own);
    });
  }
};

const depthOf = (node: TransformNode): number => (node.parent ? depthOf(node.parent as TransformNode) + 1 : 0);

export const setupVrmSprings = (gltf: GltfLike, nodes: Map<number, TransformNode>): DynamicBoneSystem | null => {
  const joints = new Map<TransformNode, SpringJoint>();
  const roots = new Set((gltf.nodes ?? []).flatMap(({ children }) => children ?? []));
  const top = [...nodes].find(([index]) => !roots.has(index))?.[1] ?? null;
  const space = (top?.parent ?? null) as TransformNode | null;
  const add: AddJoint = (index, child, center, settings, colliders) => {
    const node = nodes.get(index);
    const next = child === undefined ? null : nodes.get(child);
    if (!node || next === undefined || joints.has(node)) return;
    const joint = new SpringJoint(node, next, nodes.get(center ?? -1) ?? null, settings, colliders, space);
    if (joint.isUsable) joints.set(node, joint);
  };
  const { VRMC_springBone: current, VRM: old } = gltf.extensions ?? {};
  if (current) readNew(current as NewSprings, nodes, add);
  else if (old) readOld(gltf, (old as { secondaryAnimation?: OldSprings }).secondaryAnimation ?? {}, nodes, add);
  if (joints.size === 0) return null;
  const ordered = [...joints.values()].sort((a, b) => depthOf(a.node) - depthOf(b.node));
  const colliders = [...new Set(ordered.flatMap((joint) => joint.colliders))];
  let time = 0;
  return {
    reset: () => {
      time = 0;
      ordered.forEach((joint) => joint.reset());
    },
    initTransforms: () => ordered.forEach((joint) => joint.restore()),
    moveParticles: (q, from, to) => ordered.forEach((joint) => joint.move(q, from, to)),
    update: (dt) => {
      time += dt;
      const due = Math.floor(time / STEP + 1e-6);
      time = Math.max(0, time - due * STEP);
      ordered.forEach((joint) => joint.syncCenter());
      colliders.forEach((collider) => collider.prepare());
      if (due === 0) ordered.forEach((joint) => joint.hold());
      for (let i = 0; i < Math.min(due, MAX_STEPS); i++) ordered.forEach((joint) => joint.simulate());
    },
    nodes: ordered.map(({ node }) => node),
    stats: { bones: ordered.length, particles: ordered.length, colliders: colliders.length },
  };
};
