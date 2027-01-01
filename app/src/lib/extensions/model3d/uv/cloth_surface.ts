import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { Matrix } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";

export const worldSync = (nodes: TransformNode[]): (() => void) => {
  const depths = new Map<TransformNode, number>();
  const depthOf = (node: TransformNode): number => {
    const known = depths.get(node);
    if (known !== undefined) return known;
    const parent = node.parent as TransformNode | null;
    const depth = parent ? depthOf(parent) + 1 : 0;
    depths.set(node, depth);
    return depth;
  };
  nodes.forEach(depthOf);
  const ordered = [...depths].sort((a, b) => a[1] - b[1]).map(([node]) => node);
  return () => ordered.forEach((node) => node.computeWorldMatrix(true));
};

export const weld = (positions: ArrayLike<number>): { groups: Int32Array; first: number[] } => {
  const known = new Map<string, number>();
  const first: number[] = [];
  const groups = new Int32Array(Math.floor(positions.length / 3));
  for (let v = 0; v < groups.length; v++) {
    const key = `${positions[v * 3]},${positions[v * 3 + 1]},${positions[v * 3 + 2]}`;
    let group = known.get(key);
    if (group === undefined) {
      group = first.length;
      known.set(key, group);
      first.push(v);
    }
    groups[v] = group;
  }
  return { groups, first };
};

export interface ClothEdges {
  sides: Array<[number, number]>;
  bends: Array<[number, number]>;
}

export const findEdges = (triangles: number[], count: number): ClothEdges => {
  const opposite = new Map<number, number[]>();
  for (let t = 0; t < triangles.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const [a, b, c] = [triangles[t + k], triangles[t + ((k + 1) % 3)], triangles[t + ((k + 2) % 3)]];
      const key = Math.min(a, b) * count + Math.max(a, b);
      const known = opposite.get(key);
      if (known) known.push(c);
      else opposite.set(key, [c]);
    }
  }
  const sides: Array<[number, number]> = [];
  const bends: Array<[number, number]> = [];
  opposite.forEach((corners, key) => {
    sides.push([Math.floor(key / count), key % count]);
    const other = corners.find((c) => c !== corners[0]);
    if (other !== undefined) bends.push([corners[0], other]);
  });
  return { sides, bends };
};

interface SkinSource {
  inverseBind: Matrix;
  node: TransformNode;
}

export class ClothSurface {
  readonly count: number;
  readonly triangles: number[] = [];
  private readonly rest: Float32Array;
  private readonly restNormals: Float32Array;
  private readonly positions: Float32Array;
  private readonly normals: Float32Array;
  private readonly linear: Float64Array;
  private readonly posedNormals: Float64Array;
  private readonly bones = new Map<number, SkinSource>();
  private readonly boneIndices: ArrayLike<number> | null = null;
  private readonly boneWeights: ArrayLike<number> | null = null;
  private readonly sync: () => void;
  private side = 0;

