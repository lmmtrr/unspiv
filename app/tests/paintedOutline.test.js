import { expect, test } from 'bun:test';
import { hasUnreadOutline, readUnityOutline } from '../src/lib/extensions/model3d/uv/unity_toon.ts';

const read = (floats, colors = {}) => readUnityOutline(/** @type {any} */ ({ floats: { _TraditionalOutlineEnable: 1, _MinOutlineWidthMulti: 0.5, _OutlineWidth: 48, ...floats }, colors, keywords: [] }));

test('a back face outline painted by vertex colours is millimetres wide, not pixels', () => {
  const fixed = read({ _EnableOutline2: 0, _OutlineDistanceFade: 0.6, _OutlineZOffset: 0.03 });
  expect(fixed?.unit).toBe('painted');
  expect(fixed?.width).toBeCloseTo(0.005);
  expect(fixed?.painted).toEqual({ isProjected: false, floor: 0.5, fade: 0.6, push: 0.03, isTextured: true });
  expect(read({ _EnableOutline2: 1 })?.width).toBeCloseTo(0.002544);
  expect(read({ _TraditionalOutlineEnable: 0 })).toBe(null);
});

test('its colour is the tinted surface unless a colour replaces it', () => {
  const tint = { r: 0.5, g: 1, b: 1, a: 1 };
  const tinted = read({}, { _OutlineTintPreLight: tint });
  expect(tinted?.r).toBeLessThan(tinted?.g ?? 0);
  const replaced = read({}, { _OutlineTintPreLight: tint, _OutlineColorReplace: { r: 1, g: 0, b: 0, a: 1 } });
  expect([replaced?.r, replaced?.g, replaced?.painted?.isTextured]).toEqual([1, 0, false]);
});

test('outline settings of an unknown form ask for a drawn line unless they are switched off', () => {
  const unread = (floats, colors = {}) => hasUnreadOutline(/** @type {any} */ ({ floats, colors }));
  expect(unread({ _Outline: 0, _OutlineScale: 0.05 })).toBe(true);
  expect(unread({ _Outline: 0.003, _OutlineColor: 0.05 })).toBe(true);
  expect(unread({ _OutlineScale: 0.05, _OutlineEnable: 0 })).toBe(false);
  expect(unread({ _OutlineWidth: 0 }, { _OutlineColor: {} })).toBe(false);
  expect(unread({ _Cutoff: 0.5 })).toBe(false);
});
