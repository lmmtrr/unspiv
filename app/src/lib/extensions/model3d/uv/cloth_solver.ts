import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Collider } from "./dynamic_bone";

export interface ClothParticle {
  fixed: boolean;
  parent: number;
  root: number;
  tetherMin: number;
  tetherMax: number;
  damping: number;
  radius: number;
  maxDistance: number;
  backstop: number;
  backstopRadius: number;
  restoration: number;
  angleLimit: number;
  spring: number;
}

export interface ClothLink {
  a: number;
  b: number;
  length: number;
  stiffness: number;
}

export interface SpeedLimits {
  center: () => Vector3;
  movement: number;
  rotation: number;
  particle: number;
}

export interface ClothSettings {
  rate: number;
  friction: number;
  velocityAttenuation: number;
  acceleration: (out: Vector3) => void;
  limits?: SpeedLimits;
}

const MAX_STEPS = 24;
const ITERATIONS = 2;
const MIN_JUMP = 0.5;
const MOVE_SMOOTHING = 0.02;

export const defaultParticle = (): ClothParticle => ({
  fixed: false,
  parent: -1,
  root: -1,
  tetherMin: 0,
  tetherMax: Infinity,
  damping: 0,
  radius: 0,
  maxDistance: Infinity,
  backstop: Infinity,
  backstopRadius: Infinity,
  restoration: 0,
  angleLimit: Infinity,
  spring: 0,
});

class PendingMove {
  readonly turn = Quaternion.Identity();
  readonly from = new Vector3();
  readonly to = new Vector3();

  get isEmpty(): boolean {
    return this.turn.equals(Quaternion.Identity()) && this.from.equals(this.to);
  }

  clear() {
    this.turn.copyFromFloats(0, 0, 0, 1);
    this.from.setAll(0);
    this.to.setAll(0);
  }

  add(turn: Quaternion, from: Vector3, to: Vector3) {
    if (this.isEmpty) {
      this.from.copyFrom(from);
      this.to.copyFrom(from);
    }
    this.to.subtractInPlace(from).applyRotationQuaternionInPlace(turn).addInPlace(to);
    turn.multiplyToRef(this.turn, this.turn).normalize();
  }

  take(share: number): { turn: Quaternion; from: Vector3; to: Vector3 } {
    const turn = Quaternion.Slerp(Quaternion.Identity(), this.turn, share);
    const from = this.from.clone();
    const to = Vector3.Lerp(from, this.to, share);
    this.turn.multiplyInPlace(Quaternion.Inverse(turn)).normalize();
    this.from.copyFrom(to);
    return { turn, from, to };
  }
}

export class ClothSolver {
  readonly position: Float64Array;
  readonly target: Float64Array;
  readonly normal: Float64Array;
  private readonly current: Float64Array;
  private readonly previous: Float64Array;
  private readonly offset: Float64Array;
  private readonly lastOffset: Float64Array;
  private readonly lastTarget: Float64Array;
  private readonly goal: Float64Array;
  private readonly turns: Quaternion[];
  private readonly order: number[];
  private readonly hasAngles: boolean;
  private readonly given = new PendingMove();
  private readonly smoothed = new PendingMove();
  private time = 0;

  constructor(
    readonly particles: ClothParticle[],
    private links: ClothLink[],
    private settings: ClothSettings,
  ) {
    const size = particles.length * 3;
    this.position = new Float64Array(size);
    this.current = new Float64Array(size);
    this.offset = new Float64Array(size);
    this.lastOffset = new Float64Array(size);
    this.previous = new Float64Array(size);
    this.target = new Float64Array(size);
    this.lastTarget = new Float64Array(size);
    this.goal = new Float64Array(size);
    this.normal = new Float64Array(size);
    this.turns = particles.map(() => Quaternion.Identity());
    this.order = this.parentsFirst();
    this.hasAngles = particles.some((p) => p.restoration > 0 || p.angleLimit < Infinity);
  }

  private parentsFirst(): number[] {
    const children = this.particles.map((): number[] => []);
    const order: number[] = [];
    this.particles.forEach((p, i) => (p.parent >= 0 ? children[p.parent] : order).push(i));
    for (let i = 0; i < order.length; i++) order.push(...children[order[i]]);
    return order;
  }

  reset() {
    for (const list of [this.position, this.current, this.previous, this.lastTarget, this.goal]) list.set(this.target);
    for (const list of [this.offset, this.lastOffset]) list.fill(0);
    this.clearMove();
    this.time = 0;
  }

