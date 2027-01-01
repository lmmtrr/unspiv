import { expect, test } from 'bun:test';
import { pickBaseColorTexture, pickFlatColor } from '../src/lib/extensions/model3d/uv/engines/unreal/materials.ts';

const info = (textures, rest = {}) => ({
  textures: textures.map(([name, texture]) => ({ name, texture: `/Game/T/${texture}` })),
  scalars: [],
  vectors: [],
  blend_mode: 'BLEND_Masked',
  ...rest,
});

test('packed, normal and weather maps are never shown as the color', () => {
  expect(pickBaseColorTexture(info([['MRA', 'T_Coat_MRA'], ['AmbientTex', 'Clouds']]))).toBe('/Game/T/Clouds');
  expect(pickBaseColorTexture(info([['MRA & Thickness', 'T_Glass_MRA'], ['Drips Tex', 'T_Drip_02']]))).toBeNull();
  expect(pickBaseColorTexture(info([['Rain Drop Tex', 'T_Common_DropMC'], ['Tex_Water', 'T_Water_N']]))).toBeNull();
});

test('a texture whose name merely contains such words is still a color', () => {
  expect(pickBaseColorTexture(info([['Tex', 'T_MARS_D']]))).toBe('/Game/T/T_MARS_D');
  expect(pickBaseColorTexture(info([['Curtain', 'T_Curtain']]))).toBe('/Game/T/T_Curtain');
});

test('an untextured material shows its base color, see-through only when translucent', () => {
  const vectors = [{ name: 'Outline Color', value: [0, 0, 1, 1] }, { name: 'BaseMap Color', value: [1, 0.2140411, 0, 1] }];
  const scalars = [{ name: 'Opacity Masked Value', value: 0.35 }];
  const solid = pickFlatColor(info([], { vectors, scalars }));
  expect(solid.color[0]).toBeCloseTo(1);
  expect(solid.color[1]).toBeCloseTo(0.5);
  expect(solid.opacity).toBe(1);
  expect(pickFlatColor(info([], { vectors, scalars, blend_mode: 'BLEND_Translucent' })).opacity).toBe(0.35);
  expect(pickFlatColor(info([]))).toBeNull();
});
