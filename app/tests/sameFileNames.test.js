import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { UnitySceneBuilder } from '../src/lib/extensions/model3d/uv/engines/unity/scene_builder.ts';
import { unityWorker } from '../src/lib/extensions/model3d/uv/engines/unity/worker_api.ts';
import { distinctFileNames } from '../src/lib/extensions/model3d/uv/id_space.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const pointer = (path_id, file_id = 0) => ({ path_id, file_id });

const rig = (id, meshFile) => [
  { GameObject: { path_id: `${id}1`, name: 'body', m_IsActive: true } },
  { Transform: { path_id: `${id}2`, m_GameObject: pointer(`${id}1`), m_Father: pointer('0'), m_LocalPosition: { x: 0, y: 0, z: 0 }, m_LocalRotation: { x: 0, y: 0, z: 0, w: 1 }, m_LocalScale: { x: 1, y: 1, z: 1 } } },
  { SkinnedMeshRenderer: { path_id: `${id}3`, m_GameObject: pointer(`${id}1`), m_Enabled: true, bone_path_ids: [`${id}2`], mesh_path_id: '50', mesh_file_id: meshFile, m_Mesh: pointer('50', meshFile), m_Materials: [] } },
];

const mesh = { Mesh: { path_id: '50', name: 'body', m_VertexCount: 3, m_SubMeshes: [{ firstByte: 0, indexCount: 3, firstVertex: 0, vertexCount: 3, topology: 0 }], m_BoneNameHashes: [], m_BindPose: [] } };

const files = [
  { name: 'hero', path: 'game/prefabs/hero', objects: rig('1', 2), assetInfo: { assets: { 'cab-prefab': ['cab-other', 'cab-model'] }, object_assets: {} } },
  { name: 'hero', path: 'game/res/hero', objects: [...rig('2', 0), mesh], assetInfo: { assets: { 'cab-model': ['cab-prefab', 'cab-other'] }, object_assets: {} }, referenced: [] },
  { name: 'other', path: 'game/res/other', objects: [], assetInfo: { assets: { 'cab-other': [] }, object_assets: {} }, referenced: [] },
];

test('only later files with a taken name are named by their path', () => {
  expect(distinctFileNames([...files, { name: 'common', path: 'a/common' }])).toEqual(['hero', 'game/res/hero', 'other', 'common']);
  expect(new Set(distinctFileNames([{ name: 'a' }, { name: 'a' }, { name: 'a' }])).size).toBe(3);
});

test('a prefab is drawn when its model file has the same file name', async () => {
  const getMeshData = unityWorker.getMeshData;
  unityWorker.getMeshData = async () => ({ vertices: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2]) });
  try {
    state.clearState();
    const names = distinctFileNames(files);
    state.loadedFiles = files.map((file, i) => ({ ...structuredClone(file), name: names[i], engine: 'unity', fileIndex: i }));
    const { meshes } = await new UnitySceneBuilder(new Scene(new NullEngine())).build(state.loadedFiles, 'unity');
    expect(meshes.filter((m) => m.isEnabled()).map((m) => m.metadata.rendererSource)).toEqual([{ file: 'hero', pathId: '13' }]);
  } finally {
    unityWorker.getMeshData = getMeshData;
    state.clearState();
    state.loadedFiles = [];
  }
});
