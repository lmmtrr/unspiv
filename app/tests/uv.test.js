import { expect, test } from 'bun:test';
import { computeCRC32, computeJoinedCRC32, errorMessage, normalizeHash, readMaterialFloats, readMaterialKeywords, readPairs, utf8Bytes } from '../src/lib/extensions/model3d/uv/utils.ts';
import { interpolate } from '../src/lib/extensions/model3d/uv/animation_interpolator.ts';

test('crc32 hashes utf-8 bytes', () => {
  expect(computeCRC32('123456789')).toBe(0xCBF43926);
  expect(computeCRC32('Hips/頭')).toBe(1814474530);
  expect(computeJoinedCRC32([utf8Bytes('x'), utf8Bytes('a'), utf8Bytes('b')], 1)).toBe(133447708);
  expect(normalizeHash(-1)).toBe('4294967295');
  expect(normalizeHash('abc')).toBe('abc');
});

test('error messages', () => {
  expect(errorMessage('x')).toBe('x');
  expect(errorMessage(new Error('boom'))).toBe('boom');
  expect(errorMessage({ code: 'a' })).toBe('[object Object]');
});

test('material properties across versions', () => {
  expect(readPairs([{ first: { name: '_A' }, second: 1 }, { first: '_B', second: 2 }])).toEqual({ _A: 1, _B: 2 });
  const material = { m_SavedProperties: { m_Ints: [{ first: '_X', second: 1 }, { first: '_Y', second: 3 }], m_Floats: [{ first: '_X', second: 2 }] }, m_ValidKeywords: ['K1'], m_ShaderKeywords: 'K2  K3' };
  expect(readMaterialFloats(material)).toEqual({ _X: 2, _Y: 3 });
  expect(readMaterialKeywords(material)).toEqual(['K1', 'K2', 'K3']);
});

test('interpolates linear, cubic and bezier keys', () => {
  const linear = [{ frame: 0, value: 0 }, { frame: 10, value: 10 }, { frame: 20, value: 0 }];
  expect(interpolate(linear, -1)).toBe(0);
  expect(interpolate(linear, 5)).toBe(5);
  expect(interpolate(linear, 15)).toBe(5);
  expect(interpolate(linear, 25)).toBe(0);
  expect(interpolate([{ frame: 0, value: 1, cubic: [0, 0, 2] }, { frame: 1, value: 3 }], 0.5)).toBe(2);
  const bezier = [{ frame: 0, value: 0, bezier: [1 / 3, 1 / 3, 2 / 3, 2 / 3] }, { frame: 1, value: 1 }];
  expect(interpolate(bezier, 0.25)).toBeCloseTo(0.25, 5);
  expect(interpolate([], 0)).toBeNull();
});
