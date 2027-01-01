import { expect, test } from 'bun:test';
import { bakeOverlayPixels, isLens, isUntexturedOverlay, overlayBlend } from '../src/lib/extensions/model3d/uv/engines/unreal/materials.ts';

const pixels = new Uint8Array([100, 50, 200, 0, 100, 50, 200, 255, 100, 50, 200, 51]);

test('only additive and modulate materials are overlays', () => {
  expect(overlayBlend({ blend_mode: 'BLEND_Additive' })).toBe('additive');
  expect(overlayBlend({ blend_mode: 'BLEND_Modulate' })).toBe('modulate');
  expect(overlayBlend({ blend_mode: 'BLEND_Translucent' })).toBe(null);
  expect(overlayBlend(null)).toBe(null);
});

test('transparent texels leave the surface below unchanged', () => {
  expect([...bakeOverlayPixels(pixels, 'modulate')]).toEqual([255, 255, 255, 255, 100, 50, 200, 255, 224, 214, 244, 255]);
  expect([...bakeOverlayPixels(pixels, 'additive')]).toEqual([0, 0, 0, 255, 100, 50, 200, 255, 20, 10, 40, 255]);
});

test('only translucent materials with a matcap are lenses', () => {
  const textures = [{ name: 'BaseMap', texture: 'a' }, { name: 'MatcapMap', texture: 'b' }];
  expect(isLens({ blend_mode: 'BLEND_Translucent', textures })).toBe(true);
  expect(isLens({ blend_mode: 'BLEND_Translucent', textures: textures.slice(0, 1) })).toBe(false);
  expect(isLens({ blend_mode: 'BLEND_Masked', textures })).toBe(false);
  expect(isLens(null)).toBe(false);
});

test('a translucent material without textures is not drawn', () => {
  const textures = [{ name: 'BaseColorMap', texture: '/Game/Color' }];
  expect(isUntexturedOverlay({ blend_mode: 'BLEND_Translucent', textures: [] })).toBe(true);
  expect(isUntexturedOverlay({ blend_mode: 'BLEND_Translucent', textures })).toBe(false);
  expect(isUntexturedOverlay({ blend_mode: 'BLEND_Opaque', textures: [] })).toBe(false);
  expect(isUntexturedOverlay(null)).toBe(false);
});
