import { FromHalfFloat } from '@babylonjs/core/Misc/textureTools';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';

const NORMAL_OFFSET = 12;
const FULL_VERTEX_STRIDE = 40;

interface VertexSource {
  path: string;
  stride: number;
  offset: number;
  half: boolean;
}

export interface ModPart {
  name: string;
  vertices: VertexSource;
  uvs: VertexSource | null;
  indices: string;
  index_size: number;
  first: number;
  count: number | null;
  base: number;
  texture: string | null;
}

function readFloats(data: ArrayBuffer, { stride, half }: VertexSource, offset: number, size: number, used: number[]): Float32Array {
  const view = new DataView(data);
  const out = new Float32Array(used.length * size);
  const bytes = half ? 2 : 4;
  used.forEach((vertex, i) => {
    const at = vertex * stride + offset;
    if (at + size * bytes > data.byteLength) return;
    for (let k = 0; k < size; k++) out[i * size + k] = half ? FromHalfFloat(view.getUint16(at + k * bytes, true)) : view.getFloat32(at + k * bytes, true);
  });
  return out;
}

export function modVertexData(part: ModPart, buffers: Map<string, ArrayBuffer>): VertexData | null {
  const vertices = buffers.get(part.vertices.path)!;
  const indexData = buffers.get(part.indices)!;
  const total = Math.floor(vertices.byteLength / part.vertices.stride);
  const indexView = new DataView(indexData);
  const available = Math.floor(indexData.byteLength / part.index_size) - part.first;
  const count = Math.min(part.count ?? available, available);
  const used: number[] = [];
  const remap = new Map<number, number>();
  const indices: number[] = [];
  const vertexAt = (i: number) => {
    const at = (part.first + i) * part.index_size;
    return part.base + (part.index_size === 2 ? indexView.getUint16(at, true) : indexView.getUint32(at, true));
  };
  for (let i = 0; i + 2 < count; i += 3) {
    const triangle = [vertexAt(i), vertexAt(i + 2), vertexAt(i + 1)];
    if (triangle.some((vertex) => vertex < 0 || vertex >= total)) continue;
    for (const vertex of triangle) {
      let index = remap.get(vertex);
      if (index === undefined) {
        index = used.length;
        remap.set(vertex, index);
        used.push(vertex);
      }
      indices.push(index);
    }
  }
  if (indices.length === 0) return null;
  const data = new VertexData();
  data.positions = readFloats(vertices, part.vertices, part.vertices.offset, 3, used);
  data.indices = new Uint32Array(indices);
  if (part.vertices.stride === FULL_VERTEX_STRIDE) {
    data.normals = readFloats(vertices, part.vertices, NORMAL_OFFSET, 3, used);
  } else {
    const normals: number[] = [];
    VertexData.ComputeNormals(data.positions, data.indices, normals);
    data.normals = normals;
  }
  if (part.uvs) {
    const uvs = readFloats(buffers.get(part.uvs.path)!, part.uvs, part.uvs.offset, 2, used);
    for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];
    data.uvs = uvs;
  }
  return data;
}

export function modPartNames(parts: ModPart[]): string[] {
  const totals = new Map<string, number>();
  for (const { name } of parts) totals.set(name, (totals.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return parts.map(({ name }) => {
    if (totals.get(name) === 1) return name;
    const index = (seen.get(name) ?? 0) + 1;
    seen.set(name, index);
    return `${name} ${index}`;
  });
}
