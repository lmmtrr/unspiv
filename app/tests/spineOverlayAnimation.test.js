import { describe, expect, test } from 'bun:test';
import { isOverlayAnimation } from '../src/lib/extensions/spine/SpineCommon.js';

const bones = (...indices) => indices.map(boneIndex => ({ boneIndex }));
const attachments = (slotIndex, ...attachmentNames) => ({ slotIndex, attachmentNames });
const base = { duration: 2, timelines: bones(0, 1, 2, 3) };
const pose = (...timelines) => ({ duration: 0, timelines });
const slots = [{ attachmentName: 'a' }, { attachmentName: 'b' }, { attachmentName: null }];

function isOverlay(animation, others = [base], loop = others[0]) {
  return isOverlayAnimation(animation, loop, { animations: [animation, ...others], slots });
}

describe('isOverlayAnimation', () => {
  test('zero-length animation that only toggles slots is an overlay', () => {
    expect(isOverlay(pose(attachments(0, null)))).toBe(true);
  });
  test('zero-length animation that moves a few bones is still an overlay', () => {
    expect(isOverlay(pose(attachments(0, null), ...bones(1, 8, 9)))).toBe(true);
  });
  test('zero-length animation that replaces the base pose plays on its own', () => {
    expect(isOverlay(pose(...bones(0, 1, 2)))).toBe(false);
  });
  test('base animation without bones always takes overlays', () => {
    expect(isOverlay(pose(...bones(0)), [{ duration: 1, timelines: [] }])).toBe(true);
  });
  test('animation with a length or without a base is not an overlay', () => {
    expect(isOverlay({ duration: 1.5, timelines: [] })).toBe(false);
    expect(isOverlay(pose(), [])).toBe(false);
  });
  test('zero-length animation with a slot every other animation hides plays on its own', () => {
    const loop = { duration: 2, timelines: [...bones(0, 1), attachments(0, null)] };
    const variant = pose(attachments(0, null), attachments(1, null));
    expect(isOverlay(pose(attachments(1, null)), [loop, variant])).toBe(false);
  });
  test('slot hidden by only some of the other animations keeps the overlay', () => {
    const loop = { duration: 2, timelines: [...bones(0, 1), attachments(0, null)] };
    expect(isOverlay(pose(attachments(1, null)), [loop, pose(attachments(1, 'b'))])).toBe(true);
  });
  test('slots that blink or start out empty do not make an animation exclusive', () => {
    const loop = { duration: 2, timelines: [...bones(0, 1), attachments(0, null, 'a'), attachments(2, null)] };
    expect(isOverlay(pose(attachments(1, null)), [loop])).toBe(true);
  });
});