  follow(motion: Matrix, share: number) {
    if (share === 0) return;
    const m = motion.m;
    for (const list of [this.current, this.previous]) {
      for (let o = 0; o < list.length; o += 3) {
        const [x, y, z] = [list[o], list[o + 1], list[o + 2]];
        list[o] += (x * m[0] + y * m[4] + z * m[8] + m[12] - x) * share;
        list[o + 1] += (x * m[1] + y * m[5] + z * m[9] + m[13] - y) * share;
        list[o + 2] += (x * m[2] + y * m[6] + z * m[10] + m[14] - z) * share;
      }
    }
  }

  bounds(): { center: Vector3; radius: number } {
    const center = this.average(this.target);
    let radius = 0;
    for (let o = 0; o < this.target.length; o += 3) {
      radius = Math.max(radius, Math.hypot(this.target[o] - center.x, this.target[o + 1] - center.y, this.target[o + 2] - center.z));
    }
    return { center, radius };
  }

  private average(list: Float64Array): Vector3 {
    const sum = new Vector3();
    for (let o = 0; o < list.length; o += 3) sum.addInPlaceFromFloats(list[o], list[o + 1], list[o + 2]);
    return sum.scaleInPlace(3 / Math.max(list.length, 3));
  }

  private followJump() {
    const { center, radius } = this.bounds();
    const jump = center.subtract(this.average(this.lastTarget));
    if (jump.length() <= Math.max(radius * 2, MIN_JUMP)) return;
    for (const list of [this.current, this.previous, this.lastTarget]) {
      for (let o = 0; o < list.length; o += 3) {
        list[o] += jump.x;
        list[o + 1] += jump.y;
        list[o + 2] += jump.z;
      }
    }
  }

  advance(dt: number, colliders: Collider[]) {
    this.followJump();
    const step = 1 / this.settings.rate;
    let span = this.time + dt;
    this.time = span;
    const due = Math.floor(this.time / step + 1e-6);
    this.time = Math.max(0, this.time - due * step);
    const steps = Math.min(due, MAX_STEPS);
    for (let i = 1; i <= steps; i++) {
      for (let k = 0; k < this.goal.length; k++) this.goal[k] = this.lastTarget[k] + ((this.target[k] - this.lastTarget[k]) * i) / steps;
      this.takeMove(Math.min(step / span, 1), 1 - Math.exp(-step / MOVE_SMOOTHING), step);
      span -= step;
      this.integrate(step);
      this.applyTethers();
      if (this.hasAngles) this.applyAngles();
      for (let n = 0; n < ITERATIONS; n++) this.applyLinks();
      if (colliders.length > 0) this.applyColliders(colliders);
      this.applyMotionLimits();
      this.lastOffset.set(this.offset);
      for (let k = 0; k < this.offset.length; k++) this.offset[k] = this.current[k] - this.goal[k];
    }
    if (steps > 0) this.lastTarget.set(this.target);
    if (due > steps) this.clearMove();
    this.pinFixed(this.target);
    this.show(this.time / step);
  }

  private show(ratio: number) {
    const { position, target, offset, lastOffset } = this;
    for (let k = 0; k < position.length; k++) position[k] = target[k] + lastOffset[k] + (offset[k] - lastOffset[k]) * ratio;
    this.particles.forEach((p, i) => {
      if (p.fixed) position.set(target.subarray(i * 3, i * 3 + 3), i * 3);
    });
  }

  private pinFixed(source: Float64Array) {
    this.particles.forEach((p, i) => {
      if (!p.fixed) return;
      for (let k = i * 3; k < i * 3 + 3; k++) this.current[k] = this.previous[k] = source[k];
    });
  }

  private integrate(step: number) {
    const { current: position, previous, goal } = this;
    const acceleration = new Vector3();
    this.settings.acceleration(acceleration);
    const pull = [acceleration.x * step * step, acceleration.y * step * step, acceleration.z * step * step];
    this.pinFixed(goal);
    const fastest = (this.settings.limits?.particle ?? Infinity) * step;
    this.particles.forEach((p, i) => {
      if (p.fixed) return;
      const o = i * 3;
      const speed = Math.hypot(position[o] - previous[o], position[o + 1] - previous[o + 1], position[o + 2] - previous[o + 2]) * (1 - p.damping);
      const keep = (1 - p.damping) * (speed > fastest ? fastest / speed : 1);
      for (let axis = 0; axis < 3; axis++) {
        const k = o + axis;
        const velocity = (position[k] - previous[k]) * keep;
        previous[k] = position[k];
        position[k] += velocity + pull[axis];
        position[k] += (goal[k] - position[k]) * p.spring;
      }
    });
  }

