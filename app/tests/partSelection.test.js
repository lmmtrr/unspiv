import { expect, test } from 'bun:test';
import { triangleRuns } from '../src/lib/extensions/model3d/partSelection.ts';

test('triangles are stored as runs', () => {
  expect(triangleRuns(2, [0, 1, 2, 5, 7, 8])).toEqual([[2, 0, 3], [2, 5, 1], [2, 7, 2]]);
  expect(triangleRuns(0, [])).toEqual([]);
});
