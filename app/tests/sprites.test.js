import { afterAll, beforeEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
import { buildAnimationData } from '../src/lib/extensions/model3d/uv/animation_system.ts';
import { applyPropertyTracks, readNamedBinding, resetPropertyTracks } from '../src/lib/extensions/model3d/uv/property_tracks.ts';
import { createSpriteLayers, shapeOf } from '../src/lib/extensions/model3d/uv/sprites.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { computeCRC32 } from '../src/lib/extensions/model3d/uv/utils.ts';

const source = (rect, rotation = 0, shift = [0, 0]) => ({ texture: { file_id: 0, path_id: 'tex' }, rect, shift, rotation });
const sprite = (data = {}) => ({
  path_id: 'a',
  sourceFileName: 'f',
  unit: 10,
  size: [20, 10],
  offset: [0, 0],
  border: [0, 0, 0, 0],
  positions: [[-1, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5]],
  uvs: null,
  indices: [0, 1, 2, 0, 2, 3],
  source: source([10, 20, 20, 10]),
  key: null,
  atlas: null,
  tag: null,
  ...data,
});
const still = { size: [1, 1], flip: [0, 0] };
const round = (values) => Array.from(values, (v) => Math.round(v * 1e4) / 1e4 + 0);
const shape = (data, mode = 0, look = still) => {
  const made = sprite(data);
  return shapeOf({ sprite: made, source: made.source, isOwnSource: true, textureSize: [100, 100] }, mode, look);
};

test('a sprite samples its own part of the texture', () => {
  expect(round(shape().uvs)).toEqual([0.1, 0.2, 0.3, 0.2, 0.3, 0.3, 0.1, 0.3]);
  expect(round(shape({}, 0, { size: [1, 1], flip: [1, 0] }).positions.slice(0, 3))).toEqual([1, -0.5, 0]);
});

test('a sprite packed with a quarter turn reads the turned area', () => {
  expect(round(shape({ source: source([10, 20, 10, 20], 4) }).uvs)).toEqual([0.1, 0.4, 0.1, 0.2, 0.2, 0.2, 0.2, 0.4]);
});

test('sliced sprites keep their border size and tiled sprites repeat the middle', () => {
  const sliced = shape({ border: [5, 0, 5, 0] }, 1, { size: [4, 1], flip: [0, 0] });
  expect(round(sliced.positions.filter((_, i) => i % 3 === 0))).toEqual([-2, -1.5, -1.5, -2, -1.5, 1.5, 1.5, -1.5, 1.5, 2, 2, 1.5]);
  const tiled = shape({}, 2, { size: [5, 1], flip: [0, 0] });
  expect(tiled.indices.length).toBe(18);
  expect(round(tiled.uvs.slice(-8))).toEqual([0.1, 0.2, 0.2, 0.2, 0.2, 0.3, 0.1, 0.3]);
});

const hadWindow = 'window' in globalThis;
let scene;
let nodes;

beforeEach(() => {
  globalThis.window ??= {};
  state.clearState();
  scene = new Scene(new NullEngine());
  nodes = new Map();
  const add = (id, parent) => {
    const node = new TransformNode(id, scene);
    node.parent = parent;
    node.metadata = { gameObjectId: `go_${id}`, activeSelf: true };
    nodes.set(id, node);
    state.transformNodesByPathId.set(id, node);
    return node;
  };
  const top = new TransformNode('sceneRoot', scene);
  add('image', add('page', top));
  state.animatorsByGameObjectId.set('go_page', {});
  for (const id of ['tex', 'tex2']) state.textureCache.set(`${id}|1`, RawTexture.CreateRGBATexture(new Uint8Array(4), 1, 1, scene));
});

afterAll(() => {
  state.clearState();
  if (!hadWindow) delete globalThis.window;
});

const texture = (id) => [id, { path_id: id, m_Width: 100, m_Height: 100, sourceFileName: 'f' }];
const layersOf = async (data = {}, extra = []) => {
  const renderer = { path_id: 'r', sourceFileName: 'f', m_GameObject: { path_id: 'go_image' }, m_Sprite: { path_id: 'a' }, m_Color: { r: 1, g: 0.5, b: 1, a: 0 }, m_SortingOrder: 3, m_SortingLayer: 1, ...data };
  const lookup = { transformsByGo: new Map([['go_image', { path_id: 'image' }]]), textures: new Map([texture('tex'), texture('tex2')]) };
  state.sprites = await createSpriteLayers([renderer], [{ Sprite: sprite() }, { Sprite: sprite({ path_id: 'b', source: { ...source([0, 0, 20, 10]), texture: { path_id: 'tex2' } } }) }, ...extra], lookup, nodes, scene);
  state.createdMeshes = state.sprites.map(({ mesh }) => mesh);
  return state.sprites;
};
const clip = (bindings, columns, pptrCurveMapping = []) => ({
  name: 'in',
  clipData: {
    m_SampleRate: 1,
    m_MuscleClip: { m_StopTime: 1, m_Clip: { m_DenseClip: { m_FrameCount: 2, m_CurveCount: columns.length, m_SampleRate: 1, m_BeginTime: 0, m_SampleArray: [0, 1].flatMap((f) => columns.map((c) => c[f])) } } },
    m_ClipBindingConstant: { genericBindings: bindings.map(([typeID, name, path, customType = 0]) => ({ typeID, attribute: typeof name === 'string' ? computeCRC32(name) : name, path: path ? computeCRC32(path) : 0, customType })), pptrCurveMapping },
  },
});

test('sorting, colour and hidden objects come from the renderer', async () => {
  const [layer] = await layersOf();
  expect(layer.mesh.alphaIndex).toBe(100003);
  expect(layer.mesh.material.alpha).toBe(0);
  expect(layer.mesh.material.emissiveColor.g).toBe(0.5);
  nodes.get('image').metadata.activeSelf = false;
  expect((await layersOf())[0].mesh.isEnabled()).toBe(false);
  expect(await layersOf({ m_Sprite: { path_id: '0' } })).toEqual([]);
});

test('a clip fades, swaps and moves a sprite without a skeleton', async () => {
  const [layer] = await layersOf();
  const made = clip([[4, 1, 'image'], [212, 'm_Color.a', 'image'], [212, 0, 'image', 23]], [[0, 8], [0, 0], [0, 0], [0, 1], [0, 1]], [{ path_id: 'a' }, { path_id: 'b' }]);
  const data = buildAnimationData(made, new Map(), state.createdMeshes, scene);
  expect(data.bones.get(nodes.get('image')).position.x.at(-1).value).toBe(8);
  await Bun.sleep(0);
  applyPropertyTracks(data, 0.5);
  expect(layer.mesh.material.alpha).toBe(0.5);
  expect(layer.mesh.material.diffuseTexture).toBe(state.textureCache.get('tex|1'));
  applyPropertyTracks(data, 1);
  expect(layer.mesh.material.diffuseTexture).toBe(state.textureCache.get('tex2|1'));
  expect(round(layer.mesh.getVerticesData('uv').slice(0, 2))).toEqual([0, 0]);
  resetPropertyTracks(data);
  expect(layer.mesh.material.alpha).toBe(0);
  expect(layer.mesh.material.diffuseTexture).toBe(state.textureCache.get('tex|1'));
});

test('an atlas in another object replaces the texture area', async () => {
  const packed = sprite({ path_id: 'a', key: 'k', atlas: { path_id: 'atlas' } });
  const atlas = { path_id: 'atlas', sourceFileName: 'f', name: 'n', entries: { k: { ...source([50, 50, 20, 10]), texture: { path_id: 'tex2' } } } };
  const [layer] = await layersOf({}, [{ Sprite: packed }, { SpriteAtlas: atlas }]);
  expect(layer.mesh.material.diffuseTexture).toBe(state.textureCache.get('tex2|1'));
  expect(round(layer.mesh.getVerticesData('uv').slice(0, 2))).toEqual([0.5, 0.5]);
});

test('named sprite curves are read like hashed ones', () => {
  expect(readNamedBinding(212, 'm_Color.a', '', [])).toEqual({ path: 0, kind: 'sprite', sprite: { name: 'color', axis: 3 }, keys: [] });
  expect(readNamedBinding(212, 'm_Enabled', '', []).kind).toBe('enabled');
});
