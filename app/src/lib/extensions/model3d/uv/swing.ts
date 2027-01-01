import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { DynamicBoneSystem } from "./dynamic_bone";
import type { JSONValue, UnityObject } from "./types";

type Json = Record<string, JSONValue>;

const STEP = 1 / 60;
const TIME_SCALE = 0.3;
const DEG = Math.PI / 180;
const WORLD_DOWN = new Vector3(0, -1, 0);
const LIMIT_ORDER = 4;
const LAYER_STRENGTH = 0.25;
const ORDERS: [number, number, number][] = [
  [2, 1, 0],
  [1, 2, 0],
  [0, 2, 1],
  [2, 0, 1],
  [1, 0, 2],
  [0, 1, 2],
];
const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];

const num = (v: JSONValue | undefined, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const vec = (v: JSONValue | undefined, fallback = 0): Vector3 => {
  const o = (v ?? {}) as Json;
  return new Vector3(num(o.x, fallback), num(o.y, fallback), num(o.z, fallback));
};

const ptrId = (v: JSONValue | undefined): string => {
  if (!v || typeof v !== "object") return "";
  const o = v as Json;
  const id = String(o.path_id ?? o.m_PathID ?? "");
  return id === "0" ? "" : id;
};

const dataOf = (obj: UnityObject, type: string): Json | null => {
  if (!obj || Object.keys(obj)[0] !== type) return null;
  const d = obj[type] as Json | undefined;
  return d && typeof d === "object" ? d : null;
};

const eulerOf = (q: Quaternion, order: number, out: number[]): number[] => {
  const [i, j, k] = ORDERS[order] ?? ORDERS[LIMIT_ORDER];
  const { x, y, z, w } = q;
  const m = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ];
  const s = (j - i + 3) % 3 === 1 ? 1 : -1;
  out[j] = Math.asin(Math.min(Math.max(s * m[i][k], -1), 1));
  out[i] = Math.atan2(-s * m[j][k], m[k][k]);
  out[k] = Math.atan2(-s * m[i][j], m[i][i]);
  return out;
};

const fromEuler = (a: number[], order: number, out: Quaternion): Quaternion => {
  const [i, j, k] = ORDERS[order] ?? ORDERS[LIMIT_ORDER];
  Quaternion.RotationAxisToRef(AXES[i], a[i], out);
  out.multiplyInPlace(Quaternion.RotationAxis(AXES[j], a[j]));
  out.multiplyInPlace(Quaternion.RotationAxis(AXES[k], a[k]));
  return out;
};

const syncWorld = (node: TransformNode) => {
  const chain: TransformNode[] = [];
  for (let n: TransformNode | null = node; n; n = n.parent as TransformNode | null) chain.push(n);
  for (let i = chain.length - 1; i >= 0; i--) chain[i].computeWorldMatrix(true);
};

const parentRotation = (node: TransformNode): Quaternion => {
  const parent = node.parent as TransformNode | null;
  return parent ? parent.absoluteRotationQuaternion : Quaternion.Identity();
};

const initialLocal = (node: TransformNode): { position: Vector3; rotation: Quaternion } => {
  const meta = node.metadata as { initialPosition?: Vector3; initialRotationQuaternion?: Quaternion } | null;
  return {
    position: (meta?.initialPosition ?? node.position).clone(),
    rotation: (meta?.initialRotationQuaternion ?? node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation)).clone(),
  };
};

const restWorldOf = (): ((node: TransformNode) => Matrix) => {
  const cache = new Map<TransformNode, Matrix>();
  const get = (node: TransformNode): Matrix => {
    const cached = cache.get(node);
    if (cached) return cached;
    const meta = node.metadata as { initialScaling?: Vector3 } | null;
    const init = initialLocal(node);
    const local = Matrix.Compose(meta?.initialScaling ?? node.scaling, init.rotation, init.position);
    const parent = node.parent as TransformNode | null;
    const world = parent ? local.multiply(get(parent)) : local;
    cache.set(node, world);
    return world;
  };
  return get;
};

const setLocalRotation = (node: TransformNode, q: Quaternion) => {
  if (node.rotationQuaternion) node.rotationQuaternion.copyFrom(q);
  else node.rotationQuaternion = q.clone();
};

