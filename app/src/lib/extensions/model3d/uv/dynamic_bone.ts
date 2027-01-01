import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import type { Camera } from "@babylonjs/core/Cameras/camera";
import type { JSONValue, UnityObject } from "./types";

type Json = Record<string, JSONValue>;

export interface CurveKey {
  time: number;
  value: number;
  inSlope: number;
  outSlope: number;
}

export const evaluateCurve = (keys: CurveKey[], t: number): number => {
  if (keys.length === 0) return 1;
  if (t <= keys[0].time) return keys[0].value;
  const last = keys[keys.length - 1];
  if (t >= last.time) return last.value;
  for (let i = 0; i < keys.length - 1; i++) {
    const k0 = keys[i];
    const k1 = keys[i + 1];
    if (t > k1.time) continue;
    const dt = k1.time - k0.time;
    if (dt <= 0) return k1.value;
    if (!Number.isFinite(k0.outSlope) || !Number.isFinite(k1.inSlope)) return k0.value;
    const s = (t - k0.time) / dt;
    const s2 = s * s;
    const s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1;
    const h10 = s3 - 2 * s2 + s;
    const h01 = -2 * s3 + 3 * s2;
    const h11 = s3 - s2;
    return h00 * k0.value + h10 * dt * k0.outSlope + h01 * k1.value + h11 * dt * k1.inSlope;
  }
  return last.value;
};

