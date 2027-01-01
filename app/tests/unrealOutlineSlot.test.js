import { expect, test } from 'bun:test';
import { coversSurface } from '../src/lib/extensions/model3d/uv/engines/unreal/outline_slot.ts';

const quad = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const mesh = (line) => ({
  positions: Float32Array.from([...quad, ...line]),
  indices: Uint32Array.from([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]),
  sections: [{ material_index: 0, first_index: 0, index_count: 6 }, { material_index: 1, first_index: 6, index_count: 6 }],
});

test('an outline slot that repeats the surface has to be grown, a modelled one does not', () => {
  expect(coversSurface(mesh(quad), 1)).toBe(true);
  expect(coversSurface(mesh(quad.map((v) => v * 1.02 - 0.01)), 1)).toBe(false);
  expect(coversSurface(mesh(quad), 2)).toBe(false);
});