interface Limit {
  min: number[];
  max: number[];
}

const readLimit = (info: JSONValue | undefined): Limit | null => {
  const o = (info ?? {}) as Json;
  if (num(o.useLimit) === 0) return null;
  const axis = (key: string) => (o[key] ?? {}) as Json;
  return {
    min: ["axisX", "axisY", "axisZ"].map((k) => num(axis(k).x, -180) * DEG),
    max: ["axisX", "axisY", "axisZ"].map((k) => num(axis(k).y, 180) * DEG),
  };
};

const clampEuler = (a: number[], min: number[], max: number[]) => {
  for (let i = 0; i < 3; i++) a[i] = Math.min(Math.max(a[i], min[i]), max[i]);
};

class Collider {
  private a = new Vector3();
  private b = new Vector3();
  private ra = 0;
  private rb = 0;

  constructor(
    private node: TransformNode,
    private type: number,
    private offset: Vector3,
    private params: Vector3,
    private radiusA: number,
    private radiusB: number,
    private parent: TransformNode | null,
    readonly mask: number,
  ) {}

  prepare() {
    syncWorld(this.node);
    this.place(this.node.getWorldMatrix(), Math.abs(this.node.absoluteScaling.x) || 1, this.parent?.getAbsolutePosition() ?? null);
  }

  prepareRest(rest: (node: TransformNode) => Matrix) {
    const world = rest(this.node);
    this.place(world, Vector3.TransformNormal(AXES[0], world).length() || 1, this.parent ? rest(this.parent).getTranslation() : null);
  }

  private place(world: Matrix, scale: number, parentPosition: Vector3 | null) {
    if (this.type === 1) {
      const axis = AXES[Math.min(Math.max(Math.round(this.params.x), 0), 2)];
      const half = axis.scale(this.params.y / 2);
      Vector3.TransformCoordinatesToRef(this.offset.subtract(half), world, this.a);
      Vector3.TransformCoordinatesToRef(this.offset.add(half), world, this.b);
      this.ra = this.radiusA * scale;
      this.rb = this.radiusB * scale;
    } else if (this.type === 2 && parentPosition) {
      Vector3.TransformCoordinatesToRef(this.offset, world, this.a);
      Vector3.TransformNormalToRef(this.offset, world, this.b);
      this.b.addInPlace(parentPosition);
      this.ra = this.radiusA * scale;
      this.rb = this.radiusB * scale;
    } else {
      Vector3.TransformCoordinatesToRef(this.offset, world, this.a);
      this.b.copyFrom(this.a);
      this.ra = this.radiusA * scale;
      this.rb = this.ra;
    }
  }

  gap(p: Vector3, pr: number): number {
    const ab = this.b.subtract(this.a);
    const len2 = ab.lengthSquared();
    const t = len2 > 1e-12 ? Math.min(Math.max(Vector3.Dot(p.subtract(this.a), ab) / len2, 0), 1) : 0;
    return Vector3.Distance(p, this.a.add(ab.scaleInPlace(t))) - (this.ra + (this.rb - this.ra) * t + pr);
  }

  collide(p: Vector3, pr: number, slack: number): boolean {
    const ab = this.b.subtract(this.a);
    const len2 = ab.lengthSquared();
    const t = len2 > 1e-12 ? Math.min(Math.max(Vector3.Dot(p.subtract(this.a), ab) / len2, 0), 1) : 0;
    const c = this.a.add(ab.scaleInPlace(t));
    const r = this.ra + (this.rb - this.ra) * t + pr - slack;
    const d = p.subtract(c);
    const dl2 = d.lengthSquared();
    if (r <= 0 || dl2 >= r * r || dl2 < 1e-12) return false;
    c.addToRef(d.scaleInPlace(r / Math.sqrt(dl2)), p);
    return true;
  }
}

interface Particle {
  node: TransformNode;
  id: string;
  parent: number;
  childCount: number;
  damping: number;
  elasticity: number;
  stiffness: number;
  pendulum: number;
  radius: number;
  mask: number;
  limit: Limit | null;
  slack: number[];
  initLocalPosition: Vector3;
  initLocalRotation: Quaternion;
  position: Vector3;
  prevPosition: Vector3;
  restPosition: Vector3;
  restWorld: Matrix;
  helper: Helper | null;
  unliftedY: number;
  springOffset: Vector3;
}

