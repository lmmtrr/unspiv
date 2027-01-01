import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { DynamicBoneSystem } from "./dynamic_bone";
import type { JSONValue, UnityObject } from "./types";

type Json = Record<string, JSONValue>;

const MAX_STEPS = 3;
const DEG = Math.PI / 180;
const EPSILON = 1e-9;
const WORLD_UP = new Vector3(0, 1, 0);
const LOCAL_RIGHT = new Vector3(1, 0, 0);
const LOCAL_UP = new Vector3(0, 1, 0);
const LOCAL_FORWARD = new Vector3(0, 0, 1);

const num = (v: JSONValue | undefined, fallback = 0): number => {
  const n = Number(v ?? fallback);
  return Number.isFinite(n) ? n : fallback;
};

const vec = (v: JSONValue | undefined, fallback = Vector3.Zero()): Vector3 => {
  const o = (v ?? {}) as Json;
  return new Vector3(num(o.x, fallback.x), num(o.y, fallback.y), num(o.z, fallback.z));
};

const ptrId = (v: JSONValue | undefined): string => {
  if (!v || typeof v !== "object") return "";
  const o = v as Json;
  const id = String(o.path_id ?? o.m_PathID ?? "");
  return id === "0" ? "" : id;
};

const ptrIds = (v: JSONValue | undefined): string[] =>
  Array.isArray(v) ? (v as JSONValue[]).map(ptrId).filter((id) => id) : [];

const dataOf = (obj: UnityObject, type: string): Json | null => {
  if (!obj || Object.keys(obj)[0] !== type) return null;
  const d = obj[type] as Json | undefined;
  return d && typeof d === "object" && num(d.m_Enabled, 1) !== 0 ? d : null;
};

export const isManagedSpringBone = (d: Json): boolean => d.stiffnessForce !== undefined && d.angularStiffness !== undefined;

const parentOf = (node: TransformNode): TransformNode | null => node.parent as TransformNode | null;

const syncWorld = (node: TransformNode) => {
  const parent = parentOf(node);
  if (parent) syncWorld(parent);
  node.computeWorldMatrix(true);
};

const localRotation = (node: TransformNode): Quaternion => node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation);

const setLocalRotation = (node: TransformNode, q: Quaternion) => {
  if (node.rotationQuaternion) node.rotationQuaternion.copyFrom(q);
  else node.rotationQuaternion = q.clone();
};

const initialRotation = (node: TransformNode): Quaternion => {
  const meta = node.metadata as { initialRotationQuaternion?: Quaternion | null } | null;
  return (meta?.initialRotationQuaternion ?? localRotation(node)).clone();
};

const scaleOf = (node: TransformNode): number => Math.abs(node.absoluteScaling.x) || 1;

const rotated = (v: Vector3, q: Quaternion): Vector3 => v.rotateByQuaternionToRef(q, new Vector3());

const collideSphere = (head: Vector3, tail: Vector3, tailRadius: number, center: Vector3, radius: number): Vector3 | null => {
  const reach = radius + tailRadius;
  const toTail = tail.subtract(center);
  if (toTail.lengthSquared() >= reach * reach) return null;
  const toCenter = center.subtract(head);
  const distance = toCenter.length();
  const length = Vector3.Distance(head, tail);
  const along = distance > EPSILON ? (distance * distance + length * length - reach * reach) / (2 * distance) : 0;
  const ring = length * length - along * along;
  if (distance <= radius || ring <= 0) {
    if (toTail.lengthSquared() < EPSILON) return null;
    tail.copyFrom(center).addInPlace(toTail.normalize().scaleInPlace(reach));
  } else {
    const axis = toCenter.scaleInPlace(1 / distance);
    const ringCenter = head.add(axis.scale(along));
    const side = tail.subtract(ringCenter);
    side.subtractInPlace(axis.scale(Vector3.Dot(side, axis)));
    if (side.lengthSquared() < EPSILON) axis.getNormalToRef(side);
    tail.copyFrom(ringCenter).addInPlace(side.normalize().scaleInPlace(Math.sqrt(ring)));
  }
  return tail.subtract(center).normalize();
};

