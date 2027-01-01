import { expect, test } from 'bun:test';
import { bonesInMeshOrder, linkUnsetMaterials, linkUnsetMeshes } from '../src/lib/extensions/model3d/uv/mesh_links.ts';

const mesh = (path_id, name, bones, vertices = 10) => ({ path_id, name, m_BoneNameHashes: Array.from({ length: bones }, (_, i) => i + 1), m_VertexCount: vertices });

function link(meshes, renderer = {}, holdsBones = undefined) {
  const smr = { m_GameObject: { path_id: '1' }, mesh_path_id: '0', bone_path_ids: ['7', '8'], ...renderer };
  linkUnsetMeshes([{ SkinnedMeshRenderer: smr }], new Map([['1', { name: 'body' }]]), new Map(meshes.map((m) => [m.path_id, [m]])), holdsBones);
  return smr.mesh_path_id;
}

test('an unset mesh is found by its name and bone count', () => {
  expect(link([mesh('20', 'body', 2), mesh('21', 'body', 3), mesh('22', 'hair', 2)])).toBe('20');
  expect(link([mesh('21', 'body', 3), mesh('22', 'hair', 2)])).toBe('0');
});

test('copies are accepted but different meshes with one name are not', () => {
  expect(link([mesh('20', 'body', 2), mesh('21', 'body', 2)])).toBe('20');
  expect(link([mesh('20', 'body', 2), mesh('21', 'body', 2, 11)])).toBe('0');
});

test('renderers that have a mesh or no bones are left alone', () => {
  expect(link([mesh('20', 'body', 2)], { mesh_path_id: '5' })).toBe('5');
  expect(link([mesh('20', 'body', 2)], { bone_path_ids: [] })).toBe('0');
});

test('bones follow the order of the mesh only when they are the same bones', () => {
  const transforms = new Map([[1, 'head'], [2, 'eyeL'], [3, 'eyeR'], [4, 'neck']]);
  const order = (bones, hashes) => bonesInMeshOrder(bones, hashes, (hash) => transforms.get(hash));
  expect(order(['eyeL', 'head', 'eyeR'], [1, 2, 3])).toEqual(['head', 'eyeL', 'eyeR']);
  expect(order(['eyeL', 'head', 'eyeR'], [1, 2, 4])).toBeNull();
  expect(order(['eyeL', 'head', 'eyeR'], [1, 2, 9])).toBeNull();
  expect(order(['eyeL', 'head', 'eyeR'], [1, 1, 3])).toBeNull();
});

test('a mesh with fewer bones is linked only when the renderer holds all of them', () => {
  const holds = (bones, hashes) => hashes.every((hash) => bones.includes(String(hash + 6)));
  expect(link([mesh('20', 'body', 1)], {}, holds)).toBe('20');
  expect(link([mesh('20', 'body', 1)], {}, () => false)).toBe('0');
  expect(link([mesh('20', 'body', 3)], {}, () => true)).toBe('0');
  expect(link([mesh('20', 'body', 1), mesh('21', 'body', 2)], {}, holds)).toBe('21');
});

test('a linked renderer without materials takes those of the renderer that owns the mesh', () => {
  const smr = (mesh_path_id, material, more = {}) => ({ mesh_path_id, m_Materials: [{ file_id: 1, path_id: material }], ...more });
  const fill = (own, ...others) => {
    linkUnsetMaterials([own, ...others].map((SkinnedMeshRenderer) => ({ SkinnedMeshRenderer })), (r) => r.mesh_path_id, (p) => (p.path_id === '0' ? '' : p.path_id));
    return own.m_Materials[0].path_id;
  };
  const linked = { linkedByName: true };
  expect(fill(smr('20', '0', linked), smr('20', '5'), smr('21', '6'))).toBe('5');
  expect(fill(smr('20', '0', linked), smr('20', '5'), smr('20', '6'))).toBe('0');
  expect(fill(smr('20', '7', linked), smr('20', '5'))).toBe('7');
  expect(fill(smr('20', '0'), smr('20', '5'))).toBe('0');
});
