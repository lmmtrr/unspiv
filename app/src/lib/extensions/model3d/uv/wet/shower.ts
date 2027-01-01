import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import type { Ray } from "@babylonjs/core/Culling/ray";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import type { Observer } from "@babylonjs/core/Misc/observable";
import type { Scene } from "@babylonjs/core/scene";
import { state } from "../state";
import { createRainClock } from "./rain";
import { createDrips, Nozzle, WaterField, type Aim, type DripCells, type WaterSurface } from "./water";

export const WATER_KIND = "wetWater";
export const SHOWER_WETNESS = 0.7;

const TICK = 0.1;
const FRAME_BUDGET_MS = 2;
const HEAD_DISTANCE = 1;
const HEAD_LIFT = 0.8;
const AIM_HEIGHT = 0.5;
const JETS = 600;
const JET_SPEED = 2.6;
const JET_LENGTH = 0.05;
const JET_WIDTH = 0.0007;
const JET_BEYOND = 1;
const JET_ALPHA = 0.5;
const SPLASH_LENGTH = 0.1;
const SPLASH_SPREAD = 0.045;

interface Member {
  mesh: Mesh;
  read: () => WaterSurface & { normals: ArrayLike<number> };
  normals: ArrayLike<number>;
  positions: ArrayLike<number>;
  field: WaterField | null;
  values: Float32Array;
  boneIndices: ArrayLike<number> | null;
  boneWeights: ArrayLike<number> | null;
}

const poseField = ({ mesh, field, positions, normals, boneIndices, boneWeights }: Member): void => {
  if (!field) return;
  const world = mesh.getWorldMatrix().m;
  const matrices = boneIndices && boneWeights ? (mesh.skeleton?.getTransformMatrices(mesh) ?? null) : null;
  const { position, normal, vertexOf, count } = field;
  const m = new Float64Array(12);
  for (let i = 0; i < count; i++) {
    const v = vertexOf[i];
    let x = positions[v * 3];
    let y = positions[v * 3 + 1];
    let z = positions[v * 3 + 2];
    let nx = normals[v * 3];
    let ny = normals[v * 3 + 1];
    let nz = normals[v * 3 + 2];
    if (matrices) {
      m.fill(0);
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const weight = boneWeights![v * 4 + k];
        const at = boneIndices![v * 4 + k] * 16;
        if (!(weight > 0) || at + 15 >= matrices.length) continue;
        sum += weight;
        for (let row = 0; row < 4; row++) {
          m[row * 3] += matrices[at + row * 4] * weight;
          m[row * 3 + 1] += matrices[at + row * 4 + 1] * weight;
          m[row * 3 + 2] += matrices[at + row * 4 + 2] * weight;
        }
      }
      if (sum > 0) {
        const px = (x * m[0] + y * m[3] + z * m[6] + m[9]) / sum;
        const py = (x * m[1] + y * m[4] + z * m[7] + m[10]) / sum;
        z = (x * m[2] + y * m[5] + z * m[8] + m[11]) / sum;
        x = px;
        y = py;
        const qx = nx * m[0] + ny * m[3] + nz * m[6];
        const qy = nx * m[1] + ny * m[4] + nz * m[7];
        nz = nx * m[2] + ny * m[5] + nz * m[8];
        nx = qx;
        ny = qy;
      }
    }
    position[i * 3] = x * world[0] + y * world[4] + z * world[8] + world[12];
    position[i * 3 + 1] = x * world[1] + y * world[5] + z * world[9] + world[13];
    position[i * 3 + 2] = x * world[2] + y * world[6] + z * world[10] + world[14];
    const wx = nx * world[0] + ny * world[4] + nz * world[8];
    const wy = nx * world[1] + ny * world[5] + nz * world[9];
    const wz = nx * world[2] + ny * world[6] + nz * world[10];
    const length = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
    normal[i * 3] = wx / length;
    normal[i * 3 + 1] = wy / length;
    normal[i * 3 + 2] = wz / length;
  }
};

const isShown = (mesh: Mesh): boolean => !mesh.isDisposed() && mesh.isEnabled() && mesh.isVisible && mesh.visibility > 0;

const eachTriangle = ({ mesh, field }: Member, visit: (a: number, b: number, c: number) => void): void => {
  const indices = mesh.getIndices();
  if (!indices || !field) return;
  for (const { indexStart, indexCount } of mesh.subMeshes) {
    for (let i = indexStart; i + 2 < indexStart + indexCount; i += 3) {
      const a = field.nodeOf[indices[i]];
      const b = field.nodeOf[indices[i + 1]];
      const c = field.nodeOf[indices[i + 2]];
      if (a >= 0 && b >= 0 && c >= 0) visit(a, b, c);
    }
  }
};

