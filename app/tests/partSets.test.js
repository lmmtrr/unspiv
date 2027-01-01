import { expect, test } from 'bun:test';
import { hiddenDefaultParts } from '../src/lib/extensions/model3d/uv/part_sets.ts';

const chosen = (shown, hidden) => {
  const parts = [...shown.map((name) => ({ name, isShown: true })), ...hidden.map((name) => ({ name, isShown: false }))];
  return hiddenDefaultParts(parts).map((i) => parts[i].name);
};

test('the first of the numbered sets is shown when all of them are hidden', () => {
  const hidden = ['x_S2_top_lod0', 'x_S2_leg1_lod0', 'x_S1_top_lod0', 'x_S1_leg1_lod0', 'x_S1_leg2_lod0', 'x_S10_top_lod0'];
  expect(chosen(['x_body_lod0'], hidden)).toEqual(['x_S1_top_lod0', 'x_S1_leg1_lod0', 'x_S1_leg2_lod0']);
});

test('parts with an ending that no shown part has stay hidden', () => {
  const hidden = ['x_S1_leg_lod0', 'x_S1_leg_lod0_Room', 'x_S1_leg_lod0_Field', 'x_S2_leg_lod0', 'x_S2_leg_lod0_Room'];
  expect(chosen(['x_body_lod0', 'x_shoe_lod0_Field'], hidden)).toEqual(['x_S1_leg_lod0', 'x_S1_leg_lod0_Field']);
});

test('nothing is chosen without a complete family of hidden sets', () => {
  expect(chosen(['x_body_lod0', 'x_S2_top_lod0'], ['x_S1_top_lod0', 'x_S3_top_lod0'])).toEqual([]);
  expect(chosen(['x_body_lod0'], ['x_S1_top_lod0'])).toEqual([]);
  expect(chosen(['x_body_lod0'], ['x_S1_top_lod0', 'x_S2_leg_lod0'])).toEqual([]);
  expect(chosen(['x_body_lod0'], ['drop_01_lod0', 'drop_02_lod0'])).toEqual([]);
  expect(chosen(['x_body_far'], ['x_top_lod0_far', 'x_top_lod1_far'])).toEqual([]);
  expect(chosen([], ['x_S1_top_lod0', 'x_S2_top_lod0'])).toEqual([]);
});
