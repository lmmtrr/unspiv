import { expect, test } from 'bun:test';
import { bakeMaskedHighlight, readMaskedHighlight, splitHighlightSides } from '../src/lib/extensions/model3d/uv/masked_highlight.ts';

const plain = { base: /** @type {[number, number, number]} */ ([1, 1, 1]), tint: /** @type {[number, number, number]} */ ([1, 0, 0]), shift: /** @type {[number, number]} */ ([0, 0]), center: /** @type {[number, number]} */ ([0.5, 0.5]), turn: 0, flip: null };

const bake = (highlight, alphas) => {
  const rgba = new Uint8Array(alphas.flatMap((a) => [0, 0, 0, a]));
  const out = bakeMaskedHighlight(rgba, 2, 2, { ...plain, ...highlight });
  return [0, 4, 8, 12].map((i) => out[i]);
};

test('a black texture still shines where its alpha marks a highlight', () => {
  expect(bake({}, [255, 0, 0, 0])).toEqual([255, 0, 0, 0]);
});

test('the marked place follows the shift and the turn of the material', () => {
  expect(bake({ shift: [0.5, 0] }, [0, 255, 0, 0])).toEqual([255, 255, 0, 0]);
  expect(bake({ turn: Math.PI / 2 }, [255, 0, 0, 0])).toEqual([0, 255, 0, 0]);
});

test('the painted colour is multiplied by the base colour', () => {
  const rgba = new Uint8Array([255, 255, 255, 0]);
  expect([...bakeMaskedHighlight(rgba, 1, 1, { ...plain, base: [0, 1, 0] })]).toEqual([0, 255, 0, 255]);
});

test('materials without a highlight colour are left alone', () => {
  expect(readMaskedHighlight({ colors: { _BaseColor: { r: 1, g: 1, b: 1 } }, floats: {} })).toBe(null);
  expect(readMaskedHighlight({ colors: { _ActualSpecialHighlightTint: { r: 1, g: 0, b: 0 } }, floats: {} })).toEqual(plain);
});

test('the flip settings choose which eye is turned around', () => {
  const flipOf = (floats) => readMaskedHighlight({ colors: { _ActualSpecialHighlightTint: { r: 1, g: 0, b: 0 } }, floats })?.flip;
  expect(flipOf({ _Flip: 1, _InvertFlip: 1 })).toBe('mirrored');
  expect(flipOf({ _Flip: 1, _InvertFlip: 0 })).toBe('plain');
  expect(flipOf({ _Flip: 0, _InvertFlip: 1 })).toBe(null);
});

test('the second half of the texture holds the mark turned around', () => {
  const out = bakeMaskedHighlight(new Uint8Array([0, 0, 0, 255, 0, 0, 0, 0]), 2, 1, { ...plain, flip: 'mirrored' });
  expect([0, 4, 8, 12].map((i) => out[i])).toEqual([255, 0, 0, 255]);
});

test('the eye with a mirrored map reads the second half', () => {
  const uvs = [0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0.7, 0.7];
  const indices = [0, 1, 2, 3, 4, 5, 6, 6, 6];
  const ranges = [{ indexStart: 0, indexCount: 3 }, { indexStart: 3, indexCount: 3 }];
  const columns = (flip, all = indices) => {
    const split = splitHighlightSides(uvs, all, ranges, flip);
    return split && [0, 2, 4, 6, 8, 10].map((i) => split[i]);
  };
  expect(columns('mirrored')).toEqual([0.5, 1, 0.5, 0, 0, 0.5]);
  expect(columns('plain')).toEqual([0, 0.5, 0, 0.5, 0.5, 1]);
  expect(splitHighlightSides(uvs, indices, ranges, 'plain')?.[12]).toBeCloseTo(0.7);
  expect(columns('plain', [0, 1, 2, 3, 4, 5, 0, 6, 6])).toBe(null);
});