const rayDistance = (origin: Vector3, dir: Vector3, p: Float32Array, a: number, b: number, c: number): number => {
  const ax = p[a * 3];
  const ay = p[a * 3 + 1];
  const az = p[a * 3 + 2];
  const ux = p[b * 3] - ax;
  const uy = p[b * 3 + 1] - ay;
  const uz = p[b * 3 + 2] - az;
  const vx = p[c * 3] - ax;
  const vy = p[c * 3 + 1] - ay;
  const vz = p[c * 3 + 2] - az;
  const hx = dir.y * vz - dir.z * vy;
  const hy = dir.z * vx - dir.x * vz;
  const hz = dir.x * vy - dir.y * vx;
  const det = ux * hx + uy * hy + uz * hz;
  if (Math.abs(det) < 1e-14) return Infinity;
  const sx = origin.x - ax;
  const sy = origin.y - ay;
  const sz = origin.z - az;
  const u = (sx * hx + sy * hy + sz * hz) / det;
  if (u < 0 || u > 1) return Infinity;
  const qx = sy * uz - sz * uy;
  const qy = sz * ux - sx * uz;
  const qz = sx * uy - sy * ux;
  const v = (dir.x * qx + dir.y * qy + dir.z * qz) / det;
  if (v < 0 || u + v > 1) return Infinity;
  const t = (vx * qx + vy * qy + vz * qz) / det;
  return t > 0 ? t : Infinity;
};

const noise = (i: number, seed: number): number => {
  const v = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453;
  return v - Math.floor(v);
};

class Jets {
  private readonly mesh: Mesh;
  private readonly material: StandardMaterial;
  private readonly positions = new Float32Array(JETS * 12);
  private readonly colors = new Float32Array(JETS * 16);
  private time = 0;

  constructor(private readonly scene: Scene) {
    this.mesh = new Mesh("__shower", scene);
    this.mesh.metadata = { isOutlineHull: true };
    this.mesh.isPickable = false;
    this.mesh.alwaysSelectAsActiveMesh = true;
    this.mesh.hasVertexAlpha = true;
    const data = new VertexData();
    data.positions = this.positions;
    data.colors = this.colors;
    data.indices = Array.from({ length: JETS }, (_, i) => [0, 1, 2, 0, 2, 3].map((k) => i * 4 + k)).flat();
    data.applyToMesh(this.mesh, true);
    this.material = new StandardMaterial("__shower", scene);
    this.material.disableLighting = true;
    this.material.emissiveColor = new Color3(0.86, 0.93, 1);
    this.material.specularColor = Color3.Black();
    this.material.backFaceCulling = false;
    this.material.disableDepthWrite = true;
    this.mesh.material = this.material;
  }

  show(visible: boolean): void {
    this.mesh.setEnabled(visible);
  }

  update(seconds: number, nozzle: Nozzle): void {
    this.time += seconds;
    const eye = this.scene.activeCamera?.globalPosition ?? Vector3.Zero();
    const { axis, side, up, spread, distance, from } = nozzle;
    const front = nozzle.frontAt(0, 0);
    const length = Math.max(distance, Number.isFinite(front) ? front : 0) + JET_BEYOND;
    for (let i = 0; i < JETS; i++) {
      const cycle = (this.time * JET_SPEED * (0.85 + 0.3 * noise(i, 1))) / length + noise(i, 2);
      const turn = Math.floor(cycle);
      const reach = Math.sqrt(noise(i + turn * 7, 3)) * 0.97;
      const angle = noise(i + turn * 7, 4) * Math.PI * 2;
      const [gx, gy] = [Math.cos(angle) * reach, Math.sin(angle) * reach];
      const at = (cycle - turn) * length;
      const wall = nozzle.frontAt(gx, gy);
      const d = [0, 1, 2].map((k) => axis[k] + (side[k] * gx + up[k] * gy) * spread);
      const point = (s: number): number[] => d.map((v, k) => from[k] + v * s);
      let head = point(Math.min(at, wall));
      let tail = point(Math.max(0, at - JET_LENGTH));
      let alpha = JET_ALPHA * Math.min(1, (length - at) / 0.4);
      const past = (at - wall) / SPLASH_LENGTH;
      if (past > 1) alpha = 0;
      else if (past > 0) {
        const spin = noise(i + turn * 13, 5) * Math.PI * 2;
        const hop = (p: number): number[] =>
          head.map((v, k) => v + (side[k] * Math.cos(spin) + up[k] * Math.sin(spin)) * SPLASH_SPREAD * p - axis[k] * SPLASH_SPREAD * p * 0.8 - (k === 1 ? 0.03 * p * p : 0));
        tail = hop(Math.max(0, past - 0.25));
        head = hop(past);
        alpha *= 1 - past;
      }
      const run = [head[0] - tail[0], head[1] - tail[1], head[2] - tail[2]];
      const look = [eye.x - head[0], eye.y - head[1], eye.z - head[2]];
      const across = [run[1] * look[2] - run[2] * look[1], run[2] * look[0] - run[0] * look[2], run[0] * look[1] - run[1] * look[0]];
      const width = JET_WIDTH / (Math.hypot(across[0], across[1], across[2]) || 1);
      for (let k = 0; k < 3; k++) {
        this.positions[i * 12 + k] = tail[k] - across[k] * width;
        this.positions[i * 12 + 3 + k] = tail[k] + across[k] * width;
        this.positions[i * 12 + 6 + k] = head[k] + across[k] * width;
        this.positions[i * 12 + 9 + k] = head[k] - across[k] * width;
      }
      for (let k = 0; k < 4; k++) this.colors.set([1, 1, 1, Math.max(0, k < 2 ? alpha * 0.15 : alpha)], i * 16 + k * 4);
    }
    this.mesh.updateVerticesData(VertexBuffer.PositionKind, this.positions);
    this.mesh.updateVerticesData(VertexBuffer.ColorKind, this.colors);
  }
}

