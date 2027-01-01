import { afterEach, expect, test } from 'bun:test';
import { findSkeletonRoots } from '../src/lib/extensions/model3d/uv/bone_system.ts';
import { skinMeshMatrix } from '../src/lib/extensions/model3d/uv/mesh_builder.ts';
import { UnitySceneBuilder } from '../src/lib/extensions/model3d/uv/engines/unity/scene_builder.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const ref = (id) => ({ path_id: id, m_PathID: id });

function rig(file, root, bones, skinned) {
  const transforms = [];
  const gameObjects = [];
  const add = (id, name, father, x) => {
    transforms.push({ path_id: id, sourceFileName: file, m_GameObject: ref(`g${id}`), m_Father: ref(father), m_Children: [], m_LocalPosition: { x, y: 0, z: 0 } });
    gameObjects.push({ path_id: `g${id}`, name });
    const parent = transforms.find((t) => t.path_id === father);
    if (parent) parent.m_Children.push(ref(id));
  };
  add(`${file}/root`, root, '0', 0);
  bones.forEach(([name, father, x]) => add(`${file}/${name}`, name, `${file}/${father}`, x));
  add(`${file}/mesh`, `${root}_mesh`, `${file}/root`, 0);
  const renderer = { path_id: `${file}/smr`, sourceFileName: file, m_GameObject: ref(`g${file}/mesh`), bone_path_ids: skinned.map((name) => `${file}/${name}`) };
  return { transforms, gameObjects, renderer };
}

function attach(rigs) {
  state.loadedFiles = rigs.map((r, i) => ({ name: r.renderer.sourceFileName, part: i > 0 }));
  const transforms = rigs.flatMap((r) => r.transforms);
  const lookup = {
    transforms: new Map(transforms.map((t) => [t.path_id, t])),
    transformsByGo: new Map(transforms.map((t) => [t.m_GameObject.path_id, t])),
    gameObjects: new Map(rigs.flatMap((r) => r.gameObjects).map((g) => [g.path_id, g])),
  };
  new UnitySceneBuilder(null).attachParts(rigs.map((r) => ({ SkinnedMeshRenderer: r.renderer })), lookup);
  return lookup;
}

afterEach(() => {
  state.loadedFiles = [];
});

const body = () => rig('body', 'a_body', [['hips', 'root', 1], ['head', 'hips', 1], ['tail', 'root', 3]], ['hips', 'head']);

test('parts use the body bones that rest at the same place', () => {
  const hair = rig('hair', 'a_hair', [['hips', 'root', 1], ['head', 'hips', 1], ['bang', 'head', 1], ['tail', 'root', 3], ['tip', 'root', 4]], ['tail', 'head', 'bang', 'tip']);
  const rigs = [body(), hair];
  for (let i = 0; i < 2; i++) {
    const { transforms } = attach(rigs);
    expect(hair.renderer.bone_path_ids).toEqual(['body/tail', 'body/head', 'hair/bang', 'hair/tip']);
    expect(transforms.has('hair/head')).toBe(false);
    expect(transforms.get('hair/bang').m_Father.path_id).toBe('body/head');
    expect(transforms.get('hair/tip').m_Father.path_id).toBe('body/root');
    expect(transforms.get('hair/mesh').m_Father.path_id).toBe('hair/root');
    expect(findSkeletonRoots(hair.renderer.bone_path_ids, transforms)).toEqual(['body/tail', 'body/hips', 'hair/tip']);
    expect(findSkeletonRoots(['body/head', 'body/hips'], transforms)).toEqual(['body/hips']);
    expect(findSkeletonRoots(['body/head', 'body/root'], transforms)).toEqual(['body/root']);
  }
});

test('copies of a part share the bones only the part has', () => {
  const bones = [['hips', 'root', 1], ['tip', 'root', 4]];
  const copies = ['hair1', 'hair2'].map((file) => rig(file, 'a_hair', bones, ['tip', 'hips']));
  attach([body(), ...copies]);
  expect(copies.map((c) => c.renderer.bone_path_ids)).toEqual([['hair1/tip', 'body/hips'], ['hair1/tip', 'body/hips']]);
});

test('part bones with another rest pose stay below the body bone', () => {
  const hair = rig('hair', 'a_hair', [['head', 'root', 5]], ['head']);
  const { transforms } = attach([body(), hair]);
  expect(hair.renderer.bone_path_ids).toEqual(['hair/head']);
  expect(transforms.get('hair/head').m_Father.path_id).toBe('body/head');
  expect(transforms.get('hair/head').m_LocalPosition.x).toBeCloseTo(3);
});

test('a skeleton covers bones of several prefabs', () => {
  const { transforms } = attach([body()]);
  rig('hair', 'a_hair', [['tail', 'root', 3]], ['tail']).transforms.forEach((t) => transforms.set(t.path_id, t));
  expect(findSkeletonRoots(['body/head', 'hair/tail'], transforms)).toEqual(['body/hips', 'hair/tail']);
});

test('null bones do not hide the skeleton roots', () => {
  const { transforms } = attach([body()]);
  expect(findSkeletonRoots(['0', 'body/root'], transforms)).toEqual(['body/root']);
  expect(findSkeletonRoots(['0', 'body/head'], transforms)).toEqual(['body/hips']);
  expect(findSkeletonRoots(['0', '0'], transforms)).toEqual([]);
});

test('a mesh without any existing bone is not skinned', () => {
  const lookup = attach([body()]);
  const renderer = (bones) => ({ mesh: { m_BindPose: [[]] }, m_GameObject: ref('gbody/mesh'), bone_path_ids: bones });
  expect(skinMeshMatrix(renderer(['0']), lookup)).toBeNull();
  expect(skinMeshMatrix(renderer(['0', 'body/head']), lookup)).not.toBeNull();
});

test('a part modelled around its bone at the origin moves to the body bone', () => {
  const hat = rig('hat', 'a_hat', [['head', 'root', 0]], ['head']);
  const { transforms } = attach([body(), hat]);
  expect(transforms.get('hat/head').m_Father.path_id).toBe('body/head');
  expect(transforms.get('hat/head').m_LocalPosition).toEqual({ x: 0, y: 0, z: 0 });
});
