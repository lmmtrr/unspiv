import { expect, test } from 'bun:test';
import { combineBounds, evenBounds } from '../src/lib/extensions/export/trimBounds.js';

const a = { x: 0, y: 0, width: 10, height: 10 };
const b = { x: 5, y: 5, width: 10, height: 10 };

test('union and intersection ignore empty frames', () => {
  expect(combineBounds([a, null, b], 'union')).toEqual({ x: 0, y: 0, width: 15, height: 15 });
  expect(combineBounds([a, null, b], 'intersect')).toEqual({ x: 5, y: 5, width: 5, height: 5 });
  expect(combineBounds([a, { x: 20, y: 20, width: 1, height: 1 }], 'intersect')).toBeNull();
  expect(combineBounds([null], 'union')).toBeNull();
});

test('even bounds grow inside the canvas', () => {
  expect(evenBounds({ x: 0, y: 0, width: 3, height: 4 }, 10, 10)).toEqual({ x: 0, y: 0, width: 4, height: 4 });
  expect(evenBounds({ x: 7, y: 0, width: 3, height: 2 }, 10, 10)).toEqual({ x: 6, y: 0, width: 4, height: 2 });
  expect(evenBounds({ x: 0, y: 0, width: 9, height: 9 }, 9, 9)).toEqual({ x: 0, y: 0, width: 9, height: 9 });
});
