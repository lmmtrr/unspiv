import { expect, test } from 'bun:test';
import { audioChunks } from '../src/lib/extensions/export/exportAudio.js';

test('sound is split into planar chunks without losing the end', () => {
  const left = Float32Array.from({ length: 10 }, (_, i) => i);
  const right = left.map((v) => -v);
  const chunks = [...audioChunks([left, right], 4)];
  expect(chunks.map((c) => c.start)).toEqual([0, 4, 8]);
  expect([...chunks[1].data]).toEqual([4, 5, 6, 7, -4, -5, -6, -7]);
  expect([...chunks[2].data]).toEqual([8, 9, -8, -9]);
});
