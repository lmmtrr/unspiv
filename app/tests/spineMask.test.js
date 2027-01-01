import { describe, expect, test } from 'bun:test';
import { MASK_MODE_DESIGN, MASK_MODE_OFF, MASK_MODE_PAGE, chooseMaskMode, hasTranslucentAlpha } from '../src/lib/extensions/spine/SpineMask.js';

function pixels(alphas) {
  const data = new Uint8ClampedArray(alphas.length * 4);
  alphas.forEach((a, i) => {
    data[i * 4] = 200;
    data[i * 4 + 3] = a;
  });
  return data;
}

describe('hasTranslucentAlpha', () => {
  test('block-compression noise just below 255 counts as opaque', () => {
    expect(hasTranslucentAlpha(pixels([255, 254, 254, 255]), 2, 2)).toBe(false);
  });
  test('real transparency is detected', () => {
    expect(hasTranslucentAlpha(pixels([255, 254, 0, 255]), 2, 2)).toBe(true);
    expect(hasTranslucentAlpha(pixels([255, 128, 255, 255]), 2, 2)).toBe(true);
  });
  test('only sampled pixels are checked', () => {
    expect(hasTranslucentAlpha(pixels([255, 0, 0, 0]), 2, 2, 2)).toBe(false);
  });
});

describe('chooseMaskMode', () => {
  const square = { width: 2048, height: 2048 };
  test('a page-named mask stays a page mask when the design rect has the same aspect', () => {
    expect(chooseMaskMode(square, square, { width: 6002, height: 6017 }, true)).toBe(MASK_MODE_PAGE);
    expect(chooseMaskMode(square, { width: 2048, height: 2048 }, { width: 6000, height: 6000 }, true)).toBe(MASK_MODE_PAGE);
  });
  test('an unnamed square mask with a square design rect is still a design mask', () => {
    expect(chooseMaskMode(square, { width: 256, height: 256 }, { width: 6000, height: 6000 })).toBe(MASK_MODE_DESIGN);
  });
  test('exact sizes win and mismatches are ignored', () => {
    expect(chooseMaskMode(square, { width: 2048, height: 1024 }, square)).toBe(MASK_MODE_DESIGN);
    expect(chooseMaskMode({ width: 300, height: 100 }, { width: 2048, height: 1024 }, square, true)).toBe(MASK_MODE_OFF);
  });
});
