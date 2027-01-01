import { afterEach, beforeEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { LIGHTMAP_UV_KIND, LightmapPlugin, Lightmaps, lightmapUvs, pickLights, placementKey, readMixedLight } from '../src/lib/extensions/model3d/uv/lightmap.ts';
import { meshInstanceKey } from '../src/lib/extensions/model3d/uv/mesh_builder.ts';
import { unityWorker } from '../src/lib/extensions/model3d/uv/engines/unity/worker_api.ts';
import { buildExternalRefIndex } from '../src/lib/extensions/model3d/uv/external_refs.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const original = { ...unityWorker };
const TILING = { x: 0.5, y: 0.25, z: 0.1, w: 0.2 };
const UVS = [0, 0, 1, 1, 1, 0];
let scene;
let node;
let reads;

beforeEach(() => {
  scene = new Scene(new NullEngine());
  node = new TransformNode('lamp', scene);
  reads = [];
  unityWorker.getLightmap = async (fileIndex, pathId) => {
    reads.push(`${fileIndex}:${pathId}`);
    return new Uint16Array(2 * 2 * 4);
  };
});

afterEach(() => {
  Object.assign(unityWorker, original);
  state.loadedFiles = [];
  state.textureCache.clear();
});

const texture = (id, file) => ({ path_id: id, m_Width: 2, m_Height: 2, sourceFileName: file });
const settings = (id, maps, file = 'a') => ({ LightmapSettings: { path_id: id, sourceFileName: file, m_Lightmaps: maps } });
const pointer = (path_id, file_id = 0) => ({ m_Lightmap: { file_id, path_id }, m_ShadowMask: { file_id: 0, path_id: '0' } });
const renderer = (index, more = {}) => ({ path_id: '50', sourceFileName: 'a', m_LightmapIndex: index, m_LightmapTilingOffset: TILING, ...more });
const lamp = (more = {}, baking = {}) => ({
  m_Enabled: true, m_Type: 2, m_Intensity: 2, m_Range: 5, m_Color: { r: 1, g: 0, b: 0, a: 1 }, ...more,
  m_BakingOutput: { isBaked: true, occlusionMaskChannel: 1, lightmapBakeMode: { lightmapBakeType: 1, mixedLightingMode: 2 }, ...baking },
});

const setup = (objects, files) => {
  state.loadedFiles = files.map(({ name, textures, assets = {}, object_assets = {}, idSuffix = '' }, fileIndex) => ({ name, fileIndex, idSuffix, objects: [], assetInfo: { assets, object_assets }, textures }));
  const texturesByFile = new Map(files.map(({ name, textures }) => [name, new Map(textures.map((t) => [t.path_id, t]))]));
  const textures = new Map(files.flatMap((f) => f.textures.map((t) => [t.path_id, t])));
  return new Lightmaps(objects, { transformsByGo: new Map(), textures, texturesByFile, externalRefs: buildExternalRefIndex(state.loadedFiles) }, new Map(), scene);
};

const meshWith = (name) => {
  const mesh = new Mesh(name, scene);
  mesh.setVerticesData('position', [0, 0, 0, 1, 0, 0, 0, 1, 0], false);
  mesh.material = new StandardMaterial(name, scene);
  return mesh;
};

test('tiling and offset are baked into the lightmap coordinates', () => {
  [0.1, 0.2, 0.6, 0.45, 0.6, 0.2].forEach((v, i) => expect(lightmapUvs(UVS, TILING)[i]).toBeCloseTo(v));
});

test('a renderer gets the map of its index, read once per texture', async () => {
  const maps = setup([settings('9', [pointer('13'), pointer('14')])], [{ name: 'a', textures: [texture('13', 'a'), texture('14', 'a')] }]);
  const [first, second, third] = [renderer(0), renderer(1), renderer(1)];
  [first, second, third].forEach((r) => maps.mark(r));
  expect(first.lightmapKey).not.toBe(second.lightmapKey);
  expect(second.lightmapKey).toBe(third.lightmapKey);
  const meshes = [first, second, third].map((_, i) => meshWith(`m${i}`));
  for (const [i, r] of [first, second, third].entries()) expect(await maps.apply(r, meshes[i], UVS)).toBe(true);
  expect(reads).toEqual(['0:13', '0:14']);
  expect(meshes[1].getVerticesData(LIGHTMAP_UV_KIND)[2]).toBeCloseTo(0.6);
  expect(meshes[1].material.pluginManager.getPlugin('UnityLightmap')).toBeTruthy();
});

test('renderers without a usable map stay as they were', async () => {
  const maps = setup([settings('9', [pointer('13'), pointer('0')])], [{ name: 'a', textures: [texture('13', 'a')] }]);
  for (const r of [renderer(65535), renderer(65534), renderer(1), renderer(7), renderer(0, { sourceFileName: 'b' })]) {
    const mesh = meshWith('plain');
    maps.mark(r);
    expect(r.lightmapKey).toBeUndefined();
    expect(await maps.apply(r, mesh, UVS)).toBe(false);
    expect(mesh.material.pluginManager?.getPlugin('UnityLightmap') ?? null).toBeNull();
  }
  expect(await maps.apply(renderer(0), meshWith('bare'), null)).toBe(false);
});

test('a pointer to another asset is followed to its own file', async () => {
  const files = [
    { name: 'a', textures: [texture('13', 'a')], assets: { 'cab-a': ['cab-b'] } },
    { name: 'b', textures: [texture('13@1', 'b')], assets: { 'cab-b': [] }, idSuffix: '@1' },
  ];
  const maps = setup([settings('9', [pointer('13', 1)])], files);
  expect(await maps.apply(renderer(0), meshWith('far'), UVS)).toBe(true);
  expect(reads).toEqual(['1:13@1']);
});

test('two scenes in one file keep their own maps', async () => {
  const assets = { 'cab-a': [], 'cab-b': [] };
  const file = { name: 'a', textures: [texture('13', 'a'), texture('14', 'a')], assets, object_assets: { 8: 'cab-a', 9: 'cab-b', 50: 'cab-b' } };
  const maps = setup([settings('8', [pointer('13')]), settings('9', [pointer('14')])], [file]);
  expect(await maps.apply(renderer(0), meshWith('second'), UVS)).toBe(true);
  expect(reads).toEqual(['0:14']);
});

test('only mixed lights that the map leaves out are added', () => {
  const mode = (lightmapBakeType, mixedLightingMode) => ({ lightmapBakeMode: { lightmapBakeType, mixedLightingMode } });
  const light = readMixedLight(lamp(), node);
  expect(light.color).toEqual([2, 0, 0, 1]);
  expect(light.falloff[0]).toBeCloseTo(1 / 25);
  expect(readMixedLight(lamp({}, mode(2, 2)), node)).toBeNull();
  expect(readMixedLight(lamp({}, mode(4, 2)), node)).toBeNull();
  expect(readMixedLight(lamp({}, mode(1, 1)), node)).toBeNull();
  expect(readMixedLight(lamp({ m_Enabled: false }), node)).toBeNull();
  expect(readMixedLight(lamp({ m_Type: 3 }), node)).toBeNull();
});

test('the strongest lights in reach are used, directional ones first', () => {
  const at = (x, more) => {
    const place = new TransformNode('at', scene);
    place.position.x = x;
    return readMixedLight(lamp(more), place);
  };
  const [far, weak, strong, sun] = [at(100), at(1, { m_Intensity: 1 }), at(1, { m_Intensity: 9 }), at(500, { m_Type: 1, m_Intensity: 0.5 })];
  expect(pickLights([far, weak, strong, sun], Vector3.Zero(), 1)).toEqual([sun, strong, weak]);
  expect(pickLights(Array(9).fill(strong), Vector3.Zero(), 1).length).toBe(4);
});

test('repeated meshes with a lightmap count as separate placements', () => {
  const key = (index, path_id) => meshInstanceKey(renderer(index, { path_id }), '7');
  expect(key(0, '1')).not.toBe(key(0, '2'));
  expect(key(65535, '1')).toBe(key(65535, '2'));
  expect(placementKey({ path_id: '1' })).toBe('');
});

test('meshes sharing a material each bind the lights near them', () => {
  const lampAt = (x) => {
    const place = new TransformNode('at', scene);
    place.position.x = x;
    return readMixedLight(lamp(), place);
  };
  const plugin = new LightmapPlugin(new StandardMaterial('shared', scene), { isReadyOrNotBlocking: () => true }, null, [lampAt(0), lampAt(100)]);
  expect(plugin.registerForExtraEvents).toBe(true);
  const bound = (x) => {
    const mesh = meshWith('m');
    mesh.position.x = x;
    mesh.computeWorldMatrix(true);
    mesh.refreshBoundingInfo();
    const values = {};
    plugin.hardBindForSubMesh({ updateFloat4: (name, ...v) => { values[name] = v; } }, scene, null, { getMesh: () => mesh });
    return [values.lmPosition0[0], values.lmColor0[0], values.lmColor1[0]];
  };
  expect(bound(0)).toEqual([0, 2, 0]);
  expect(bound(100)).toEqual([100, 2, 0]);
});
