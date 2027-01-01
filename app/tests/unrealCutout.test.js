import { expect, test } from 'bun:test';
import { bakeCutout, pickCutoutTexture } from '../src/lib/extensions/model3d/uv/engines/unreal/materials.ts';

const base = { width: 1, height: 1, pixels: new Uint8Array([1, 2, 3, 255]) };
const mask = { width: 2, height: 1, pixels: new Uint8Array([0, 9, 9, 255, 240, 9, 9, 255]) };

test('only masked materials take their cutout from a mask texture', () => {
  const textures = [{ name: 'Base_Textures', texture: 'a' }, { name: 'Mask_Texture_2', texture: 'b' }, { name: 'Mask_Texture', texture: 'c' }];
  expect(pickCutoutTexture(/** @type {any} */ ({ blend_mode: 'BLEND_Masked', textures }))).toBe('c');
  expect(pickCutoutTexture(/** @type {any} */ ({ blend_mode: 'BLEND_Masked', textures: textures.slice(0, 2) }))).toBe(null);
  expect(pickCutoutTexture(/** @type {any} */ ({ blend_mode: null, textures }))).toBe(null);
});

test('the red channel becomes alpha at the larger size', () => {
  expect(bakeCutout(base, mask)).toEqual({ width: 2, height: 1, pixels: new Uint8Array([1, 2, 3, 0, 1, 2, 3, 240]) });
});

test('a uniform mask is not a cutout', () => {
  expect(bakeCutout(base, { width: 1, height: 1, pixels: new Uint8Array([255, 0, 0, 255]) })).toBeNull();
  expect(bakeCutout(base, { width: 1, height: 1, pixels: new Uint8Array([0, 0, 0, 255]) })).toBeNull();
});

test('a mostly gray mask holds something other than a cutout', () => {
  expect(bakeCutout(base, { width: 2, height: 1, pixels: new Uint8Array([90, 0, 0, 255, 200, 0, 0, 255]) })).toBeNull();
});