let placedAim: Aim | null = null;

export class Shower {
  private readonly members = new Map<Mesh, Member>();
  private nozzle = new Nozzle();
  private nextNozzle = new Nozzle();
  private job: Generator<void> | null = null;
  private readonly elapsed = createRainClock();
  private readonly observer: Observer<Scene> | null;
  private jets: Jets | null = null;
  private drips: DripCells = new Map();
  private pending = 0;
  private aimed: Aim | null = placedAim;
  private center: Vector3 | null = null;
  private moved = false;
  version = 0;

  constructor(
    private readonly scene: Scene,
    private readonly onDry: () => void,
  ) {
    this.observer = scene.onBeforeRenderObservable.add(() => this.update());
    scene.onDisposeObservable.addOnce(() => scene.onBeforeRenderObservable.remove(this.observer));
  }

  add(mesh: Mesh, read: Member["read"]): void {
    this.members.set(mesh, { mesh, read, normals: [], positions: [], field: null, values: new Float32Array(0), boneIndices: null, boneWeights: null });
    mesh.onDisposeObservable.addOnce(() => this.members.delete(mesh));
  }

  fieldOf(mesh: Mesh): WaterField | null {
    return this.members.get(mesh)?.field ?? null;
  }

  private open(member: Member): void {
    if (member.field) return;
    const { mesh } = member;
    const surface = member.read();
    member.positions = surface.positions;
    member.normals = surface.normals;
    member.boneIndices = mesh.skeleton ? mesh.getVerticesData(VertexBuffer.MatricesIndicesKind) : null;
    member.boneWeights = mesh.skeleton ? mesh.getVerticesData(VertexBuffer.MatricesWeightsKind) : null;
    member.field = new WaterField(surface);
    member.values = new Float32Array((surface.positions.length / 3) * 2);
    mesh.setVerticesData(WATER_KIND, member.values, true, 2);
  }

  private shown(): Member[] {
    const list = [...this.members.values()].filter(({ mesh }) => isShown(mesh));
    for (const member of list) this.open(member);
    return list;
  }

  private centerOf(members: Member[]): Vector3 | null {
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (const { field } of members) {
      for (let i = 0; i < (field?.count ?? 0); i++) {
        const point = Vector3.FromArray(field!.position, i * 3);
        min.minimizeInPlace(point);
        max.maximizeInPlace(point);
      }
    }
    if (!Number.isFinite(min.x)) return null;
    return new Vector3((min.x + max.x) / 2, min.y + (max.y - min.y) * AIM_HEIGHT, (min.z + max.z) / 2);
  }

  private followView(): void {
    if (!this.center) return;
    const camera = this.scene.activeCamera;
    const back = camera ? camera.getDirection(Vector3.Up()).scale(HEAD_LIFT).subtract(camera.getDirection(Vector3.Forward())) : new Vector3(0, HEAD_LIFT, -1);
    const next = this.aimFrom(this.center, back);
    if (this.aimed?.from.every((v, k) => v === next.from[k])) return;
    this.aimed = next;
    this.moved = true;
  }

  private aimAt(target: Vector3): Aim {
    const eye = this.scene.activeCamera?.globalPosition ?? target.add(new Vector3(0, 0, -1));
    const back = new Vector3(eye.x - target.x, 0, eye.z - target.z);
    if (back.lengthSquared() < 1e-8) back.set(0, 0, -1);
    back.normalize().y = HEAD_LIFT;
    return this.aimFrom(target, back);
  }

  private aimFrom(target: Vector3, back: Vector3): Aim {
    const from = target.add(back.normalize().scale(HEAD_DISTANCE));
    return { from: [from.x, from.y, from.z], target: [target.x, target.y, target.z] };
  }