export const num = (v: JSONValue | undefined, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const vec = (v: JSONValue | undefined): Vector3 => {
  const o = (v ?? {}) as Json;
  return new Vector3(num(o.x), num(o.y), num(o.z));
};

export const ptrId = (v: JSONValue | undefined): string => {
  if (!v || typeof v !== "object") return "";
  const o = v as Json;
  const id = String(o.path_id ?? o.m_PathID ?? "");
  return id === "0" ? "" : id;
};

export const curveKeys = (v: JSONValue | undefined): CurveKey[] => {
  const keys = ((v as Json | undefined)?.m_Curve ?? []) as Json[];
  return keys.map((k) => ({
    time: num(k.time),
    value: num(k.value),
    inSlope: num(k.inSlope),
    outSlope: num(k.outSlope),
  }));
};

const V_TMP = new Vector3();
const V_TMP2 = new Vector3();
const V_TMP3 = new Vector3();
const Q_TMP = new Quaternion();
const Q_TMP2 = new Quaternion();
const M_TMP = new Matrix();
const M_TMP2 = new Matrix();

const transformDirection = (node: TransformNode, dir: Vector3, out: Vector3): Vector3 => {
  dir.rotateByQuaternionToRef(node.absoluteRotationQuaternion, out);
  return out;
};

export const lossyScaleX = (node: TransformNode): number => Math.abs(node.absoluteScaling.x) || 1;

export const syncWorld = (node: TransformNode) => {
  const chain: TransformNode[] = [];
  for (let n: TransformNode | null = node; n; n = n.parent as TransformNode | null) chain.push(n);
  for (let i = chain.length - 1; i >= 0; i--) chain[i].computeWorldMatrix(true);
};

export const setWorldRotation = (node: TransformNode, world: Quaternion) => {
  const parent = node.parent as TransformNode | null;
  if (parent) {
    Quaternion.InverseToRef(parent.absoluteRotationQuaternion, Q_TMP2);
    Q_TMP2.multiplyToRef(world, Q_TMP2);
  } else {
    Q_TMP2.copyFrom(world);
  }
  Q_TMP2.normalize();
  if (node.rotationQuaternion) node.rotationQuaternion.copyFrom(Q_TMP2);
  else node.rotationQuaternion = Q_TMP2.clone();
  node.computeWorldMatrix(true);
};

export interface Collider {
  node: TransformNode;
  prepare(): void;
  collide(p: Vector3, particleRadius: number): boolean;
}

const enum Bound {
  Outside = 0,
  Inside = 1,
}

export const outsideSphere = (p: Vector3, pr: number, c: Vector3, sr: number): boolean => {
  const r = sr + pr;
  p.subtractToRef(c, V_TMP);
  const len2 = V_TMP.lengthSquared();
  if (len2 > 0 && len2 < r * r) {
    const len = Math.sqrt(len2);
    c.addToRef(V_TMP.scaleInPlace(r / len), p);
    return true;
  }
  return false;
};

const insideSphere = (p: Vector3, pr: number, c: Vector3, sr: number): boolean => {
  const r = sr - pr;
  p.subtractToRef(c, V_TMP);
  const len2 = V_TMP.lengthSquared();
  if (len2 > r * r) {
    const len = Math.sqrt(len2);
    c.addToRef(V_TMP.scaleInPlace(r / len), p);
    return true;
  }
  return false;
};

const capsule = (p: Vector3, pr: number, c0: Vector3, c1: Vector3, cr: number, inside: boolean): boolean => {
  const r = inside ? cr - pr : cr + pr;
  const r2 = r * r;
  const dir = c1.subtractToRef(c0, V_TMP2);
  const d = p.subtractToRef(c0, V_TMP3);
  const t = Vector3.Dot(d, dir);
  const hit = (len2: number) => (inside ? len2 > r2 : len2 > 0 && len2 < r2);
  if (t <= 0) {
    const len2 = d.lengthSquared();
    if (hit(len2)) {
      c0.addToRef(d.scaleInPlace(r / Math.sqrt(len2)), p);
      return true;
    }
    return false;
  }
  const dirLen2 = dir.lengthSquared();
  if (t >= dirLen2) {
    p.subtractToRef(c1, d);
    const len2 = d.lengthSquared();
    if (hit(len2)) {
      c1.addToRef(d.scaleInPlace(r / Math.sqrt(len2)), p);
      return true;
    }
    return false;
  }
  const q = d.subtractInPlace(dir.scaleInPlace(t / dirLen2));
  const len2 = q.lengthSquared();
  if (hit(len2)) {
    const len = Math.sqrt(len2);
    p.addInPlace(q.scaleInPlace((r - len) / len));
    return true;
  }
  return false;
};

export const capsule2 = (
  p: Vector3,
  pr: number,
  c0: Vector3,
  c1: Vector3,
  r0: number,
  r1: number,
  dirLen: number,
  inside: boolean,
): boolean => {
  const dir = c1.subtractToRef(c0, V_TMP2);
  const d = p.subtractToRef(c0, V_TMP3);
  const t = Vector3.Dot(d, dir);
  const radius = (cr: number) => (inside ? cr - pr : cr + pr);
  const hit = (len2: number, r: number) => (inside ? len2 > r * r : len2 > 0 && len2 < r * r);
  if (t <= 0) {
    const r = radius(r0);
    const len2 = d.lengthSquared();
    if (hit(len2, r)) {
      c0.addToRef(d.scaleInPlace(r / Math.sqrt(len2)), p);
      return true;
    }
    return false;
  }
  const dirLen2 = dirLen * dirLen;
  if (t >= dirLen2) {
    const r = radius(r1);
    p.subtractToRef(c1, d);
    const len2 = d.lengthSquared();
    if (hit(len2, r)) {
      c1.addToRef(d.scaleInPlace(r / Math.sqrt(len2)), p);
      return true;
    }
    return false;
  }
  const kLen = t / dirLen;
  const r = radius(r0 + (r1 - r0) * (kLen / dirLen));
  const q = d.subtractInPlace(dir.scaleInPlace(t / dirLen2));
  const len2 = q.lengthSquared();
  if (hit(len2, r)) {
    const len = Math.sqrt(len2);
    p.addInPlace(q.scaleInPlace((r - len) / len));
    return true;
  }
  return false;
};

const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];

class CapsuleCollider implements Collider {
  private c0 = new Vector3();
  private c1 = new Vector3();
  private r0 = 0;
  private r1 = 0;
  private dirLen = 0;
  private shape = 0;

  constructor(
    public node: TransformNode,
    private direction: number,
    private center: Vector3,
    private bound: Bound,
    private radius: number,
    private height: number,
    private radius2: number,
  ) {}

  prepare() {
    const world = this.node.computeWorldMatrix(true);
    const scale = lossyScaleX(this.node);
    const halfHeight = this.height * 0.5;
    const axis = AXES[this.direction] ?? AXES[1];
    if (this.radius2 <= 0 || Math.abs(this.radius - this.radius2) < 0.01) {
      this.r0 = this.radius * scale;
      const h = halfHeight - this.radius;
      if (h <= 0) {
        Vector3.TransformCoordinatesToRef(this.center, world, this.c0);
        this.shape = 0;
      } else {
        Vector3.TransformCoordinatesToRef(this.center.add(axis.scale(h)), world, this.c0);
        Vector3.TransformCoordinatesToRef(this.center.subtract(axis.scale(h)), world, this.c1);
        this.shape = 1;
      }
    } else {
      const r = Math.max(this.radius, this.radius2);
      if (halfHeight - r <= 0) {
        this.r0 = this.radius * scale;
        Vector3.TransformCoordinatesToRef(this.center, world, this.c0);
        this.shape = 0;
      } else {
        this.r0 = this.radius * scale;
        this.r1 = this.radius2 * scale;
        const h0 = halfHeight - this.radius;
        const h1 = halfHeight - this.radius2;
        Vector3.TransformCoordinatesToRef(this.center.add(axis.scale(h0)), world, this.c0);
        Vector3.TransformCoordinatesToRef(this.center.subtract(axis.scale(h1)), world, this.c1);
        this.dirLen = Vector3.Distance(this.c0, this.c1);
        this.shape = 2;
      }
    }
  }

