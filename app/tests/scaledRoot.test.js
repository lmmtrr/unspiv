import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
import { dropUndrawnRootPoses, findRoot } from '../src/lib/extensions/model3d/uv/bone_system.ts';
import { UnitySceneBuilder } from '../src/lib/extensions/model3d/uv/engines/unity/scene_builder.ts';

function scaledModel(isDrawn, propParent) {
  const scene = new Scene(new NullEngine());
  const nodes = new Map(['root', 'head', 'stand'].map((id) => [id, new TransformNode(id, scene)]));
  nodes.get('root').scaling = new Vector3(1.5, 1.5, 1.5);
  nodes.get('head').parent = nodes.get('root');
  nodes.get('head').position.y = 1;
  nodes.get('stand').parent = nodes.get('root');
  const body = new Mesh('body', scene);
  body.skeleton = {};
  body.metadata = { rigParent: { id: 'root', isDrawn }, skin: { nodes: [nodes.get('head')], bindPoses: [] } };
  const prop = new Mesh('prop', scene);
  prop.parent = nodes.get(propParent);
  dropUndrawnRootPoses([body, prop], nodes);
  return nodes.get('root');
}

test('a rigid part on a bone follows a body that is drawn without the root scale', () => {
  const root = scaledModel(false, 'head');
  expect(root.scaling.x).toBe(1);
  expect(root.metadata.initialScaling.x).toBe(1);
});

test('the root scale stays when the body is drawn with it or nothing hangs on a bone', () => {
  expect(scaledModel(true, 'head').scaling.x).toBe(1.5);
  expect(scaledModel(false, 'stand').scaling.x).toBe(1.5);
});

test('a model placed under an object that is not loaded keeps its own root out of the skeleton', () => {
  const rootOf = (outside) => {
    const fathers = { root: outside, armature: 'root', hips: 'armature', leg: 'hips' };
    return findRoot('leg', new Map(Object.entries(fathers).map(([id, father]) => [id, { path_id: id, m_Father: { path_id: father } }])));
  };
  expect(rootOf('0')).toBe('armature');
  expect(rootOf('stage')).toBe('armature');
});

function twistRig(twistFather) {
  const lookup = { transforms: new Map(), gameObjects: new Map() };
  const add = (id, name, father, y) => {
    lookup.gameObjects.set(`g${id}`, { path_id: `g${id}`, name });
    lookup.transforms.set(id, { path_id: id, m_GameObject: { path_id: `g${id}` }, m_Father: { path_id: father }, m_LocalPosition: { x: 0, y, z: 0 }, m_LocalRotation: Quaternion.Identity(), m_LocalScale: { x: 1, y: 1, z: 1 } });
  };
  add('otherArm', 'UpperArm_L', 'otherHips', 1);
  add('hips', 'Hips', 'root', 2);
  add('shoulder', 'Shoulder_L', 'hips', 1);
  add('arm', 'UpperArm_L', 'shoulder', 1);
  add('twist', 'UpperArm_twist_L', twistFather, 0.5);
  add('root', 'model', '0', 5);
  add('otherHips', 'Hips', 'other', 2);
  add('other', 'clothes', 'root', 0);
  new UnitySceneBuilder(null).alignTwistBones(lookup);
  return lookup.transforms.get('twist');
}

test('a twist bone under its limb stays there when a second rig has the same names', () => {
  const twist = twistRig('arm');
  expect(twist.m_Father.path_id).toBe('arm');
  expect(twist.m_LocalPosition.y).toBe(0.5);
});

test('a twist bone beside its limb moves to the limb of its own rig', () => {
  const twist = twistRig('shoulder');
  expect(twist.m_Father.path_id).toBe('arm');
  expect(twist.m_LocalPosition.y).toBeCloseTo(-0.5);
});
