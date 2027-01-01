import { describe, expect, test } from 'bun:test';
import { detectAtlasAlphaMode, parseAtlasDeclaredPma } from '../src/lib/extensions/spine/SpineCommon.js';

const modernStraight = 'page.png\nsize:256,256\nfilter:Linear,Linear\nbody\nbounds:0,0,10,10\noffsets:0,0,12,12\n';
const modernPma = 'page.png\nsize:256,256\nfilter:Linear,Linear\npma:true\nbody\nbounds:0,0,10,10\n';
const legacy = 'page.png\nsize: 256,256\nformat: RGBA8888\nfilter: Linear,Linear\nrepeat: none\nbody\n  rotate: false\n  xy: 0, 0\n  size: 10, 10\n  orig: 10, 10\n  offset: 0, 0\n  index: -1\n';

function atlasWithProbe(straight) {
  return { pages: [{ texture: { getImage: () => ({ __unspivStraightAlpha: straight }) } }] };
}

describe('parseAtlasDeclaredPma', () => {
  test('modern atlas without pma line is straight', () => {
    expect(parseAtlasDeclaredPma(modernStraight)).toBe(false);
  });
  test('pma:true is premultiplied', () => {
    expect(parseAtlasDeclaredPma(modernPma)).toBe(true);
  });
  test('legacy atlas declares nothing', () => {
    expect(parseAtlasDeclaredPma(legacy)).toBe(null);
    expect(parseAtlasDeclaredPma(null)).toBe(null);
  });
});

describe('detectAtlasAlphaMode', () => {
  test('declared straight wins over a premultiplied-looking probe', () => {
    expect(detectAtlasAlphaMode([atlasWithProbe(false)], [false])).toBe('unpack');
  });
  test('declared pma wins over a straight-looking probe', () => {
    expect(detectAtlasAlphaMode([atlasWithProbe(true)], [true])).toBe('pma');
  });
  test('undeclared atlases fall back to the pixel probe', () => {
    expect(detectAtlasAlphaMode([atlasWithProbe(false)], [null])).toBe('pma');
    expect(detectAtlasAlphaMode([atlasWithProbe(true)])).toBe('unpack');
    expect(detectAtlasAlphaMode([atlasWithProbe(null)], [null])).toBe(null);
  });
});
