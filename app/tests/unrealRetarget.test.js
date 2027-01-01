import { expect, test } from 'bun:test';
import { retargetTrack } from '../src/lib/extensions/model3d/uv/engines/unreal/retarget.ts';

const half = Math.SQRT1_2;
const key = (x, y, z, rotation = [0, 0, 0, 1], scale = [1, 1, 1]) => [x, y, z, ...rotation, ...scale];
const rest = { position: { x: 0, y: 4, z: 0 }, rotation: { x: 0, y: 0, z: half, w: half }, scaling: { x: 2, y: 2, z: 2 } };
const source = key(2, 0, 0);
const all = [true, true, true];

function retarget(mode, frames, { additive = false, from = source, base = 0 } = {}) {
  const out = retargetTrack(new Float32Array(frames.flat()), base, frames.length - base / 10, all, { mode, source: from }, rest, additive);
  return Array.from(out, (v) => Math.round(v * 1000) / 1000 + 0);
}

test('the position comes from the model', () => {
  expect(retarget(1, [key(9, 9, 9), key(1, 2, 3)], { base: 10 })).toEqual(key(0, 4, 0));
  expect(retarget(1, [key(1, 2, 3)], { additive: true })).toEqual(key(0, 0, 0));
});

test('the position is scaled to the bone of the model', () => {
  expect(retarget(2, [key(3, 1, 0)])).toEqual(key(6, 2, 0));
  expect(retarget(4, [key(3, 1, 0)])).toEqual(key(-2, 6, 0));
  expect(retarget(4, [key(2, 0, 0)], { from: key(0, -1, 0) })[0]).toBe(-8);
});

test('the change from the skeleton is applied to the model', () => {
  expect(retarget(3, [key(2, 1, 0)])).toEqual(key(0, 5, 0, [0, 0, 0.707, 0.707], [2, 2, 2]));
  expect(retarget(3, [key(2, 1, 0)], { additive: true })).toEqual(key(2, 1, 0));
});

test('a skeleton bone without length keeps the clip', () => {
  for (const mode of [2, 4]) expect(retarget(mode, [key(3, 1, 0)], { from: key(0, 0, 0) })).toEqual(key(3, 1, 0));
});