  collide(p: Vector3, pr: number): boolean {
    const inside = this.bound === Bound.Inside;
    if (this.shape === 0) return inside ? insideSphere(p, pr, this.c0, this.r0) : outsideSphere(p, pr, this.c0, this.r0);
    if (this.shape === 1) return capsule(p, pr, this.c0, this.c1, this.r0, inside);
    return capsule2(p, pr, this.c0, this.c1, this.r0, this.r1, this.dirLen, inside);
  }
}

class PlaneCollider implements Collider {
  private normal = new Vector3();
  private point = new Vector3();

  constructor(
    public node: TransformNode,
    private direction: number,
    private center: Vector3,
    private bound: Bound,
  ) {}

  prepare() {
    const world = this.node.computeWorldMatrix(true);
    transformDirection(this.node, AXES[this.direction] ?? AXES[1], this.normal).normalize();
    Vector3.TransformCoordinatesToRef(this.center, world, this.point);
  }

  collide(p: Vector3): boolean {
    const d = Vector3.Dot(this.normal, p.subtractToRef(this.point, V_TMP));
    if (this.bound === Bound.Outside ? d < 0 : d > 0) {
      p.subtractInPlace(this.normal.scaleToRef(d, V_TMP));
      return true;
    }
    return false;
  }
}

interface Particle {
  node: TransformNode | null;
  parentIndex: number;
  childCount: number;
  damping: number;
  elasticity: number;
  stiffness: number;
  inert: number;
  friction: number;
  radius: number;
  boneLength: number;
  isCollide: boolean;
  position: Vector3;
  prevPosition: Vector3;
  endOffset: Vector3;
  initLocalPosition: Vector3;
  initLocalRotation: Quaternion;
  transformPosition: Vector3;
  transformLocalPosition: Vector3;
  transformLocalToWorld: Matrix;
}

interface ParticleTree {
  root: TransformNode;
  localGravity: Vector3;
  restGravity: Vector3;
  boneTotalLength: number;
  particles: Particle[];
}

const enum UpdateMode {
  Normal = 0,
  AnimatePhysics = 1,
  UnscaledTime = 2,
  Default = 3,
}

interface DynamicBoneParams {
  updateRate: number;
  updateMode: number;
  damping: number;
  dampingDistrib: CurveKey[];
  elasticity: number;
  elasticityDistrib: CurveKey[];
  stiffness: number;
  stiffnessDistrib: CurveKey[];
  inert: number;
  inertDistrib: CurveKey[];
  friction: number;
  frictionDistrib: CurveKey[];
  radius: number;
  radiusDistrib: CurveKey[];
  endLength: number;
  endOffset: Vector3;
  gravity: Vector3;
  force: Vector3;
  weight: number;
  freezeAxis: number;
}

class DynamicBone {
  private trees: ParticleTree[] = [];
  private objectPrevPosition = new Vector3();
  private objectMove = new Vector3();
  private objectScale = 1;
  private time = 0;

  constructor(
    private owner: TransformNode,
    private params: DynamicBoneParams,
    private colliders: Collider[],
  ) {}

  setup(roots: TransformNode[], childrenOf: (n: TransformNode) => TransformNode[], exclusions: Set<TransformNode>) {
    syncWorld(this.owner);
    this.objectScale = lossyScaleX(this.owner);
    this.objectPrevPosition.copyFrom(this.owner.getAbsolutePosition());
    for (const root of roots) {
      syncWorld(root);
      const g = this.params.gravity;
      const local = Vector3.Zero();
      if (g.lengthSquared() > 0) {
        Quaternion.InverseToRef(root.absoluteRotationQuaternion, Q_TMP);
        g.rotateByQuaternionToRef(Q_TMP, local);
        local.normalize().scaleInPlace(g.length());
      }
      const tree: ParticleTree = { root, localGravity: local, restGravity: Vector3.Zero(), boneTotalLength: 0, particles: [] };
      this.appendParticles(tree, root, -1, 0, childrenOf, exclusions);
      this.trees.push(tree);
    }
    this.updateParameters();
  }

