import { expect, test } from 'bun:test';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import { modPartNames, modVertexData } from '../src/lib/extensions/model3d/modGeometry.ts';

const vertex = (x, y) => [x, y, 0, 0, 0, 1, 1, 0, 0, 1];
const rows = [vertex(9, 9), vertex(0, 0), vertex(1, 0), vertex(0, 1), vertex(8, 8)];
const buffers = new Map([
  ['pos', new Float32Array(rows.flat()).buffer],
  ['uv', new Float32Array(rows.flatMap((_, i) => [7, i / 8, 0.25])).buffer],
  ['ib', new Uint16Array([0, 0, 0, 0, 1, 2, 0, 1, 90]).buffer],
]);
const part = { name: 'a', vertices: { path: 'pos', stride: 40, offset: 0, half: false }, uvs: { path: 'uv', stride: 12, offset: 4, half: false }, indices: 'ib', index_size: 2, first: 3, count: 6, base: 1, texture: null };

test('reads the drawn range, drops broken triangles and unused vertices', () => {
  const data = modVertexData(part, buffers);
  expect([...data.positions]).toEqual([0, 0, 0, 0, 1, 0, 1, 0, 0]);
  expect([...data.indices]).toEqual([0, 1, 2]);
  expect([...data.uvs]).toEqual([0.125, 0.75, 0.375, 0.75, 0.25, 0.75]);
  const normals = [];
  VertexData.ComputeNormals(data.positions, data.indices, normals);
  expect([...data.normals].map(Math.round)).toEqual(normals.map(Math.round));
});

test('a range outside the index buffer gives no mesh', () => {
  expect(modVertexData({ ...part, first: 50 }, buffers)).toBeNull();
});

test('only repeated names are numbered', () => {
  expect(modPartNames([{ name: 'a' }, { name: 'b' }, { name: 'a' }])).toEqual(['a 1', 'b', 'a 2']);
});

test('reads half float uvs', () => {
  const half = new Map([...buffers, ['uv', new Uint16Array([0, 0, 0x3800, 0x3400, 0x3c00, 0, 0x3400, 0x3800, 0, 0]).buffer]]);
  const data = modVertexData({ ...part, uvs: { path: 'uv', stride: 4, offset: 0, half: true } }, half);
  expect([...data.uvs]).toEqual([0.5, 0.75, 0.25, 0.5, 1, 1]);
});