interface Helper {
  node: TransformNode;
  ref: TransformNode;
  restLocal: Quaternion;
  refRestLocal: Quaternion;
  order: number;
  coefficient: Vector3 | null;
  inner: Vector3;
  outer: Vector3;
  min: number[];
  max: number[];
  direction: Vector3;
  radial: Vector3;
  refDirection: Vector3;
}

interface Jiggle {
  node: TransformNode;
  tip: Vector3;
  damping: number;
  elasticity: number;
  limit: Limit | null;
  initLocalPosition: Vector3;
  initLocalRotation: Quaternion;
  position: Vector3;
  prevPosition: Vector3;
}

const childrenOf = (node: TransformNode, known: Set<TransformNode>): TransformNode[] =>
  node.getChildren((c) => known.has(c as TransformNode), true) as TransformNode[];

class SwingSystem {
  private time = 0;
  private colliders: Collider[] = [];
  private euler = [0, 0, 0];

  constructor(
    private particles: Particle[],
    private layers: { members: number[]; around: boolean }[],
    private helpers: Helper[],
    colliders: Collider[],
    private jiggles: Jiggle[],
  ) {
    this.colliders = colliders;
    const helperOf = new Map(helpers.map((h) => [h.node, h]));
    for (const p of particles) {
      for (let n = p.node.parent as TransformNode | null; n && !p.helper; n = n.parent as TransformNode | null) p.helper = helperOf.get(n) ?? null;
    }
  }

  get chainCount(): number {
    return this.particles.filter((p) => p.parent < 0).length;
  }

  get nodes(): TransformNode[] {
    return [...new Set([...this.helpers, ...this.jiggles, ...this.particles].map((x) => x.node))];
  }

  initTransforms() {
    for (const h of this.helpers) setLocalRotation(h.node, h.restLocal);
    for (const j of this.jiggles) setLocalRotation(j.node, j.initLocalRotation);
    for (const p of this.particles) {
      p.node.position.copyFrom(p.initLocalPosition);
      setLocalRotation(p.node, p.initLocalRotation);
    }
  }

  reset() {
    this.captureUnlifted();
    this.applyHelpers();
    this.captureRest();
    this.placeSprings();
    for (const p of this.particles) {
      p.position.copyFrom(p.restPosition);
      p.prevPosition.copyFrom(p.restPosition);
    }
    for (const j of this.jiggles) {
      syncWorld(j.node);
      Vector3.TransformCoordinatesToRef(j.tip, j.node.getWorldMatrix(), j.position);
      j.prevPosition.copyFrom(j.position);
    }
    this.time = 0;
  }

  moveParticles(q: Quaternion, pivotFrom: Vector3, pivotTo: Vector3) {
    for (const p of [...this.particles, ...this.jiggles]) {
      for (const v of [p.position, p.prevPosition]) {
        v.subtractInPlace(pivotFrom).rotateByQuaternionToRef(q, v).addInPlace(pivotTo);
      }
    }
  }

  update(dt: number) {
    this.captureUnlifted();
    this.applyHelpers();
    this.captureRest();
    this.placeSprings();
    for (const c of this.colliders) c.prepare();
    this.time += dt;
    let steps = 0;
    while (this.time >= STEP && steps < 3) {
      this.time -= STEP;
      steps++;
      this.step();
    }
    if (steps >= 3) this.time = 0;
    this.applyParticles();
    this.updateJiggles(steps);
  }

