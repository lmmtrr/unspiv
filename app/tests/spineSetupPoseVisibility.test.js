import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { getInitiallyHiddenSlots, getTargetProperty, hideInitiallyHiddenSlots, setToSetupPose } from '../src/lib/extensions/spine/SpineCommon.js';

const versions = ['3.6', '3.7', '3.8', '4.0', '4.1', '4.2', '4.3'];

function loadSpine(version) {
  const code = readFileSync(new URL(`../static/lib/spine-webgl-${version}.js`, import.meta.url), 'utf8');
  const spine = new Function(`${code}\n;return spine;`)();
  return spine.core ? Object.assign({}, spine.core, spine) : spine;
}

describe.each(versions)('getInitiallyHiddenSlots %s', (version) => {
  const spine = loadSpine(version);
  const colorKey = version.startsWith('3') ? 'color' : 'rgba';
  const key = (time, alpha) => ({ time, color: `ffffff${alpha}` });
  const animation = (slots) => ({
    slots: Object.fromEntries(Object.entries(slots).map(([name, keys]) => [name, { [colorKey]: keys }])),
  });
  const read = (animations) => new spine.SkeletonJson({}).readSkeletonData({
    skeleton: { spine: `${version}.0` },
    bones: [{ name: 'root' }],
    slots: [{ name: 'a', bone: 'root' }, { name: 'b', bone: 'root' }, { name: 'c', bone: 'root', color: 'ffffff00' }],
    animations,
  });
  const blink = animation({ a: [key(0, 'ff'), key(1, '00')], b: [key(0, '00'), key(0.5, 'ff'), key(1, '00')], c: [key(0, '00'), key(1, 'ff')] });

  test('finds slots the animation hides at both its first and last frame', () => {
    expect(getInitiallyHiddenSlots(spine, read({ blink }))).toEqual([1]);
  });
  test('keeps slots that any animation starts with visible', () => {
    const other = animation({ a: [key(0, 'ff'), key(1, 'ff')] });
    expect(getInitiallyHiddenSlots(spine, read({ blink, other }))).toEqual([]);
  });
  test('keeps slots that fade in and stay visible', () => {
    const fadeIn = animation({ a: [key(0, '00'), key(1, 'ff')], b: [key(0, '00'), key(1, 'ff')] });
    expect(getInitiallyHiddenSlots(spine, read({ fadeIn }))).toEqual([]);
    expect(getInitiallyHiddenSlots(spine, read({ blink, fadeIn }))).toEqual([]);
  });
  test('ignores keys after the first frame', () => {
    const late = animation({ b: [key(0.5, '00'), key(1, '00')] });
    expect(getInitiallyHiddenSlots(spine, read({ late }))).toEqual([]);
  });
  test('ignores zero-length animations', () => {
    const pose = animation({ a: [key(0, '00')] });
    expect(getInitiallyHiddenSlots(spine, read({ pose }))).toEqual([]);
    expect(getInitiallyHiddenSlots(spine, read({ blink, pose }))).toEqual([1]);
  });
  test('hides the slots until the setup pose is restored', () => {
    const skeleton = new spine.Skeleton(read({ blink }));
    const alphas = () => skeleton.slots.map(slot => getTargetProperty(slot, 'color').a);
    setToSetupPose(skeleton);
    hideInitiallyHiddenSlots(spine, skeleton);
    expect(alphas()).toEqual([1, 0, 0]);
    setToSetupPose(skeleton);
    expect(alphas()).toEqual([1, 1, 0]);
  });
});