const collidePlane = (head: Vector3, tail: Vector3, tailRadius: number, origin: Vector3, normal: Vector3): Vector3 | null => {
  if (Vector3.Dot(tail.subtract(origin), normal) >= tailRadius) return null;
  const length = Vector3.Distance(head, tail);
  const rise = tailRadius - Vector3.Dot(head.subtract(origin), normal);
  const side = tail.subtract(head);
  side.subtractInPlace(normal.scale(Vector3.Dot(side, normal)));
  const lateral = length * length - rise * rise;
  tail.copyFrom(head).addInPlace(normal.scale(Math.min(Math.max(rise, -length), length)));
  if (lateral > 0 && side.lengthSquared() > EPSILON) tail.addInPlace(side.normalize().scaleInPlace(Math.sqrt(lateral)));
  return normal.clone();
};

interface Collider {
  prepare(): void;
  collide(head: Vector3, tail: Vector3, tailRadius: number): Vector3 | null;
}

class CapsuleCollider implements Collider {
  private origin = new Vector3();
  private up = new Vector3();
  private worldRadius = 0;
  private worldHeight = 0;

  constructor(
    private node: TransformNode,
    private radius: number,
    private height: number,
  ) {}

  prepare() {
    syncWorld(this.node);
    const scale = scaleOf(this.node);
    this.origin.copyFrom(this.node.getAbsolutePosition());
    this.up.copyFrom(rotated(LOCAL_UP, this.node.absoluteRotationQuaternion));
    this.worldRadius = this.radius * scale;
    this.worldHeight = this.height * scale;
  }

  collide(head: Vector3, tail: Vector3, tailRadius: number): Vector3 | null {
    if (this.worldRadius <= 1e-4) return null;
    const along = Vector3.Dot(tail.subtract(this.origin), this.up);
    const center = this.origin.add(this.up.scale(Math.min(Math.max(along, 0), this.worldHeight)));
    return collideSphere(head, tail, tailRadius, center, this.worldRadius);
  }
}

class PanelCollider implements Collider {
  private origin = new Vector3();
  private right = new Vector3();
  private up = new Vector3();
  private normal = new Vector3();
  private scale = 1;

  constructor(
    private node: TransformNode,
    private width: number,
    private height: number,
  ) {}

  prepare() {
    syncWorld(this.node);
    const q = this.node.absoluteRotationQuaternion;
    this.scale = scaleOf(this.node);
    this.origin.copyFrom(this.node.getAbsolutePosition());
    this.right.copyFrom(rotated(LOCAL_RIGHT, q));
    this.up.copyFrom(rotated(LOCAL_UP, q));
    this.normal.copyFrom(rotated(LOCAL_FORWARD, q));
  }

  collide(head: Vector3, tail: Vector3, tailRadius: number): Vector3 | null {
    const offset = tail.subtract(this.origin);
    if (Math.abs(Vector3.Dot(offset, this.right)) > (this.width * this.scale) / 2 + tailRadius) return null;
    if (Math.abs(Vector3.Dot(offset, this.up)) > (this.height * this.scale) / 2 + tailRadius) return null;
    if (Vector3.Dot(head.subtract(this.origin), this.normal) < 0) return null;
    return collidePlane(head, tail, tailRadius, this.origin, this.normal);
  }
}

interface AngleLimit {
  min: number;
  max: number;
}

const readAngleLimit = (v: JSONValue | undefined): AngleLimit | null => {
  const o = (v ?? {}) as Json;
  return num(o.active) === 0 ? null : { min: num(o.min) * DEG, max: num(o.max) * DEG };
};

const constrainAngle = (v: Vector3, limit: AngleLimit, side: Vector3, up: Vector3, forward: Vector3, softness: number) => {
  const raised = up.scale(Vector3.Dot(v, up));
  const flat = v.subtract(raised);
  const length = flat.length();
  if (length < EPSILON) return;
  let angle = Math.asin(Math.min(Math.max(Vector3.Dot(flat, side) / length, -1), 1));
  if (angle < limit.min) angle += (limit.min - angle) * softness;
  else if (angle > limit.max) angle += (limit.max - angle) * softness;
  angle = Math.min(Math.max(angle, limit.min), limit.max);
  v.copyFrom(side.scale(Math.sin(angle) * length))
    .addInPlace(forward.scale(Math.cos(angle) * length))
    .addInPlace(raised);
};

interface Manager {
  node: TransformNode | null;
  step: number;
  speed: number;
  paused: boolean;
  dynamicRatio: number;
  gravity: Vector3;
  bounce: number;
  friction: number;
  angleLimits: boolean;
  collision: boolean;
  ground: boolean;
  groundHeight: number;
  time: number;
  steps: number;
}