  get particleCount(): number {
    return this.trees.reduce((n, t) => n + t.particles.length, 0);
  }

  private appendParticles(
    tree: ParticleTree,
    b: TransformNode | null,
    parentIndex: number,
    boneLength: number,
    childrenOf: (n: TransformNode) => TransformNode[],
    exclusions: Set<TransformNode>,
  ) {
    const p: Particle = {
      node: b,
      parentIndex,
      childCount: 0,
      damping: 0,
      elasticity: 0,
      stiffness: 0,
      inert: 0,
      friction: 0,
      radius: 0,
      boneLength: 0,
      isCollide: false,
      position: new Vector3(),
      prevPosition: new Vector3(),
      endOffset: new Vector3(),
      initLocalPosition: new Vector3(),
      initLocalRotation: new Quaternion(),
      transformPosition: new Vector3(),
      transformLocalPosition: new Vector3(),
      transformLocalToWorld: new Matrix(),
    };
    const { endLength, endOffset } = this.params;
    if (b) {
      b.computeWorldMatrix(true);
      p.position.copyFrom(b.getAbsolutePosition());
      p.prevPosition.copyFrom(p.position);
      const meta = b.metadata as { initialPosition?: Vector3; initialRotationQuaternion?: Quaternion } | null;
      p.initLocalPosition.copyFrom(meta?.initialPosition ?? b.position);
      p.initLocalRotation.copyFrom(meta?.initialRotationQuaternion ?? b.rotationQuaternion ?? Quaternion.FromEulerVector(b.rotation));
    } else {
      const pb = tree.particles[parentIndex].node!;
      const pbWorld = pb.getWorldMatrix();
      pbWorld.invertToRef(M_TMP);
      if (endLength > 0) {
        const ppb = pb.parent as TransformNode | null;
        if (ppb) {
          const target = pb.getAbsolutePosition().scale(2).subtract(ppb.getAbsolutePosition());
          Vector3.TransformCoordinatesToRef(target, M_TMP, p.endOffset);
          p.endOffset.scaleInPlace(endLength);
        } else {
          p.endOffset.set(endLength, 0, 0);
        }
      } else {
        const target = transformDirection(this.owner, endOffset, new Vector3()).addInPlace(pb.getAbsolutePosition());
        Vector3.TransformCoordinatesToRef(target, M_TMP, p.endOffset);
      }
      Vector3.TransformCoordinatesToRef(p.endOffset, pbWorld, p.position);
      p.prevPosition.copyFrom(p.position);
    }
    if (parentIndex >= 0) {
      const parent = tree.particles[parentIndex];
      boneLength += Vector3.Distance(parent.node!.getAbsolutePosition(), p.position);
      p.boneLength = boneLength;
      tree.boneTotalLength = Math.max(tree.boneTotalLength, boneLength);
      parent.childCount++;
    }
    const index = tree.particles.length;
    tree.particles.push(p);
    if (b) {
      const hasEnd = endLength > 0 || endOffset.lengthSquared() > 0;
      const children = childrenOf(b);
      for (const child of children) {
        if (!exclusions.has(child)) this.appendParticles(tree, child, index, boneLength, childrenOf, exclusions);
        else if (hasEnd) this.appendParticles(tree, null, index, boneLength, childrenOf, exclusions);
      }
      if (children.length === 0 && hasEnd) this.appendParticles(tree, null, index, boneLength, childrenOf, exclusions);
    }
  }

