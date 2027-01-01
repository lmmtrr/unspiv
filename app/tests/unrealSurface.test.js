import { expect, test } from 'bun:test';
import { pickSurfaceMap, unpackSurfacePixels } from '../src/lib/extensions/model3d/uv/engines/unreal/materials.ts';

const pick = (...textures) => pickSurfaceMap({ textures: textures.map(([name, texture]) => ({ name, texture })) });

test('channel order follows the letters of the packed texture name', () => {
  expect(pick(['MRA Map', '/Game/T_Box_MRA'])).toEqual({ texture: '/Game/T_Box_MRA', channels: [0, 1, 2] });
  expect(pick(['ORM', '/Game/T_Box_ORM'])?.channels).toEqual([2, 1, 0]);
  expect(pick(['OcclusionRoughnessMetallic', '/Game/T_Box_AORM'])?.channels).toEqual([2, 1, 0]);
  expect(pick(['MRA Map', '/Game/T_Box_MRAE'])?.channels).toEqual([0, 1, 2]);
});

test('masks, normals and default textures are not surface maps', () => {
  expect(pick(['Skin Mask', '/Game/T_Skin_MRA'])).toBe(null);
  expect(pick(['NRM', '/Game/T_Box_NRM'])).toBe(null);
  expect(pick(['MRA Map', '/Game/T_White_Linear'])).toBe(null);
});

test('the front side map wins over variants', () => {
  expect(pick(['MRA Map_Backface', '/Game/T_Back_MRA'], ['MRA Map', '/Game/T_Front_MRA'])?.texture).toBe('/Game/T_Front_MRA');
});

test('unpacks to metal, roughness, occlusion and skips maps without metal', () => {
  expect([...unpackSurfacePixels(new Uint8Array([10, 20, 200, 0]), [2, 1, 0])]).toEqual([200, 20, 10, 255]);
  expect(unpackSurfacePixels(new Uint8Array([10, 20, 5, 0]), [2, 1, 0])).toBe(null);
});