  private applyTethers() {
    const { current: position } = this;
    this.particles.forEach((p, i) => {
      if (p.fixed || p.root < 0) return;
      const [o, r] = [i * 3, p.root * 3];
      const [x, y, z] = [position[o] - position[r], position[o + 1] - position[r + 1], position[o + 2] - position[r + 2]];
      const length = Math.hypot(x, y, z);
      if (length < 1e-9) return;
      const scale = Math.min(Math.max(length, p.tetherMin), p.tetherMax) / length;
      if (scale === 1) return;
      position[o] = position[r] + x * scale;
      position[o + 1] = position[r + 1] + y * scale;
      position[o + 2] = position[r + 2] + z * scale;
    });
  }

  private applyAngles() {
    const { current: position, previous, goal, turns } = this;
    const wanted = new Vector3();
    const current = new Vector3();
    const axis = new Vector3();
    const turn = new Quaternion();
    for (const i of this.order) {
      const p = this.particles[i];
      if (p.parent < 0) {
        turns[i].copyFromFloats(0, 0, 0, 1);
        continue;
      }
      const [o, b] = [i * 3, p.parent * 3];
      wanted.set(goal[o] - goal[b], goal[o + 1] - goal[b + 1], goal[o + 2] - goal[b + 2]).rotateByQuaternionToRef(turns[p.parent], wanted);
      const read = () => current.set(position[o] - position[b], position[o + 1] - position[b + 1], position[o + 2] - position[b + 2]);
      read();
      const length = current.length();
      if (!p.fixed && length > 1e-9 && wanted.lengthSquared() > 1e-18) {
        const before = [position[o], position[o + 1], position[o + 2]];
        const next = current.add(wanted.subtract(current).scaleInPlace(p.restoration));
        Vector3.CrossToRef(wanted, next, axis);
        const angle = Math.atan2(axis.length(), Vector3.Dot(wanted, next));
        if (angle > p.angleLimit && axis.lengthSquared() > 1e-18) {
          Quaternion.RotationAxisToRef(axis.normalize(), p.angleLimit, turn);
          wanted.rotateByQuaternionToRef(turn, next);
        }
        position[o] = position[b] + next.x;
        position[o + 1] = position[b + 1] + next.y;
        position[o + 2] = position[b + 2] + next.z;
        for (let k = 0; k < 3; k++) previous[o + k] += (position[o + k] - before[k]) * this.settings.velocityAttenuation;
        read();
      }
      if (wanted.lengthSquared() < 1e-18 || current.lengthSquared() < 1e-18) {
        turns[i].copyFrom(turns[p.parent]);
        continue;
      }
      Quaternion.FromUnitVectorsToRef(wanted.normalize(), current.normalize(), turn);
      turn.multiplyToRef(turns[p.parent], turns[i]);
    }
  }

  private applyLinks() {
    const { current: position, particles } = this;
    for (const { a, b, length, stiffness } of this.links) {
      const weightA = particles[a].fixed ? 0 : 1;
      const weightB = particles[b].fixed ? 0 : 1;
      if (weightA + weightB === 0) continue;
      const [i, j] = [a * 3, b * 3];
      const [x, y, z] = [position[j] - position[i], position[j + 1] - position[i + 1], position[j + 2] - position[i + 2]];
      const now = Math.hypot(x, y, z);
      if (now < 1e-9) continue;
      const share = ((now - length) / now) * (stiffness / (weightA + weightB));
      position[i] += x * share * weightA;
      position[i + 1] += y * share * weightA;
      position[i + 2] += z * share * weightA;
      position[j] -= x * share * weightB;
      position[j + 1] -= y * share * weightB;
      position[j + 2] -= z * share * weightB;
    }
  }

  private applyColliders(colliders: Collider[]) {
    const { current: position, previous } = this;
    const point = new Vector3();
    const push = new Vector3();
    this.particles.forEach((p, i) => {
      if (p.fixed) return;
      const o = i * 3;
      for (const collider of colliders) {
        point.set(position[o], position[o + 1], position[o + 2]);
        if (!collider.collide(point, p.radius)) continue;
        push.set(point.x - position[o], point.y - position[o + 1], point.z - position[o + 2]);
        position.set([point.x, point.y, point.z], o);
        if (push.lengthSquared() < 1e-18) continue;
        push.normalize();
        const slide = [position[o] - previous[o], position[o + 1] - previous[o + 1], position[o + 2] - previous[o + 2]];
        const rise = slide[0] * push.x + slide[1] * push.y + slide[2] * push.z;
        previous[o] += (slide[0] - push.x * rise) * this.settings.friction;
        previous[o + 1] += (slide[1] - push.y * rise) * this.settings.friction;
        previous[o + 2] += (slide[2] - push.z * rise) * this.settings.friction;
      }
    });
  }