const readManager = (d: Json, node: TransformNode | null): Manager => {
  const rate = num(d.simulationFrameRate, 60);
  return {
    node,
    step: 1 / (rate > 0 ? rate : 60),
    speed: num(d.playSpeed, 1),
    paused: num(d.isPaused) !== 0,
    dynamicRatio: num(d.dynamicRatio, 0.5),
    gravity: vec(d.gravity, new Vector3(0, -10, 0)),
    bounce: num(d.bounce),
    friction: num(d.friction, 1),
    angleLimits: num(d.enableAngleLimits, 1) !== 0,
    collision: num(d.enableCollision, 1) !== 0,
    ground: num(d.collideWithGround, 1) !== 0,
    groundHeight: num(d.groundHeight),
    time: 0,
    steps: 0,
  };
};

interface SpringParams {
  stiffness: number;
  drag: number;
  force: Vector3;
  radius: number;
  angularStiffness: number;
  yLimit: AngleLimit | null;
  zLimit: AngleLimit | null;
}

class SpringBone {
  readonly depth: number;
  private links: TransformNode[] = [];
  private tip = new Vector3();
  private prevTip = new Vector3();
  private skinRotation = new Quaternion();
  private baseRotation = new Quaternion();
  private initRotation: Quaternion;
  private animated = false;

  constructor(
    private node: TransformNode,
    readonly manager: Manager,
    private axis: Vector3,
    private length: number,
    private params: SpringParams,
    private pivot: TransformNode | null,
    private colliders: Collider[],
  ) {
    this.initRotation = initialRotation(node);
    let depth = 0;
    for (let p = parentOf(node); p; p = parentOf(p)) depth++;
    this.depth = depth;
  }

  link(springNodes: Set<TransformNode>) {
    const chain = (node: TransformNode): TransformNode[] => {
      const parent = parentOf(node);
      return parent && !springNodes.has(parent) ? [...chain(parent), node] : [node];
    };
    const pivotChain = this.pivot && !springNodes.has(this.pivot) ? chain(this.pivot) : [];
    this.links = [...new Set([...chain(this.node), ...pivotChain])];
  }

  initTransform() {
    setLocalRotation(this.node, this.initRotation);
  }

  reset() {
    syncWorld(this.node);
    this.animated = false;
    this.tip.copyFrom(this.tipFor(localRotation(this.node)));
    this.prevTip.copyFrom(this.tip);
  }

  move(q: Quaternion, pivotFrom: Vector3, pivotTo: Vector3) {
    for (const v of [this.tip, this.prevTip]) {
      v.subtractInPlace(pivotFrom).rotateByQuaternionToRef(q, v).addInPlace(pivotTo);
    }
  }

  captureSkin() {
    this.skinRotation.copyFrom(localRotation(this.node));
    if (1 - Math.abs(Quaternion.Dot(this.skinRotation, this.initRotation)) > 1e-6) this.animated = true;
  }

  simulate() {
    this.refresh();
    const m = this.manager;
    const p = this.params;
    const dt2 = m.step * m.step;
    const head = this.node.getAbsolutePosition().clone();
    const move = this.tipFor(this.initRotation).subtractInPlace(this.tip).scaleInPlace(p.stiffness);
    move.addInPlace(p.force).addInPlace(m.gravity).scaleInPlace(0.5 * dt2);
    move.addInPlace(this.tip.subtract(this.prevTip).scaleInPlace(1 - p.drag));
    this.prevTip.copyFrom(this.tip);
    this.tip.addInPlace(move);
    this.fixLength(head);
    const grounded = m.ground && this.collideGround(head);
    if (m.collision && !grounded) this.collide(head);
    if (m.angleLimits) this.limitAngles(head, dt2);
    this.apply();
  }

  hold() {
    this.refresh();
    this.apply();
  }

  private refresh() {
    for (const n of this.links) n.computeWorldMatrix(true);
    const parent = parentOf(this.node);
    if (parent) parent.absoluteRotationQuaternion.multiplyToRef(this.initRotation, this.baseRotation);
    else this.baseRotation.copyFrom(this.initRotation);
  }

  private tipFor(local: Quaternion): Vector3 {
    const parent = parentOf(this.node);
    const world = parent ? parent.absoluteRotationQuaternion.multiply(local) : local;
    return rotated(this.axis, world).scaleInPlace(this.length).addInPlace(this.node.getAbsolutePosition());
  }

  private fixLength(head: Vector3) {
    const v = this.tip.subtract(head);
    const length = v.length();
    if (length <= 0.001) v.copyFrom(rotated(this.axis, this.node.absoluteRotationQuaternion));
    else v.scaleInPlace(1 / length);
    this.tip.copyFrom(head).addInPlace(v.scaleInPlace(this.length));
  }

