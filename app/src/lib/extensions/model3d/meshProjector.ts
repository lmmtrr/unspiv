import type { FloatArray, IndicesArray } from '@babylonjs/core/types';
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { barycentric } from '../../base/pick.js';
import { originalSubMeshes, type ModelView } from './modelPart';

const GRID_MAX_SIDE = 128;
const GRID_TRIS_PER_CELL = 8;

interface PickProjection {
  positions: FloatArray;
  viewFlag: number;
  worldFlag: number;
  poseId: number;
  screen: Float32Array;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  grid: PickGrid | null;
}

interface PickGrid {
  side: number;
  cellW: number;
  cellH: number;
  start: Uint32Array;
  tris: Uint32Array;
}

export class MeshProjector {
  private cache = new Map<Mesh, PickProjection>();
  private subs = new Map<Mesh, Int32Array>();
  private matrix = new Matrix();
  private corner = new Vector3();

  constructor(private view: Pick<ModelView, 'scene' | 'width' | 'height'>) {}

  project(mesh: Mesh, viewProjection: Matrix): PickProjection | null {
    const world = mesh.getWorldMatrix();
    const deformed = !!(mesh.skeleton || mesh.morphTargetManager);
    const poseId = deformed ? (this.view.scene?.getRenderId() ?? 0) : 0;
    let entry = this.cache.get(mesh);
    if (!entry) {
      const data = mesh.getVerticesData(VertexBuffer.PositionKind);
      if (!data) return null;
      entry = {
        positions: data,
        viewFlag: -1,
        worldFlag: -1,
        poseId: -1,
        screen: new Float32Array(data.length),
        minX: 0, minY: 0, maxX: 0, maxY: 0,
        grid: null,
      };
      this.cache.set(mesh, entry);
    }
    if (entry.viewFlag === viewProjection.updateFlag && entry.worldFlag === world.updateFlag && entry.poseId === poseId) return entry;
    if (deformed && entry.poseId !== poseId) entry.positions = mesh.getPositionData(true, true) ?? entry.positions;
    const { positions, screen } = entry;
    const m = world.multiplyToRef(viewProjection, this.matrix).m;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let v = 0; v < positions.length; v += 3) {
      const x = positions[v];
      const y = positions[v + 1];
      const z = positions[v + 2];
      const w = x * m[3] + y * m[7] + z * m[11] + m[15];
      if (!(w > 1e-6)) {
        screen[v + 2] = 0;
        continue;
      }
      const inv = 1 / w;
      const sx = ((x * m[0] + y * m[4] + z * m[8] + m[12]) * inv * 0.5 + 0.5) * this.view.width;
      const sy = (0.5 - (x * m[1] + y * m[5] + z * m[9] + m[13]) * inv * 0.5) * this.view.height;
      screen[v] = sx;
      screen[v + 1] = sy;
      screen[v + 2] = inv;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    Object.assign(entry, { viewFlag: viewProjection.updateFlag, worldFlag: world.updateFlag, poseId, minX, minY, maxX, maxY, grid: null });
    return entry;
  }

