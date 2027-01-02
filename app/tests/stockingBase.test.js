import { expect, test } from 'bun:test';
import { resolveRendererTextures } from '#lib/extensions/model3d/uv/texture_resolver';

const base = (on, filled) => {
  const env = (id) => ({ m_Texture: { path_id: id }, m_Scale: { x: 1, y: 1 }, m_Offset: { x: 0, y: 0 } });
  const material = {
    path_id: '9',
    m_Name: 'cloth',
    m_SavedProperties: { m_Floats: { _StockingEnable: on }, m_TexEnvs: { _BaseMap: env(filled ? '1' : '0'), _ILMMap: env('2'), _RampMap: env('3'), _StockingMap: env('4') } },
  };
  const renderer = { path_id: '8', m_GameObject: { path_id: '7' }, m_Materials: [{ path_id: '9' }], mesh: { name: 'mesh' } };
  const textures = new Map(['1', '2', '3', '4'].map((id) => [id, { path_id: id, name: `t${id}` }]));
  const lookup = { gameObjects: new Map(), transformsByGo: new Map(), meshes: new Map(), textures, materials: new Map([['9', material]]), renderersByGo: new Map(), filtersByGo: new Map() };
  resolveRendererTextures(/** @type {any} */ ([{ SkinnedMeshRenderer: renderer }]), /** @type {any} */ (lookup));
  return /** @type {any} */ (renderer).textures[0].baseTexture;
};

test('an empty base is drawn with the stocking only when it is on', () => {
  expect(base(1, false)).toBe('_StockingMap');
  expect(base(1, true)).toBe('_BaseMap');
  expect(base(0, false)).toBe('_ILMMap');
});