  private collideGround(head: Vector3): boolean {
    const root = this.manager.node;
    const height = root ? root.getAbsolutePosition().y + this.manager.groundHeight * scaleOf(root) : this.manager.groundHeight;
    const desired = this.tip.clone();
    const normal = collidePlane(head, this.tip, this.params.radius * scaleOf(this.node), new Vector3(0, height, 0), WORLD_UP);
    if (normal) this.respond(desired, normal);
    return !!normal;
  }

  private collide(head: Vector3) {
    const desired = this.tip.clone();
    const radius = this.params.radius * scaleOf(this.node);
    let normal: Vector3 | null = null;
    for (const c of this.colliders) normal = c.collide(head, this.tip, radius) ?? normal;
    if (normal) this.respond(desired, normal);
  }

  private respond(desired: Vector3, normal: Vector3) {
    const incident = desired.subtract(this.prevTip);
    const reflected = incident.subtract(normal.scale(2 * Vector3.Dot(incident, normal)));
    const upward = normal.scale(Vector3.Dot(reflected, normal));
    const velocity = reflected.subtract(upward).scaleInPlace(1 - this.manager.friction);
    velocity.addInPlace(upward.scaleInPlace(this.manager.bounce));
    const speed = velocity.length();
    if (speed * speed <= 1e-4) {
      this.prevTip.copyFrom(this.tip);
      return;
    }
    const travelled = Vector3.Distance(this.tip, this.prevTip);
    this.prevTip.copyFrom(this.tip).subtractInPlace(velocity);
    this.tip.addInPlace(velocity.scaleInPlace(Math.max(0, speed - travelled) / speed));
  }

  private limitAngles(head: Vector3, dt2: number) {
    const { yLimit, zLimit, angularStiffness } = this.params;
    if (!yLimit && !zLimit) return;
    const frame = this.pivot ? this.pivot.absoluteRotationQuaternion : this.baseRotation;
    const forward = rotated(LOCAL_RIGHT, frame).scaleInPlace(-1);
    const down = rotated(LOCAL_UP, frame).scaleInPlace(-1);
    const back = rotated(LOCAL_FORWARD, frame).scaleInPlace(-1);
    const softness = Math.min(dt2 * angularStiffness, 1);
    const v = this.tip.subtract(head);
    if (yLimit) constrainAngle(v, yLimit, down, back, forward, softness);
    if (zLimit) constrainAngle(v, zLimit, back, down, forward, softness);
    this.tip.copyFrom(head).addInPlace(v);
  }

  private apply() {
    const v = this.tip.subtract(this.node.getAbsolutePosition());
    if (v.lengthSquared() < EPSILON) return;
    const local = rotated(v.normalize(), Quaternion.Inverse(this.baseRotation));
    const aim = new Quaternion();
    Quaternion.FromUnitVectorsToRef(this.axis, local, aim);
    const solved = this.initRotation.multiply(aim).normalize();
    const ratio = this.animated ? this.manager.dynamicRatio : 1;
    setLocalRotation(this.node, ratio < 1 ? Quaternion.Slerp(this.skinRotation, solved, ratio) : solved);
    this.node.computeWorldMatrix(true);
  }
}

const tipPosition = (node: TransformNode, children: TransformNode[]): Vector3 => {
  if (children.length === 0) return Vector3.TransformCoordinates(new Vector3(-0.1, 0, 0), node.getWorldMatrix());
  const self = node.getAbsolutePosition();
  const positions = children.map((c) => {
    c.computeWorldMatrix(true);
    return c.getAbsolutePosition().clone();
  });
  if (positions.length === 1) return positions[0];
  const distance = positions.reduce((n, p) => n + Vector3.Distance(p, self), 0) / positions.length;
  const direction = positions.reduce((sum, p) => sum.addInPlace(p), Vector3.Zero()).scaleInPlace(1 / positions.length).subtractInPlace(self);
  return self.add(direction.normalize().scaleInPlace(distance));
};

