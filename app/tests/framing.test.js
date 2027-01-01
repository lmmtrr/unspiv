import { expect, test } from 'bun:test';
import { frameOf } from '../src/lib/extensions/model3d/uv/framing.ts';

const box = (x, y, z, size = 1) => ({ min: [x, y, z], max: [x + size, y + size, z + size] });

test('a part parked far away does not widen the view', () => {
  expect(frameOf([box(0, 0, 0), box(0, 1, 0), box(0, 1000, 0, 0.1), box(1, 0, 0)])).toEqual({ min: [0, 0, 0], max: [2, 2, 1] });
});

test('parts of a wide model all stay in view', () => {
  expect(frameOf([box(0, 0, 0), box(4, 0, 0), box(9, 0, 0)])).toEqual({ min: [0, 0, 0], max: [10, 1, 1] });
  expect(frameOf([box(0, 0, 0), box(1000, 0, 0)])).toEqual({ min: [0, 0, 0], max: [1001, 1, 1] });
});

test('no parts and flat points are handled', () => {
  expect(frameOf([])).toBeNull();
  expect(frameOf([box(0, 0, 0, 0), box(5, 0, 0, 0)])).toEqual({ min: [0, 0, 0], max: [5, 0, 0] });
});