  private applyMotionLimits() {
    const { current: position, goal } = this;
    this.particles.forEach((p, i) => {
      if (p.fixed) return;
      const o = i * 3;
      if (p.backstop < Infinity) this.keepInFront(p, o);
      if (p.maxDistance === Infinity) return;
      const [x, y, z] = [position[o] - goal[o], position[o + 1] - goal[o + 1], position[o + 2] - goal[o + 2]];
      const distance = Math.hypot(x, y, z);
      if (distance <= p.maxDistance) return;
      const scale = p.maxDistance / distance;
      position[o] = goal[o] + x * scale;
      position[o + 1] = goal[o + 1] + y * scale;
      position[o + 2] = goal[o + 2] + z * scale;
    });
  }

  private keepInFront(p: ClothParticle, o: number) {
    const { current: position, goal, normal } = this;
    const [nx, ny, nz] = [normal[o], normal[o + 1], normal[o + 2]];
    if (nx === 0 && ny === 0 && nz === 0) return;
    if (p.backstopRadius === Infinity) {
      const behind = (position[o] - goal[o]) * nx + (position[o + 1] - goal[o + 1]) * ny + (position[o + 2] - goal[o + 2]) * nz + p.backstop;
      if (behind >= 0) return;
      position[o] -= nx * behind;
      position[o + 1] -= ny * behind;
      position[o + 2] -= nz * behind;
      return;
    }
    const back = p.backstop + p.backstopRadius;
    const center = [goal[o] - nx * back, goal[o + 1] - ny * back, goal[o + 2] - nz * back];
    const away = [position[o] - center[0], position[o + 1] - center[1], position[o + 2] - center[2]];
    const distance = Math.hypot(away[0], away[1], away[2]);
    if (distance >= p.backstopRadius || distance < 1e-9) return;
    for (let k = 0; k < 3; k++) position[o + k] = center[k] + (away[k] * p.backstopRadius) / distance;
  }

  move(q: Quaternion, from: Vector3, to: Vector3) {
    this.given.add(q, from, to);
  }

  private clearMove() {
    this.given.clear();
    this.smoothed.clear();
  }

  private limitMove(move: { turn: Quaternion; from: Vector3; to: Vector3 }, step: number) {
    const { limits } = this.settings;
    if (!limits) return move;
    const center = limits.center();
    const shift = center.subtract(move.from).applyRotationQuaternionInPlace(move.turn).addInPlace(move.to).subtractInPlace(center);
    const angle = 2 * Math.acos(Math.min(Math.abs(move.turn.w), 1));
    const distance = shift.length();
    const reach = limits.movement * step;
    const reachAngle = limits.rotation * step;
    if (distance <= reach && angle <= reachAngle) return move;
    return {
      turn: angle > reachAngle ? Quaternion.Slerp(Quaternion.Identity(), move.turn, reachAngle / angle) : move.turn,
      from: center,
      to: center.add(distance > reach ? shift.scaleInPlace(reach / distance) : shift),
    };
  }

  private takeMove(dueShare: number, smoothShare: number, step: number) {
    if (!this.given.isEmpty) {
      const due = this.given.take(dueShare);
      this.smoothed.add(due.turn, due.from, due.to);
    }
    if (this.smoothed.isEmpty) return;
    const { turn, from, to } = this.limitMove(this.smoothed.take(smoothShare), step);
    const v = new Vector3();
    for (const list of [this.current, this.previous]) {
      for (let o = 0; o < list.length; o += 3) {
        v.set(list[o] - from.x, list[o + 1] - from.y, list[o + 2] - from.z).applyRotationQuaternionInPlace(turn).addInPlace(to);
        list.set([v.x, v.y, v.z], o);
      }
    }
  }
}

export interface Tether {
  parent: number;
  root: number;
  distance: number;
}

export const findTethers = (count: number, edges: Array<[number, number]>, isFixed: (i: number) => boolean, lengthOf: (a: number, b: number) => number): Tether[] => {
  const near = Array.from({ length: count }, (): Array<[number, number]> => []);
  for (const [a, b] of edges) {
    const length = lengthOf(a, b);
    near[a].push([b, length]);
    near[b].push([a, length]);
  }
  const tethers = near.map((_, i): Tether => (isFixed(i) ? { parent: -1, root: i, distance: 0 } : { parent: -1, root: -1, distance: Infinity }));
  const queue = tethers.flatMap((t, i) => (t.root === i ? [i] : []));
  const queued = new Uint8Array(count);
  for (let n = 0; n < queue.length; n++) {
    const i = queue[n];
    queued[i] = 0;
    for (const [other, length] of near[i]) {
      const distance = tethers[i].distance + length;
      if (distance >= tethers[other].distance - 1e-9) continue;
      tethers[other] = { parent: i, root: tethers[i].root, distance };
      if (queued[other]) continue;
      queued[other] = 1;
      queue.push(other);
    }
  }
  return tethers;
};