  private updateParameters() {
    const s = this.params;
    for (const tree of this.trees) {
      for (const p of tree.particles) {
        p.damping = s.damping;
        p.elasticity = s.elasticity;
        p.stiffness = s.stiffness;
        p.inert = s.inert;
        p.friction = s.friction;
        p.radius = s.radius;
        if (tree.boneTotalLength > 0) {
          const a = p.boneLength / tree.boneTotalLength;
          if (s.dampingDistrib.length > 0) p.damping *= evaluateCurve(s.dampingDistrib, a);
          if (s.elasticityDistrib.length > 0) p.elasticity *= evaluateCurve(s.elasticityDistrib, a);
          if (s.stiffnessDistrib.length > 0) p.stiffness *= evaluateCurve(s.stiffnessDistrib, a);
          if (s.inertDistrib.length > 0) p.inert *= evaluateCurve(s.inertDistrib, a);
          if (s.frictionDistrib.length > 0) p.friction *= evaluateCurve(s.frictionDistrib, a);
          if (s.radiusDistrib.length > 0) p.radius *= evaluateCurve(s.radiusDistrib, a);
        }
        const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);
        p.damping = clamp01(p.damping);
        p.elasticity = clamp01(p.elasticity);
        p.stiffness = clamp01(p.stiffness);
        p.inert = clamp01(p.inert);
        p.friction = clamp01(p.friction);
        p.radius = Math.max(p.radius, 0);
      }
    }
  }

  get nodes(): TransformNode[] {
    return this.trees.flatMap((t) => t.particles.flatMap((p) => (p.node ? [p.node] : [])));
  }

  initTransforms() {
    for (const tree of this.trees) {
      for (const p of tree.particles) {
        if (!p.node) continue;
        p.node.position.copyFrom(p.initLocalPosition);
        if (p.node.rotationQuaternion) p.node.rotationQuaternion.copyFrom(p.initLocalRotation);
        else p.node.rotationQuaternion = p.initLocalRotation.clone();
      }
    }
  }

  resetParticlesPosition() {
    syncWorld(this.owner);
    for (const tree of this.trees) {
      syncWorld(tree.root);
      for (const p of tree.particles) {
        if (p.node) {
          p.node.computeWorldMatrix(true);
          p.position.copyFrom(p.node.getAbsolutePosition());
        } else {
          const pb = tree.particles[p.parentIndex].node!;
          Vector3.TransformCoordinatesToRef(p.endOffset, pb.getWorldMatrix(), p.position);
        }
        p.prevPosition.copyFrom(p.position);
      }
    }
    this.objectPrevPosition.copyFrom(this.owner.getAbsolutePosition());
    this.time = 0;
  }

  update(dt: number) {
    const s = this.params;
    syncWorld(this.owner);
    this.objectScale = lossyScaleX(this.owner);
    this.owner.getAbsolutePosition().subtractToRef(this.objectPrevPosition, this.objectMove);
    this.objectPrevPosition.copyFrom(this.owner.getAbsolutePosition());
    for (const tree of this.trees) {
      syncWorld(tree.root);
      transformDirection(tree.root, tree.localGravity, tree.restGravity);
      for (const p of tree.particles) {
        if (!p.node) continue;
        p.node.computeWorldMatrix(true);
        p.transformPosition.copyFrom(p.node.getAbsolutePosition());
        p.transformLocalPosition.copyFrom(p.node.position);
        p.transformLocalToWorld.copyFrom(p.node.getWorldMatrix());
      }
    }
    for (const c of this.colliders) {
      syncWorld(c.node);
      c.prepare();
    }
    let loop = 1;
    let timeVar = 1;
    if (s.updateMode === UpdateMode.Default) {
      if (s.updateRate > 0) timeVar = dt * s.updateRate;
    } else if (s.updateRate > 0) {
      const frameTime = 1 / s.updateRate;
      this.time += dt;
      loop = 0;
      while (this.time >= frameTime) {
        this.time -= frameTime;
        if (++loop >= 3) {
          this.time = 0;
          break;
        }
      }
    }
    if (loop > 0) {
      for (let i = 0; i < loop; i++) {
        this.updateParticles1(timeVar, i);
        this.updateParticles2(timeVar);
      }
    } else {
      this.skipUpdateParticles();
    }
    this.applyParticlesToTransforms();
  }

  moveParticles(q: Quaternion, pivotFrom: Vector3, pivotTo: Vector3) {
    for (const tree of this.trees) {
      for (const p of tree.particles) {
        for (const v of [p.position, p.prevPosition]) {
          v.subtractInPlace(pivotFrom).rotateByQuaternionToRef(q, v).addInPlace(pivotTo);
        }
      }
    }
  }

  get colliderCount(): number {
    return this.colliders.length;
  }

  private updateParticles1(timeVar: number, loopIndex: number) {
    const s = this.params;
    for (const tree of this.trees) {
      const force = s.gravity.clone();
      const len = force.length();
      if (len > 0) {
        const fdir = force.scale(1 / len);
        force.subtractInPlace(fdir.scale(Math.max(Vector3.Dot(tree.restGravity, fdir), 0)));
      }
      force.addInPlace(s.force).scaleInPlace(this.objectScale * timeVar);
      const objectMove = loopIndex === 0 ? this.objectMove : Vector3.ZeroReadOnly;
      for (const p of tree.particles) {
        if (p.parentIndex >= 0) {
          const v = p.position.subtract(p.prevPosition);
          const rmove = objectMove.scale(p.inert);
          p.prevPosition.copyFrom(p.position).addInPlace(rmove);
          let damping = p.damping;
          if (p.isCollide) {
            damping = Math.min(damping + p.friction, 1);
            p.isCollide = false;
          }
          p.position.addInPlace(v.scaleInPlace(1 - damping)).addInPlace(force).addInPlace(rmove);
        } else {
          p.prevPosition.copyFrom(p.position);
          p.position.copyFrom(p.transformPosition);
        }
      }
    }
  }

  private updateParticles2(timeVar: number) {
    const s = this.params;
    for (const tree of this.trees) {
      const ps = tree.particles;
      for (let i = 1; i < ps.length; i++) {
        const p = ps[i];
        const p0 = ps[p.parentIndex];
        const restLen = p.node
          ? Vector3.Distance(p0.transformPosition, p.transformPosition)
          : Vector3.TransformNormal(p.endOffset, p0.transformLocalToWorld).length();
        const stiffness = 1 + (p.stiffness - 1) * s.weight;
        if (stiffness > 0 || p.elasticity > 0) {
          M_TMP2.copyFrom(p0.transformLocalToWorld);
          M_TMP2.setTranslation(p0.position);
          const restPos = Vector3.TransformCoordinates(p.node ? p.transformLocalPosition : p.endOffset, M_TMP2);
          const d = restPos.subtract(p.position);
          p.position.addInPlace(d.scale(p.elasticity * timeVar));
          if (stiffness > 0) {
            restPos.subtractToRef(p.position, d);
            const len = d.length();
            const maxLen = restLen * (1 - stiffness) * 2;
            if (len > maxLen) p.position.addInPlace(d.scaleInPlace((len - maxLen) / len));
          }
        }
        if (this.colliders.length > 0) {
          const particleRadius = p.radius * this.objectScale;
          for (const c of this.colliders) {
            if (c.collide(p.position, particleRadius)) p.isCollide = true;
          }
        }
        if (s.freezeAxis > 0 && s.freezeAxis <= 3) {
          const normal = Vector3.TransformNormal(AXES[s.freezeAxis - 1], p0.transformLocalToWorld).normalize();
          const dist = Vector3.Dot(normal, p.position.subtract(p0.position));
          p.position.subtractInPlace(normal.scaleInPlace(dist));
        }
        const dd = p0.position.subtract(p.position);
        const leng = dd.length();
        if (leng > 0) p.position.addInPlace(dd.scaleInPlace((leng - restLen) / leng));
      }
    }
  }

  private skipUpdateParticles() {
    const s = this.params;
    for (const tree of this.trees) {
      const ps = tree.particles;
      for (const p of ps) {
        if (p.parentIndex >= 0) {
          p.prevPosition.addInPlace(this.objectMove);
          p.position.addInPlace(this.objectMove);
          const p0 = ps[p.parentIndex];
          const restLen = p.node
            ? Vector3.Distance(p0.transformPosition, p.transformPosition)
            : Vector3.TransformNormal(p.endOffset, p0.transformLocalToWorld).length();
          const stiffness = 1 + (p.stiffness - 1) * s.weight;
          if (stiffness > 0) {
            M_TMP2.copyFrom(p0.transformLocalToWorld);
            M_TMP2.setTranslation(p0.position);
            const restPos = Vector3.TransformCoordinates(p.node ? p.transformLocalPosition : p.endOffset, M_TMP2);
            const d = restPos.subtract(p.position);
            const len = d.length();
            const maxLen = restLen * (1 - stiffness) * 2;
            if (len > maxLen) p.position.addInPlace(d.scaleInPlace((len - maxLen) / len));
          }
          const dd = p0.position.subtract(p.position);
          const leng = dd.length();
          if (leng > 0) p.position.addInPlace(dd.scaleInPlace((leng - restLen) / leng));
        } else {
          p.prevPosition.copyFrom(p.transformPosition);
          p.position.copyFrom(p.transformPosition);
        }
      }
    }
  }

  private applyParticlesToTransforms() {
    for (const tree of this.trees) {
      const ps = tree.particles;
      for (let i = 1; i < ps.length; i++) {
        const p = ps[i];
        const p0 = ps[p.parentIndex];
        const n0 = p0.node!;
        if (p0.childCount <= 1) {
          n0.computeWorldMatrix(true);
          const localPos = p.node ? p.transformLocalPosition : p.endOffset;
          const v0 = transformDirection(n0, localPos, V_TMP);
          const v1 = p.position.subtractToRef(p0.position, V_TMP2);
          if (v0.lengthSquared() > 1e-12 && v1.lengthSquared() > 1e-12) {
            v0.normalize();
            v1.normalize();
            Quaternion.FromUnitVectorsToRef(v0, v1, Q_TMP);
            Q_TMP.multiplyToRef(n0.absoluteRotationQuaternion, Q_TMP);
            setWorldRotation(n0, Q_TMP);
          }
        }
        if (p.node) {
          p.node.setAbsolutePosition(p.position);
          p.node.computeWorldMatrix(true);
        }
      }
    }
  }
}