  private updateJiggles(steps: number) {
    const pivot = new Vector3();
    const rest = new Vector3();
    const v0 = new Vector3();
    const v1 = new Vector3();
    const q = new Quaternion();
    const local = new Quaternion();
    for (const j of this.jiggles) {
      syncWorld(j.node);
      pivot.copyFrom(j.node.getAbsolutePosition());
      Vector3.TransformCoordinatesToRef(j.tip, j.node.getWorldMatrix(), rest);
      const len = Vector3.Distance(pivot, rest);
      if (len < 1e-6) continue;
      for (let i = 0; i < steps; i++) {
        const v = j.position.subtract(j.prevPosition).scaleInPlace(1 - j.damping);
        j.prevPosition.copyFrom(j.position);
        j.position.addInPlace(v);
        rest.subtractToRef(j.position, v1);
        j.position.addInPlace(v1.scaleInPlace(j.elasticity));
        j.position.subtractToRef(pivot, v1);
        const l = v1.length();
        if (l > 1e-9) pivot.addToRef(v1.scaleInPlace(len / l), j.position);
      }
      rest.subtractToRef(pivot, v0);
      j.position.subtractToRef(pivot, v1);
      if (v1.lengthSquared() < 1e-12) continue;
      v0.normalize();
      v1.normalize();
      Quaternion.FromUnitVectorsToRef(v0, v1, q);
      q.multiplyToRef(j.node.absoluteRotationQuaternion, q);
      Quaternion.Inverse(parentRotation(j.node)).multiplyToRef(q, local);
      local.normalize();
      if (j.limit) {
        Quaternion.Inverse(j.initLocalRotation).multiplyToRef(local, q);
        const a = eulerOf(q, LIMIT_ORDER, this.euler);
        clampEuler(a, j.limit.min, j.limit.max);
        j.initLocalRotation.multiplyToRef(fromEuler(a, LIMIT_ORDER, q), local);
      }
      setLocalRotation(j.node, local);
      j.node.computeWorldMatrix(true);
      Vector3.TransformCoordinatesToRef(j.tip, j.node.getWorldMatrix(), j.position);
    }
  }

  private applyHelpers() {
    const delta = new Quaternion();
    const frame = new Quaternion();
    const q = new Quaternion();
    for (const h of this.helpers) {
      setLocalRotation(h.node, h.restLocal);
      syncWorld(h.node);
      h.ref.computeWorldMatrix(true);
      parentRotation(h.ref).multiplyToRef(h.refRestLocal, q);
      h.ref.absoluteRotationQuaternion.multiplyToRef(Quaternion.Inverse(q), delta);
      frame.copyFrom(h.node.absoluteRotationQuaternion);
      Quaternion.Inverse(frame).multiplyToRef(delta, q);
      q.multiplyToRef(frame, delta);
      const a = eulerOf(delta, h.order, this.euler);
      let coefficient = h.coefficient;
      if (!coefficient) {
        const moved = h.direction.applyRotationQuaternion(delta).subtractInPlace(h.direction);
        coefficient = Vector3.Dot(moved, h.radial) >= 0 ? h.outer : h.inner;
      }
      a[0] *= coefficient.x;
      a[1] *= coefficient.y;
      a[2] *= coefficient.z;
      clampEuler(a, h.min, h.max);
      h.restLocal.multiplyToRef(fromEuler(a, h.order, q), delta);
      setLocalRotation(h.node, delta);
      h.node.computeWorldMatrix(true);
    }
  }

  private captureUnlifted() {
    const offset = new Vector3();
    for (const h of this.helpers) setLocalRotation(h.node, h.restLocal);
    for (const p of this.particles) {
      if (!p.helper) continue;
      if (p.parent < 0) {
        syncWorld(p.node);
        continue;
      }
      p.node.computeWorldMatrix(true);
      Vector3.TransformNormalToRef(p.initLocalPosition, this.particles[p.parent].node.getWorldMatrix(), offset);
      p.unliftedY = offset.y;
    }
  }

  private placeSprings() {
    const along = new Vector3();
    for (const p of this.particles) {
      if (p.parent < 0) continue;
      const o = p.springOffset;
      Vector3.TransformNormalToRef(p.initLocalPosition, this.particles[p.parent].restWorld, o);
      if (!p.helper) continue;
      const len = o.length();
      const flat = Math.hypot(o.x, o.z);
      Vector3.TransformNormalToRef(p.helper.refDirection, p.helper.ref.getWorldMatrix(), along);
      const y = Math.max(along.normalize().y * len, p.unliftedY);
      if (o.y <= y || flat < 1e-6) continue;
      const k = Math.sqrt(Math.max(len * len - y * y, 0)) / flat;
      o.set(o.x * k, y, o.z * k);
    }
  }

