import { expect, test } from 'bun:test';
import { linkPartTextures } from '../src/lib/extensions/model3d/uv/part_textures.ts';

const pointer = (path_id) => ({ path_id, file_id: 0 });

const link = (index, infoList) => {
  const renderer = { path_id: '1' };
  const objects = /** @type {any} */ ([
    { SkinnedMeshRenderer: renderer },
    { PartTexture: { path_id: '2', m_renderer: pointer('1'), m_part: 'Blush', index } },
    { PartTexture: { path_id: '3', baseParts: [pointer('2')], characterExpTexConfig: pointer('4') } },
    { PartTexture: { path_id: '4', infoList } },
  ]);
  const textures = /** @type {any} */ (new Map([['10', { path_id: '10' }], ['11', { path_id: '11' }]]));
  linkPartTextures(objects, { textures });
  return /** @type {any} */ (renderer).partTexture;
};

const infos = [
  { part: 'Mouth', index: 0, tex: pointer('11') },
  { part: 'Blush', index: 0, st: { x: 1, y: 2, z: 3, w: 4 }, tex: pointer('10') },
  { part: 'Blush', index: 1, tex: pointer('11') },
];

test('a face part takes its texture from the list of its face', () => {
  expect(link(1, infos).texture.path_id).toBe('11');
  expect(link(-1, infos)).toEqual({ texture: { path_id: '10' }, scale: { x: 1, y: 2 }, offset: { x: 3, y: 4 } });
});

test('a part missing from the list stays without a texture', () => {
  expect(link(0, infos.slice(0, 1))).toBeUndefined();
});