export interface DynamicBoneSystem {
  reset(): void;
  initTransforms(): void;
  update(dt: number): void;
  moveParticles(q: Quaternion, pivotFrom: Vector3, pivotTo: Vector3): void;
  release?(): void;
  nodes: TransformNode[];
  stats: { bones: number; particles: number; colliders: number };
}

export const setupDynamicBones = (
  objects: UnityObject[],
  transformNodes: Map<string, TransformNode>,
  transforms: Map<string, Json>,
  transformsByGo: Map<string, Json>,
): DynamicBoneSystem | null => {
  const nodeOfGo = (goPtr: JSONValue | undefined): TransformNode | null => {
    const t = transformsByGo.get(ptrId(goPtr));
    return t ? transformNodes.get(String(t.path_id ?? "")) ?? null : null;
  };
  const colliderById = new Map<string, Collider>();
  for (const obj of objects) {
    if (!obj) continue;
    const type = Object.keys(obj)[0];
    if (type !== "DynamicBoneCollider" && type !== "DynamicBonePlaneCollider") continue;
    const c = obj[type] as Json;
    if (!c || num(c.m_Enabled, 1) === 0) continue;
    const node = nodeOfGo(c.m_GameObject);
    const id = String(c.path_id ?? "");
    if (!node || !id) continue;
    const direction = num(c.m_Direction, 1);
    const center = vec(c.m_Center);
    const bound = num(c.m_Bound) as Bound;
    colliderById.set(
      id,
      type === "DynamicBonePlaneCollider"
        ? new PlaneCollider(node, direction, center, bound)
        : new CapsuleCollider(node, direction, center, bound, num(c.m_Radius, 0.5), num(c.m_Height), num(c.m_Radius2)),
    );
  }
  const pathIdOf = new Map<TransformNode, string>();
  transformNodes.forEach((n, pid) => pathIdOf.set(n, pid));
  const childrenOf = (node: TransformNode): TransformNode[] => {
    const t = transforms.get(pathIdOf.get(node) ?? "");
    const ids = ((t?.m_Children ?? []) as JSONValue[]).map(ptrId);
    const ordered = ids.map((id) => transformNodes.get(id)).filter((n): n is TransformNode => !!n && n.parent === node);
    if (ordered.length > 0) return ordered;
    return node.getChildren((c) => pathIdOf.has(c as TransformNode), true) as TransformNode[];
  };
  const bones: DynamicBone[] = [];
  for (const obj of objects) {
    if (!obj || Object.keys(obj)[0] !== "DynamicBone") continue;
    const sb = obj.DynamicBone as Json;
    if (!sb || num(sb.m_Enabled, 1) === 0) continue;
    const owner = nodeOfGo(sb.m_GameObject);
    if (!owner) continue;
    const rootIds = [ptrId(sb.m_Root), ...((sb.m_Roots ?? []) as JSONValue[]).map(ptrId)].filter((id) => id);
    const roots = [...new Set(rootIds)].map((id) => transformNodes.get(id)).filter((n): n is TransformNode => !!n);
    if (roots.length === 0) continue;
    const exclusions = new Set(
      ((sb.m_Exclusions ?? []) as JSONValue[]).map((e) => transformNodes.get(ptrId(e))).filter((n): n is TransformNode => !!n),
    );
    const colliders = ((sb.m_Colliders ?? []) as JSONValue[])
      .map((c) => colliderById.get(ptrId(c)))
      .filter((c): c is Collider => !!c);
    const bone = new DynamicBone(
      owner,
      {
        updateRate: num(sb.m_UpdateRate, 60),
        updateMode: num(sb.m_UpdateMode, UpdateMode.Normal),
        damping: num(sb.m_Damping, 0.1),
        dampingDistrib: curveKeys(sb.m_DampingDistrib),
        elasticity: num(sb.m_Elasticity, 0.1),
        elasticityDistrib: curveKeys(sb.m_ElasticityDistrib),
        stiffness: num(sb.m_Stiffness, 0.1),
        stiffnessDistrib: curveKeys(sb.m_StiffnessDistrib),
        inert: num(sb.m_Inert),
        inertDistrib: curveKeys(sb.m_InertDistrib),
        friction: num(sb.m_Friction),
        frictionDistrib: curveKeys(sb.m_FrictionDistrib),
        radius: num(sb.m_Radius),
        radiusDistrib: curveKeys(sb.m_RadiusDistrib),
        endLength: num(sb.m_EndLength),
        endOffset: vec(sb.m_EndOffset),
        gravity: vec(sb.m_Gravity),
        force: vec(sb.m_Force),
        weight: num(sb.m_BlendWeight, 1),
        freezeAxis: num(sb.m_FreezeAxis),
      },
      colliders,
    );
    bone.setup(roots, childrenOf, exclusions);
    if (bone.particleCount > 1) bones.push(bone);
  }
  if (bones.length === 0) return null;
  return {
    reset: () => bones.forEach((b) => b.resetParticlesPosition()),
    initTransforms: () => bones.forEach((b) => b.initTransforms()),
    update: (dt) => bones.forEach((b) => b.update(dt)),
    moveParticles: (q, from, to) => bones.forEach((b) => b.moveParticles(q, from, to)),
    nodes: [...new Set(bones.flatMap((b) => b.nodes))],
    stats: {
      bones: bones.length,
      particles: bones.reduce((n, b) => n + b.particleCount, 0),
      colliders: colliderById.size,
    },
  };
};