  aim(): Aim | null {
    if (!this.aimed) {
      const members = this.shown();
      members.forEach(poseField);
      this.center = this.centerOf(members);
    }
    this.followView();
    return this.aimed;
  }

  place(aim: Aim): void {
    placedAim = aim;
    this.turn(aim);
  }

  turn(aim: Aim | null): void {
    this.aimed = aim;
    this.center = null;
    this.moved = true;
    this.pending = Math.max(this.pending, TICK);
  }

  private surface(ray: Ray): Vector3 | null {
    let nearest = Infinity;
    for (const member of this.shown()) {
      const { position } = member.field!;
      eachTriangle(member, (a, b, c) => {
        nearest = Math.min(nearest, rayDistance(ray.origin, ray.direction, position, a, b, c));
      });
    }
    return Number.isFinite(nearest) ? ray.origin.add(ray.direction.scale(nearest)) : null;
  }

  pointAt(ray: Ray): void {
    this.shown().forEach(poseField);
    const target = this.surface(ray);
    if (!target) return;
    const current = this.aim();
    const reach = current ? Vector3.FromArray(current.target).subtract(Vector3.FromArray(current.from)) : null;
    if (!reach || Vector3.Dot(reach, ray.direction) <= 0) return this.place(this.aimAt(target));
    const from = target.subtract(reach);
    this.place({ from: [from.x, from.y, from.z], target: [target.x, target.y, target.z] });
  }

  private follow(): void {
    if (!this.moved || !this.aimed) return;
    this.moved = false;
    this.nozzle.aim(this.aimed);
    for (const member of this.shown()) eachTriangle(member, (a, b, c) => this.nozzle.block(member.field!.position, a, b, c, member.field!.porous[a] === 1));
  }

  private update(): void {
    const passed = this.elapsed(performance.now() / 1000, state.wetClock);
    const flows = state.showerOn && state.wetness > 0 && state.wetness < 1 && this.members.size > 0;
    if (!flows) this.jets?.show(false);
    if (state.wetness <= 0 || state.wetness >= 1) return;
    if (flows) this.followView();
    this.pending += passed;
    if (!this.job && this.pending >= TICK) {
      this.job = this.tick(Math.min(this.pending, TICK * 3), flows);
      this.pending = 0;
    }
    this.work(state.wetClock === null ? FRAME_BUDGET_MS : Infinity);
    if (flows) this.follow();
    if (!flows || !this.nozzle.ready) return;
    this.jets ??= new Jets(this.scene);
    this.jets.show(true);
    this.jets.update(passed, this.nozzle);
  }

  private work(budget: number): void {
    const until = performance.now() + budget;
    while (this.job && performance.now() < until) {
      const { job } = this;
      if (job.next().done && this.job === job) this.job = null;
    }
  }

  private *tick(seconds: number, flows: boolean): Generator<void> {
    if (!flows && ![...this.members.values()].some(({ field }) => field)) return this.onDry();
    const members: Array<Member & { field: WaterField }> = [];
    for (const member of this.members.values()) {
      if (!isShown(member.mesh)) continue;
      this.open(member);
      yield;
      poseField(member);
      yield;
      member.field!.updateSlopes();
      members.push(member as Member & { field: WaterField });
      yield;
    }
    if (flows && !this.aimed) {
      this.center = this.centerOf(members);
      this.followView();
    }
    const { aimed } = this;
    const nozzle = flows && aimed ? this.nextNozzle : null;
    if (nozzle && aimed) {
      nozzle.aim(aimed);
      for (const member of members) {
        eachTriangle(member, (a, b, c) => nozzle.block(member.field.position, a, b, c, member.field.porous[a] === 1));
        yield;
      }
    }
    const next: DripCells = new Map();
    const drips = createDrips(this.drips, next);
    for (const { mesh, field, values } of members) {
      if (nozzle) nozzle.hit(field);
      else field.spray.fill(0);
      field.step(seconds, drips);
      field.write(values);
      if (!mesh.isDisposed()) mesh.updateVerticesData(WATER_KIND, values);
      yield;
    }
    if (nozzle && aimed === this.aimed) [this.nozzle, this.nextNozzle] = [nozzle, this.nozzle];
    this.drips = next;
    this.version++;
    if (!flows && members.every(({ field }) => field.isDry())) this.onDry();
  }
}

const showers = new WeakMap<Scene, Shower>();

export const findShower = (scene: Scene): Shower | null => showers.get(scene) ?? null;

export const isShowerPlaced = (): boolean => placedAim !== null;

export const resetShower = (scene: Scene | null): void => {
  placedAim = null;
  if (scene) findShower(scene)?.turn(null);
};

export const showerOf = (scene: Scene, onDry: () => void): Shower => {
  let shower = showers.get(scene);
  if (!shower) {
    shower = new Shower(scene, onDry);
    showers.set(scene, shower);
  }
  return shower;
};