  private captureRest() {
    for (const p of this.particles) {
      if (p.parent < 0) syncWorld(p.node);
      else p.node.computeWorldMatrix(true);
      p.restPosition.copyFrom(p.node.getAbsolutePosition());
      p.restWorld.copyFrom(p.node.getWorldMatrix());
    }
  }

  private step() {
    const ps = this.particles;
    const restPos = new Vector3();
    const d = new Vector3();
    for (const p of ps) {
      if (p.parent < 0) {
        p.prevPosition.copyFrom(p.position);
        p.position.copyFrom(p.restPosition);
        continue;
      }
      const v = p.position.subtract(p.prevPosition).scaleInPlace(1 - p.damping);
      p.prevPosition.copyFrom(p.position);
      p.position.addInPlace(v);
      if (p.pendulum > 0) p.position.addInPlace(WORLD_DOWN.scale(p.pendulum));
    }
    for (const p of ps) {
      if (p.parent < 0) continue;
      const p0 = ps[p.parent];
      const restLen = Vector3.Distance(p0.restPosition, p.restPosition);
      p0.position.addToRef(p.springOffset, restPos);
      restPos.subtractToRef(p.position, d);
      p.position.addInPlace(d.scale(p.elasticity));
      if (p.stiffness > 0) {
        restPos.subtractToRef(p.position, d);
        const len = d.length();
        const maxLen = restLen * (1 - p.stiffness) * 2;
        if (len > maxLen && len > 0) p.position.addInPlace(d.scaleInPlace((len - maxLen) / len));
      }
      for (let i = 0; i < this.colliders.length; i++) {
        const c = this.colliders[i];
        if ((c.mask & p.mask) !== 0) c.collide(p.position, p.radius, p.slack[i] ?? 0);
      }
      p0.position.subtractToRef(p.position, d);
      const leng = d.length();
      if (leng > 0) p.position.addInPlace(d.scaleInPlace((leng - restLen) / leng));
    }
    for (const layer of this.layers) {
      const n = layer.members.length;
      const count = layer.around ? n : n - 1;
      for (let i = 0; i < count; i++) {
        const a = ps[layer.members[i]];
        const b = ps[layer.members[(i + 1) % n]];
        const rest = Vector3.Distance(a.restPosition, b.restPosition);
        b.position.subtractToRef(a.position, d);
        const len = d.length();
        if (len < 1e-9) continue;
        d.scaleInPlace(((len - rest) / len) * LAYER_STRENGTH);
        if (a.parent >= 0) a.position.addInPlace(d);
        if (b.parent >= 0) b.position.subtractInPlace(d);
      }
    }
  }

  private applyParticles() {
    const ps = this.particles;
    const v0 = new Vector3();
    const v1 = new Vector3();
    const q = new Quaternion();
    const local = new Quaternion();
    for (const p of ps) {
      if (p.parent < 0) continue;
      const p0 = ps[p.parent];
      const n0 = p0.node;
      if (p0.childCount === 1) {
        n0.computeWorldMatrix(true);
        p.initLocalPosition.rotateByQuaternionToRef(n0.absoluteRotationQuaternion, v0);
        p.position.subtractToRef(p0.position, v1);
        if (v0.lengthSquared() > 1e-12 && v1.lengthSquared() > 1e-12) {
          v0.normalize();
          v1.normalize();
          Quaternion.FromUnitVectorsToRef(v0, v1, q);
          q.multiplyToRef(n0.absoluteRotationQuaternion, q);
          Quaternion.Inverse(parentRotation(n0)).multiplyToRef(q, local);
          local.normalize();
          if (p0.limit) {
            Quaternion.Inverse(p0.initLocalRotation).multiplyToRef(local, q);
            const a = eulerOf(q, LIMIT_ORDER, this.euler);
            clampEuler(a, p0.limit.min, p0.limit.max);
            p0.initLocalRotation.multiplyToRef(fromEuler(a, LIMIT_ORDER, q), local);
          }
          setLocalRotation(n0, local);
          n0.computeWorldMatrix(true);
        }
      }
      p.node.computeWorldMatrix(true);
      p.position.copyFrom(p.node.getAbsolutePosition());
    }
  }
}