export const combineSystems = (list: (DynamicBoneSystem | null)[]): DynamicBoneSystem | null => {
  const systems = list.filter((s): s is DynamicBoneSystem => !!s);
  if (systems.length <= 1) return systems[0] ?? null;
  return {
    reset: () => systems.forEach((s) => s.reset()),
    initTransforms: () => systems.forEach((s) => s.initTransforms()),
    update: (dt) => systems.forEach((s) => s.update(dt)),
    moveParticles: (q, from, to) => systems.forEach((s) => s.moveParticles(q, from, to)),
    nodes: [...new Set(systems.flatMap((s) => s.nodes))],
    stats: systems.reduce(
      (acc, s) => ({ bones: acc.bones + s.stats.bones, particles: acc.particles + s.stats.particles, colliders: acc.colliders + s.stats.colliders }),
      { bones: 0, particles: 0, colliders: 0 },
    ),
  };
};

export const createDynamicBoneObservers = (
  scene: Scene,
  systems: DynamicBoneSystem[],
  isEnabled: () => boolean,
  followOffset: () => Vector3 = () => Vector3.ZeroReadOnly as Vector3,
) => {
  let active = false;
  let dirty = false;
  let last = performance.now();
  const camRot = new Quaternion();
  const camTarget = new Vector3();
  const readCamera = (rot: Quaternion, target: Vector3): boolean => {
    const camera = scene.activeCamera as (Camera & { getTarget?: () => Vector3 }) | null;
    if (!camera?.getTarget) return false;
    camera.getViewMatrix().decompose(undefined, rot);
    target.copyFrom(camera.getTarget()).subtractInPlace(followOffset());
    return true;
  };
  const nextRot = new Quaternion();
  const nextTarget = new Vector3();
  const delta = new Quaternion();
  const update = scene.onBeforeRenderObservable.add(() => {
    const now = performance.now();
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    if (!isEnabled()) {
      if (active) systems.forEach((s) => s.release?.());
      active = false;
      return;
    }
    if (!active) {
      systems.forEach((s) => s.reset());
      readCamera(camRot, camTarget);
      active = true;
    }
    if (readCamera(nextRot, nextTarget)) {
      Quaternion.InverseToRef(nextRot, delta);
      delta.multiplyInPlace(camRot);
      const turned = 1 - Math.abs(Quaternion.Dot(camRot, nextRot)) > 1e-10;
      const moved = Vector3.DistanceSquared(camTarget, nextTarget) > 1e-12;
      if (turned || moved) systems.forEach((s) => s.moveParticles(delta, camTarget, nextTarget));
      camRot.copyFrom(nextRot);
      camTarget.copyFrom(nextTarget);
    }
    if (dt <= 0) return;
    systems.forEach((s) => s.update(dt));
    dirty = true;
  });
  const reset = scene.onAfterRenderObservable.add(() => {
    if (!dirty) return;
    dirty = false;
    systems.forEach((s) => s.initTransforms());
  });
  return { update, reset };
};
