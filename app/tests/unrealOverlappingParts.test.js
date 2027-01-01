import { expect, test } from 'bun:test';
import { overlappingParts } from '../src/lib/extensions/model3d/uv/engines/unreal/loader.ts';

const placement = { host: 'Game/torso', bone: 'head', translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const part = (id, over = {}) => ({
  id,
  path: `Game/${id}`,
  isStatic: false,
  placement,
  materials: [{ material: 'skin' }, { material: 'eye' }],
  positions: new Float32Array([0, 0, 0, 1, 2, 1]),
  ...over,
});

test('only the first of the parts that coincide is shown', () => {
  const second = part('b', { materials: [{ material: 'eye' }, { material: 'skin' }], positions: new Float32Array([0, 0, 0, 1, 2.001, 1]) });
  expect([...overlappingParts([part('a'), second])]).toEqual(['b']);
});

test('parts that differ in bone, material, size or attachment stay', () => {
  const others = [
    part('bone', { placement: { ...placement, bone: 'hand' } }),
    part('material', { materials: [{ material: 'cloth' }], positions: new Float32Array([0, 0, 0, 1, 2, 1, 1, 1, 1]) }),
    part('size', { positions: new Float32Array([0, 0, 0, 1, 3, 1]) }),
    part('loose', { placement: null }),
    part('loose2', { placement: null }),
    part('static', { isStatic: true }),
  ];
  expect(overlappingParts([part('a'), ...others]).size).toBe(0);
});

test('of two equal shapes the one named after its host is shown', () => {
  const named = part('body_dark_face', { placement: { ...placement, host: 'Game/body_dark' }, materials: [{ material: 'dark' }] });
  const plain = part('body_face', { placement: { ...placement, host: 'Game/body_dark' } });
  expect([...overlappingParts([plain, named])]).toEqual(['body_face']);
  expect([...overlappingParts([named, plain])]).toEqual(['body_face']);
});
