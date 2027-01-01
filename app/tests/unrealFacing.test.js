import { describe, expect, test } from 'bun:test';
import { facingYaw, lateralPairs, sceneFacingYaw } from '../src/lib/extensions/model3d/uv/engines/unreal/facing.ts';

const I = [0, 0, 0, 1];

function rig(left, right, names = ['Bip001-L-Hand', 'Bip001-R-Hand']) {
  return [
    { name: 'Root', rotation: I, translation: [0, 0, 0] },
    { name: 'Spine', parent: 0, rotation: [0, -Math.SQRT1_2, 0, Math.SQRT1_2], translation: [0, 1, 0] },
    { name: names[0], parent: 0, rotation: I, translation: left },
    { name: names[1], parent: 0, rotation: I, translation: right },
  ];
}

describe('facingYaw', () => {
  test('left on -X faces +Z: no rotation', () => {
    expect(facingYaw(lateralPairs(rig([-0.4, 1, 0], [0.4, 1, 0])))).toBe(0);
  });
  test('left on +Z faces +X: quarter turn', () => {
    expect(facingYaw(lateralPairs(rig([0, 1, 0.4], [0, 1, -0.4])))).toBeCloseTo(Math.PI / 2);
  });
  test('left on +X faces -Z: half turn', () => {
    expect(facingYaw(lateralPairs(rig([0.4, 1, 0], [-0.4, 1, 0])))).toBeCloseTo(Math.PI);
  });
  test('suffix and word naming are paired', () => {
    expect(facingYaw(lateralPairs(rig([0, 1, -0.4], [0, 1, 0.4], ['hand_l', 'hand_r'])))).toBeCloseTo((3 * Math.PI) / 2);
    expect(lateralPairs(rig([0, 1, 0.4], [0, 1, -0.4], ['LeftHand', 'RightHand'])).count).toBe(1);
  });
  test('parent rotation is applied', () => {
    const bones = rig([-0.4, 1, 0], [0.4, 1, 0]);
    bones[2].parent = 1;
    bones[3].parent = 1;
    bones[2].translation = [0, 0, 0.4];
    bones[3].translation = [0, 0, -0.4];
    expect(facingYaw(lateralPairs(bones))).toBe(0);
  });
  test('no side bones: no rotation', () => {
    expect(facingYaw(lateralPairs(rig([0, 1, 0.4], [0, 1, -0.4], ['HairA', 'HairB'])))).toBe(0);
  });
  test('scene vote weighs meshes and keeps no rotation on ties', () => {
    const body = rig([-0.4, 1, 0], [0.4, 1, 0]);
    const part = rig([0, 1, 0.4], [0, 1, -0.4]);
    expect(sceneFacingYaw([part, body])).toBe(0);
    expect(sceneFacingYaw([part, part, body])).toBeCloseTo(Math.PI / 2);
    expect(sceneFacingYaw([part])).toBeCloseTo(Math.PI / 2);
    expect(sceneFacingYaw([])).toBe(0);
  });
});