export const setupSwingBones = (
  objects: UnityObject[],
  transformNodes: Map<string, TransformNode>,
  transformsByGo: Map<string, Json>,
): DynamicBoneSystem | null => {
  const nodeOfGo = (goPtr: JSONValue | undefined): TransformNode | null => {
    const t = transformsByGo.get(ptrId(goPtr));
    return t ? transformNodes.get(String(t.path_id ?? "")) ?? null : null;
  };
  const swing = new Map<TransformNode, Json>();
  for (const obj of objects) {
    const d = dataOf(obj, "SwingBone");
    if (!d || num(d.m_Enabled, 1) === 0 || num(d.dynamicType) !== 0) continue;
    const node = nodeOfGo(d.m_GameObject);
    if (node) swing.set(node, d);
  }
  const known = new Set(transformNodes.values());
  const jiggleData = new Map<TransformNode, Json>();
  for (const obj of objects) {
    const d = dataOf(obj, "SwingBone");
    if (!d || num(d.m_Enabled, 1) === 0 || num(d.dynamicType) !== 1) continue;
    const node = nodeOfGo(d.m_GameObject);
    if (node) jiggleData.set(node, d);
  }
  const jiggles: Jiggle[] = [];
  const appendJiggle = (node: TransformNode) => {
    const d = jiggleData.get(node)!;
    const init = initialLocal(node);
    const children = childrenOf(node, known).filter((c) => jiggleData.has(c));
    syncWorld(node);
    let tip = children.map((c) => initialLocal(c).position).find((v) => v.length() > 1e-4) ?? null;
    if (!tip) {
      for (let a: TransformNode | null = node; a && !tip; a = a.parent as TransformNode | null) {
        const offset = initialLocal(a).position;
        if (offset.length() <= 1e-4) continue;
        const parent = a.parent as TransformNode | null;
        const world = parent ? offset.applyRotationQuaternion(parent.absoluteRotationQuaternion) : offset.clone();
        tip = world.applyRotationQuaternion(Quaternion.Inverse(node.absoluteRotationQuaternion));
      }
    }
    const limit = readLimit(d.limitInfo);
    if (tip && limit) {
      jiggles.push({
        node,
        tip,
        damping: 1 - Math.pow(1 - Math.min(Math.max(num(d.damping), 0), 1), TIME_SCALE),
        elasticity: Math.min(Math.max(num(d.spring), 0), 1) * TIME_SCALE * TIME_SCALE,
        limit,
        initLocalPosition: init.position,
        initLocalRotation: init.rotation,
        position: Vector3.Zero(),
        prevPosition: Vector3.Zero(),
      });
    }
    for (const c of children) appendJiggle(c);
  };
  for (const node of jiggleData.keys()) {
    const parent = node.parent as TransformNode | null;
    if (!parent || !jiggleData.has(parent)) appendJiggle(node);
  }
  const particles: Particle[] = [];
  const indexById = new Map<string, number>();
  const append = (node: TransformNode, parent: number) => {
    const d = swing.get(node)!;
    const collider = (d.dynamicCollider ?? {}) as Json;
    const init = initialLocal(node);
    const index = particles.length;
    particles.push({
      node,
      id: String(d.path_id ?? ""),
      parent,
      childCount: 0,
      damping: 1 - Math.pow(1 - Math.min(Math.max(num(d.damping), 0), 1), TIME_SCALE),
      elasticity: Math.min(Math.max(num(d.spring), 0), 1) * TIME_SCALE * TIME_SCALE,
      stiffness: Math.min(Math.max(num(d.stiffness), 0), 1),
      pendulum: Math.max(num(d.pendulum), 0) * TIME_SCALE * TIME_SCALE,
      radius: Math.max(num(collider.float_A), 0),
      mask: num(collider.collisionMask, -1) | 0,
      limit: readLimit(d.limitInfo),
      slack: [],
      initLocalPosition: init.position,
      initLocalRotation: init.rotation,
      position: Vector3.Zero(),
      prevPosition: Vector3.Zero(),
      restPosition: Vector3.Zero(),
      restWorld: Matrix.Identity(),
      helper: null,
      unliftedY: 0,
      springOffset: Vector3.Zero(),
    });
    if (parent >= 0) particles[parent].childCount++;
    indexById.set(particles[index].id, index);
    for (const child of childrenOf(node, known)) {
      if (swing.has(child)) append(child, index);
    }
  };
  for (const node of swing.keys()) {
    const parent = node.parent as TransformNode | null;
    if (parent && swing.has(parent)) continue;
    append(node, -1);
  }
  const layers: { members: number[]; around: boolean }[] = [];
  for (const obj of objects) {
    const d = dataOf(obj, "SwingChains");
    if (!d) continue;
    for (const layer of (((d.chains as Json | undefined)?.layers ?? []) as Json[])) {
      if (num(layer.active) === 0) continue;
      const members = ((layer.bones ?? []) as JSONValue[])
        .map((b) => indexById.get(ptrId(b)))
        .filter((i): i is number => i !== undefined);
      if (members.length >= 2) layers.push({ members, around: num(layer.around) !== 0 });
    }
  }
  const colliders: Collider[] = [];
  for (const obj of objects) {
    const d = dataOf(obj, "SwingCollider");
    if (!d) continue;
    const node = nodeOfGo(d.m_GameObject);
    const c = (d.staticCollider ?? {}) as Json;
    if (!node) continue;
    const type = num(c.type);
    const parent = type === 2 ? (node.parent as TransformNode | null) : null;
    colliders.push(
      new Collider(node, type, vec(c.vector3_A), vec(c.vector3_B), num(c.float_A), num(c.float_B), parent, num(c.collisionMask, -1) | 0),
    );
  }
  const rest = restWorldOf();
  for (const c of colliders) c.prepareRest(rest);
  for (const p of particles) {
    const position = rest(p.node).getTranslation();
    p.slack = colliders.map((c) => ((c.mask & p.mask) !== 0 ? Math.max(0, -c.gap(position, p.radius)) : 0));
  }
  const helpers: Helper[] = [];
  for (const obj of objects) {
    const d = dataOf(obj, "SwingHelper");
    const s = (d?.setting ?? null) as Json | null;
    if (!d || !s) continue;
    const node = nodeOfGo(d.m_GameObject);
    const ref = nodeOfGo(s.referenceBone);
    if (!node || !ref || ref === node) continue;
    const restLocal = initialLocal(node).rotation;
    syncWorld(node);
    syncWorld(ref);
    const inverse = Quaternion.Inverse(node.absoluteRotationQuaternion);
    let direction = Vector3.Zero();
    const stack: TransformNode[] = [node];
    while (stack.length > 0 && direction.lengthSquared() < 1e-8) {
      const n = stack.shift()!;
      for (const c of childrenOf(n, known)) {
        c.computeWorldMatrix(true);
        const offset = c.getAbsolutePosition().subtract(node.getAbsolutePosition());
        if (offset.lengthSquared() > 1e-8) {
          direction = offset.applyRotationQuaternion(inverse).normalize();
          break;
        }
        stack.push(c);
      }
    }
    const radial = node.getAbsolutePosition().subtract(ref.getAbsolutePosition()).applyRotationQuaternion(inverse);
    radial.subtractInPlace(direction.scale(Vector3.Dot(radial, direction)));
    helpers.push({
      node,
      ref,
      restLocal,
      refRestLocal: initialLocal(ref).rotation,
      order: num(s.rotationOrder),
      coefficient: s.coefficient !== undefined ? vec(s.coefficient) : null,
      inner: vec(s.innerCoefficient, 1),
      outer: vec(s.outerCoefficient, 1),
      min: vec(s.limitMin, -180).scale(DEG).asArray(),
      max: vec(s.limitMax, 180).scale(DEG).asArray(),
      direction,
      radial,
      refDirection: childrenOf(ref, known)
        .map((c) => initialLocal(c).position)
        .reduce((a, b) => (b.lengthSquared() > a.lengthSquared() ? b : a), Vector3.Zero()),
    });
  }
  if (particles.length === 0 && helpers.length === 0 && jiggles.length === 0) return null;
  const system = new SwingSystem(particles, layers, helpers, colliders, jiggles);
  return {
    reset: () => system.reset(),
    initTransforms: () => system.initTransforms(),
    update: (dt) => system.update(dt),
    moveParticles: (q, from, to) => system.moveParticles(q, from, to),
    nodes: system.nodes,
    stats: { bones: system.chainCount + jiggles.length, particles: particles.length + jiggles.length, colliders: colliders.length },
  };
};