  private constructor(
    readonly mesh: Mesh,
    readonly groups: Int32Array,
    private first: number[],
  ) {
    this.count = first.length;
    this.rest = Float32Array.from(mesh.getVerticesData(VertexBuffer.PositionKind)!);
    this.restNormals = Float32Array.from(mesh.getVerticesData(VertexBuffer.NormalKind) ?? new Float32Array(this.rest.length));
    this.positions = this.rest.slice();
    this.normals = this.restNormals.slice();
    this.linear = new Float64Array(this.count * 9);
    this.posedNormals = new Float64Array(this.count * 3);
    const indices = mesh.getIndices() ?? [];
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const [a, b, c] = [groups[indices[i]], groups[indices[i + 1]], groups[indices[i + 2]]];
      if (a !== b && b !== c && c !== a) this.triangles.push(a, b, c);
    }
    if (mesh.skeleton) {
      this.boneIndices = mesh.getVerticesData(VertexBuffer.MatricesIndicesKind);
      this.boneWeights = mesh.getVerticesData(VertexBuffer.MatricesWeightsKind);
      for (const v of first) {
        for (let k = v * 4; k < v * 4 + 4; k++) {
          const index = this.boneIndices?.[k] ?? 0;
          if (!(this.boneWeights?.[k]! > 0) || this.bones.has(index)) continue;
          const bone = mesh.skeleton.bones[index];
          const node = bone?.getTransformNode();
          if (node) this.bones.set(index, { inverseBind: bone.getAbsoluteInverseBindMatrix(), node });
        }
      }
    }
    this.sync = worldSync(this.bones.size > 0 ? [...this.bones.values()].map(({ node }) => node) : [mesh]);
  }

  static create(mesh: Mesh, original: ArrayLike<number> | undefined): ClothSurface | null {
    const current = mesh.getVerticesData(VertexBuffer.PositionKind);
    if (!current) return null;
    const { groups, first } = weld(original?.length === current.length ? original : current);
    const surface = new ClothSurface(mesh, groups, first);
    return surface.triangles.length > 0 ? surface : null;
  }

  pose(target: Float64Array, normal: Float64Array) {
    this.sync();
    const worlds = new Map([...this.bones].map(([index, { inverseBind, node }]) => [index, inverseBind.multiply(node.getWorldMatrix()).m]));
    const own = this.mesh.getWorldMatrix().m;
    const m = new Float64Array(16);
    for (let i = 0; i < this.count; i++) {
      const v = this.first[i];
      m.fill(0);
      let total = 0;
      if (this.boneIndices && this.boneWeights) {
        for (let k = v * 4; k < v * 4 + 4; k++) {
          const weight = this.boneWeights[k];
          const world = weight > 0 ? worlds.get(this.boneIndices[k]) : undefined;
          if (!world) continue;
          total += weight;
          for (let n = 0; n < 16; n++) m[n] += world[n] * weight;
        }
      }
      if (total > 0) for (let n = 0; n < 16; n++) m[n] /= total;
      else m.set(own);
      const [x, y, z] = [this.rest[v * 3], this.rest[v * 3 + 1], this.rest[v * 3 + 2]];
      for (let k = 0; k < 3; k++) {
        target[i * 3 + k] = x * m[k] + y * m[4 + k] + z * m[8 + k] + m[12 + k];
        for (let row = 0; row < 3; row++) this.linear[i * 9 + row * 3 + k] = m[row * 4 + k];
      }
    }
    if (this.side === 0) this.side = this.findSide(target);
    this.smoothNormals(target, normal);
    this.posedNormals.set(normal);
  }

  private findSide(target: Float64Array): number {
    this.side = 1;
    const smooth = new Float64Array(target.length);
    this.smoothNormals(target, smooth);
    let sum = 0;
    for (let i = 0; i < this.count; i++) {
      const n = this.first[i] * 3;
      for (let k = 0; k < 3; k++) {
        const posed = [0, 1, 2].reduce((total, row) => total + this.restNormals[n + row] * this.linear[i * 9 + row * 3 + k], 0);
        sum += posed * smooth[i * 3 + k];
      }
    }
    return sum < 0 ? -1 : 1;
  }

  private smoothNormals(p: Float64Array, out: Float64Array) {
    out.fill(0);
    for (let t = 0; t < this.triangles.length; t += 3) {
      const [a, b, c] = [this.triangles[t] * 3, this.triangles[t + 1] * 3, this.triangles[t + 2] * 3];
      const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const cross = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      for (const o of [a, b, c]) for (let k = 0; k < 3; k++) out[o + k] += cross[k];
    }
    for (let o = 0; o < out.length; o += 3) {
      const scale = this.side / (Math.hypot(out[o], out[o + 1], out[o + 2]) || 1);
      for (let k = 0; k < 3; k++) out[o + k] *= scale;
    }
  }

  write(position: Float64Array, target: Float64Array) {
    const bent = new Float64Array(position.length);
    this.smoothNormals(position, bent);
    const shift = new Float64Array(position.length);
    const tilt = new Float64Array(position.length);
    const l = this.linear;
    for (let i = 0; i < this.count; i++) {
      const [a, b, c, d, e, f, g, h, j] = l.subarray(i * 9, i * 9 + 9);
      const [c0, c1, c2] = [e * j - f * h, f * g - d * j, d * h - e * g];
      const det = a * c0 + b * c1 + c * c2;
      if (Math.abs(det) < 1e-18) continue;
      const inverse = [c0, c * h - b * j, b * f - c * e, c1, a * j - c * g, c * d - a * f, c2, b * g - a * h, a * e - b * d];
      const scale = Math.cbrt(Math.abs(det));
      const o = i * 3;
      for (let k = 0; k < 3; k++) {
        for (let row = 0; row < 3; row++) {
          const factor = inverse[row * 3 + k] / det;
          shift[o + k] += (position[o + row] - target[o + row]) * factor;
          tilt[o + k] += (bent[o + row] - this.posedNormals[o + row]) * factor * scale;
        }
      }
    }
    for (let v = 0; v < this.groups.length; v++) {
      const [o, from] = [v * 3, this.groups[v] * 3];
      const n = [0, 1, 2].map((k) => this.restNormals[o + k] + tilt[from + k]);
      const length = Math.hypot(n[0], n[1], n[2]) || 1;
      for (let k = 0; k < 3; k++) {
        this.positions[o + k] = this.rest[o + k] + shift[from + k];
        this.normals[o + k] = n[k] / length;
      }
    }
    this.upload(this.positions, this.normals);
  }

  release() {
    this.upload(this.rest, this.restNormals);
  }

  private upload(positions: Float32Array, normals: Float32Array) {
    if (this.mesh.isDisposed()) return;
    this.mesh.updateVerticesData(VertexBuffer.PositionKind, positions);
    this.mesh.updateVerticesData(VertexBuffer.NormalKind, normals);
  }

  edges(): ClothEdges {
    return findEdges(this.triangles, this.count);
  }
}