export const setupSpringManagers = (
  objects: UnityObject[],
  transformNodes: Map<string, TransformNode>,
  transformsByGo: Map<string, Json>,
): DynamicBoneSystem | null => {
  const nodeOfGo = (goPtr: JSONValue | undefined): TransformNode | null => {
    const t = transformsByGo.get(ptrId(goPtr));
    return t ? transformNodes.get(String(t.path_id ?? "")) ?? null : null;
  };
  const colliders = new Map<string, Collider>();
  const managers: Manager[] = [];
  const managerByBone = new Map<string, Manager>();
  const managerByNode = new Map<TransformNode, Manager>();
  const collect = (type: string, use: (d: Json, node: TransformNode, id: string) => void) => {
    for (const obj of objects) {
      const d = dataOf(obj, type);
      const node = d ? nodeOfGo(d.m_GameObject) : null;
      if (d && node) use(d, node, String(d.path_id ?? ""));
    }
  };
  collect("SpringSphereCollider", (d, node, id) => colliders.set(id, new CapsuleCollider(node, num(d.radius), 0)));
  collect("SpringCapsuleCollider", (d, node, id) => colliders.set(id, new CapsuleCollider(node, num(d.radius), num(d.height))));
  collect("SpringPanelCollider", (d, node, id) => colliders.set(id, new PanelCollider(node, num(d.width), num(d.height))));
  collect("SpringManager", (d, node) => {
    const m = readManager(d, node);
    managers.push(m);
    managerByNode.set(node, m);
    ptrIds(d.springBones).forEach((bone) => managerByBone.set(bone, m));
  });
  let fallback: Manager | null = null;
  const managerOf = (id: string, node: TransformNode): Manager => {
    const listed = managerByBone.get(id);
    if (listed) return listed;
    for (let n: TransformNode | null = node; n; n = parentOf(n)) {
      const owner = managerByNode.get(n);
      if (owner) return owner;
    }
    if (!fallback) {
      fallback = readManager({}, null);
      managers.push(fallback);
    }
    return fallback;
  };
  const known = new Set(transformNodes.values());
  const springNodes = new Set<TransformNode>();
  const bones: SpringBone[] = [];
  collect("SpringBone", (d, node, id) => {
    if (!isManagedSpringBone(d) || springNodes.has(node)) return;
    syncWorld(node);
    const pivot = transformNodes.get(ptrId(d.pivotNode)) ?? null;
    const children = node.getChildren((c) => known.has(c as TransformNode) && c !== pivot, true) as TransformNode[];
    const offset = tipPosition(node, children).subtract(node.getAbsolutePosition());
    const length = offset.length();
    if (length < 1e-5) return;
    const axis = rotated(offset.scaleInPlace(1 / length), Quaternion.Inverse(node.absoluteRotationQuaternion));
    const own = [...ptrIds(d.capsuleColliders), ...ptrIds(d.sphereColliders), ...ptrIds(d.panelColliders)]
      .map((c) => colliders.get(c))
      .filter((c): c is Collider => !!c);
    const params: SpringParams = {
      stiffness: num(d.stiffnessForce),
      drag: num(d.dragForce),
      force: vec(d.springForce),
      radius: num(d.radius),
      angularStiffness: num(d.angularStiffness),
      yLimit: readAngleLimit(d.yAngleLimits),
      zLimit: readAngleLimit(d.zAngleLimits),
    };
    springNodes.add(node);
    bones.push(new SpringBone(node, managerOf(id, node), axis, length, params, num(d.useSelfAxes) !== 0 ? null : pivot ?? parentOf(node), own));
  });
  if (bones.length === 0) return null;
  bones.sort((a, b) => a.depth - b.depth);
  bones.forEach((b) => b.link(springNodes));
  return {
    reset: () => {
      managers.forEach((m) => (m.time = 0));
      bones.forEach((b) => b.reset());
    },
    initTransforms: () => bones.forEach((b) => b.initTransform()),
    moveParticles: (q, from, to) => bones.forEach((b) => b.move(q, from, to)),
    update: (dt) => {
      for (const m of managers) {
        if (m.node) syncWorld(m.node);
        m.time += m.paused ? 0 : dt * m.speed;
        const due = Math.floor(m.time / m.step + 1e-6);
        m.steps = Math.min(due, MAX_STEPS);
        m.time = Math.max(0, m.time - due * m.step);
      }
      bones.forEach((b) => b.captureSkin());
      colliders.forEach((c) => c.prepare());
      const passes = Math.max(...managers.map((m) => m.steps));
      for (let i = 0; i < Math.max(passes, 1); i++) {
        for (const b of bones) {
          if (i < b.manager.steps) b.simulate();
          else b.hold();
        }
      }
    },
    nodes: [...springNodes],
    stats: { bones: bones.length, particles: bones.length, colliders: colliders.size },
  };
};