  boxMayContain(mesh: Mesh, viewProjection: Matrix, x: number, y: number) {
    if (mesh.skeleton || mesh.morphTargetManager) return true;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const point = this.corner;
    for (const corner of mesh.getBoundingInfo().boundingBox.vectorsWorld) {
      const m = viewProjection.m;
      if (!(corner.x * m[3] + corner.y * m[7] + corner.z * m[11] + m[15] > 1e-6)) return true;
      Vector3.TransformCoordinatesToRef(corner, viewProjection, point);
      const sx = (point.x * 0.5 + 0.5) * this.view.width;
      const sy = (0.5 - point.y * 0.5) * this.view.height;
      minX = Math.min(minX, sx);
      maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy);
      maxY = Math.max(maxY, sy);
    }
    return x >= minX && x <= maxX && y >= minY && y <= maxY;
  }

  private triangleSubs(mesh: Mesh, triangleCount: number): Int32Array {
    const cached = this.subs.get(mesh);
    if (cached?.length === triangleCount) return cached;
    const subs = new Int32Array(triangleCount).fill(-1);
    originalSubMeshes(mesh).forEach((sub, s) => {
      const end = Math.min(triangleCount, Math.floor((sub.indexStart + sub.indexCount) / 3));
      for (let t = Math.floor(sub.indexStart / 3); t < end; t++) subs[t] = s;
    });
    this.subs.set(mesh, subs);
    return subs;
  }

  private gridOf(projection: PickProjection, indices: IndicesArray): PickGrid | null {
    if (projection.grid) return projection.grid;
    const { screen, minX, minY, maxX, maxY } = projection;
    const triangleCount = Math.floor(indices.length / 3);
    if (triangleCount === 0 || !(maxX >= minX && maxY >= minY)) return null;
    const side = Math.max(1, Math.min(GRID_MAX_SIDE, Math.ceil(Math.sqrt(triangleCount / GRID_TRIS_PER_CELL))));
    const cellW = Math.max((maxX - minX) / side, 1e-3);
    const cellH = Math.max((maxY - minY) / side, 1e-3);
    const cellX = (v: number) => Math.min(side - 1, Math.max(0, Math.floor((v - minX) / cellW)));
    const cellY = (v: number) => Math.min(side - 1, Math.max(0, Math.floor((v - minY) / cellH)));
    const ranges = new Int32Array(triangleCount * 4);
    const start = new Uint32Array(side * side + 1);
    for (let t = 0; t < triangleCount; t++) {
      const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
      if (!(screen[a + 2] > 0 && screen[b + 2] > 0 && screen[c + 2] > 0)) {
        ranges[t * 4] = -1;
        continue;
      }
      const x0 = cellX(Math.min(screen[a], screen[b], screen[c]));
      const x1 = cellX(Math.max(screen[a], screen[b], screen[c]));
      const y0 = cellY(Math.min(screen[a + 1], screen[b + 1], screen[c + 1]));
      const y1 = cellY(Math.max(screen[a + 1], screen[b + 1], screen[c + 1]));
      ranges[t * 4] = x0;
      ranges[t * 4 + 1] = x1;
      ranges[t * 4 + 2] = y0;
      ranges[t * 4 + 3] = y1;
      for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) start[cy * side + cx + 1]++;
    }
    for (let i = 1; i < start.length; i++) start[i] += start[i - 1];
    const fill = start.slice(0, side * side);
    const tris = new Uint32Array(start[side * side]);
    for (let t = 0; t < triangleCount; t++) {
      const x0 = ranges[t * 4];
      if (x0 < 0) continue;
      const x1 = ranges[t * 4 + 1], y0 = ranges[t * 4 + 2], y1 = ranges[t * 4 + 3];
      for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) tris[fill[cy * side + cx]++] = t;
    }
    projection.grid = { side, cellW, cellH, start, tris };
    return projection.grid;
  }

  hitsAt(mesh: Mesh, projection: PickProjection, indices: IndicesArray, x: number, y: number): Map<number, number> {
    const result = new Map<number, number>();
    const grid = this.gridOf(projection, indices);
    if (!grid) return result;
    const cx = Math.floor((x - projection.minX) / grid.cellW);
    const cy = Math.floor((y - projection.minY) / grid.cellH);
    if (cx < 0 || cy < 0 || cx >= grid.side || cy >= grid.side) return result;
    const cell = cy * grid.side + cx;
    const subs = this.triangleSubs(mesh, Math.floor(indices.length / 3));
    const { screen } = projection;
    for (let k = grid.start[cell]; k < grid.start[cell + 1]; k++) {
      const t = grid.tris[k];
      const s = subs[t];
      if (s < 0) continue;
      const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
      const weights = barycentric(x, y, screen[a], screen[a + 1], screen[b], screen[b + 1], screen[c], screen[c + 1]);
      if (!weights) continue;
      const depth = 1 / (weights[0] * screen[a + 2] + weights[1] * screen[b + 2] + weights[2] * screen[c + 2]);
      const best = result.get(s);
      if (best === undefined || depth < best) result.set(s, depth);
    }
    return result;
  }

  clear() {
    this.cache.clear();
    this.subs.clear();
  }
}
