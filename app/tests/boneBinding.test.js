import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
import { buildAnimationData } from '../src/lib/extensions/model3d/uv/animation_system.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { computeCRC32 } from '../src/lib/extensions/model3d/uv/utils.ts';

globalThis.window ??= globalThis;
let engine, scene, mesh, nodes, bones, warn;

beforeEach(() => {
  warn = console.warn;
  console.warn = () => {};
  engine = new NullEngine();
  scene = new Scene(engine);
  nodes = {};
  bones = {};
  mesh = new Mesh('body', scene);
  mesh.skeleton = new Skeleton('rig', 'rig', scene);
  let above = null;
  for (const [i, name] of ['hips', 'spine', 'head'].entries()) {
    nodes[name] = new TransformNode(name, scene);
    nodes[name].parent = above && nodes[above];
    nodes[name].position = new Vector3(i, 2, 3);
    bones[name] = new Bone(name, mesh.skeleton, above && bones[above], Matrix.Identity());
    bones[name].linkTransformNode(nodes[name]);
    above = name;
  }
  mesh.metadata = { hashToBoneMap: new Map([[String(computeCRC32('hips/spine')), bones.spine]]) };
  state.clearState();
});

afterEach(() => {
  console.warn = warn;
  state.clearState();
  engine.dispose();
});

const packed = (path, attribute = 1, typeID = 4) => ({
  clipData: {
    m_SampleRate: 1,
    m_MuscleClip: { m_StopTime: 1, m_Clip: { m_ConstantClip: { data: [7, 8, 9, 1] } } },
    m_ClipBindingConstant: { genericBindings: [{ typeID, attribute, customType: 2, ...path }] },
  },
});
const loose = (path) => ({ clipData: { m_SampleRate: 1, m_PositionCurves: [{ path, curve: { m_Curve: [{ time: 0, value: { x: 7, y: 8, z: 9 } }] } }] } });
const build = (clip, meshes = [mesh]) => buildAnimationData(clip, new Map(), meshes, scene).bones;

test('packed and loose curves reach the same bone and keep its rest pose', () => {
  for (const clip of [packed({ path_: computeCRC32('hips/spine') }), loose('hips/spine')]) {
    const found = build(clip);
    expect([...found.keys()]).toEqual([bones.spine]);
    const data = found.get(bones.spine);
    expect(['x', 'y', 'z'].map((axis) => data.position[axis][0].value)).toEqual([7, 8, 9]);
    expect(data.initialPos.asArray()).toEqual([1, 2, 3]);
    expect(data.isRoot).toBeFalsy();
  }
});

test('the avatar names a path whose hash is not in the mesh', () => {
  mesh.skeleton.avatar = { m_TOS: [{ first: 5, second: 'other' }, { first: 77, second: 'hips/spine/head' }] };
  expect([...build(packed({ path_: 77 })).keys()]).toEqual([bones.head]);
});

test('a node outside the skeleton is found by name', () => {
  const prop = new TransformNode('prop', scene);
  expect([...build(packed({ path: 'hips/prop' })).keys()]).toEqual([prop]);
  expect([...build(loose('hips/prop')).keys()]).toEqual([prop]);
});

test('a packed curve on the model itself drives the root bone', () => {
  const found = build(packed({ path_: 0 }));
  expect([...found.keys()]).toEqual([nodes.hips]);
  expect(found.get(nodes.hips).isRoot).toBe(true);
});

test('a path that exists nowhere moves nothing', () => {
  expect(build(packed({ path: 'hips/gone' })).size).toBe(0);
  expect(build(loose('hips/gone')).size).toBe(0);
});

test('euler curves keep their axis order', () => {
  const data = build(packed({ path: 'hips/spine' }, 4)).get(bones.spine);
  expect(data.eulerOrder).toBe(2);
  expect(Object.keys(data.rotation)).toEqual(['x', 'y', 'z']);
});

test('a sprite binding registers a bone without curves', () => {
  const data = build(packed({ path: 'hips/head' }, 12345, 212)).get(bones.head);
  expect([data.position, data.rotation, data.scale]).toEqual([{}, {}, {}]);
});
