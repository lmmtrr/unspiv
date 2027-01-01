import { beforeEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { computeCRC32 } from '../src/lib/extensions/model3d/uv/utils.ts';
import { applyConstraints, applyConstraintTracks, createConstraints, readConstraintField, resetConstraints } from '../src/lib/extensions/model3d/uv/constraints.ts';
import { buildConstraintTracks, readHashedBinding } from '../src/lib/extensions/model3d/uv/property_tracks.ts';
import { sampleAnimation } from '../src/lib/extensions/model3d/uv/pose_sampler.ts';
import { sampleRestPose } from '../src/lib/extensions/model3d/uv/physics_bake.ts';

const xyz = (x, y, z) => ({ x, y, z });
const keys = (...values) => values.map((value, frame) => ({ time: frame, frame, value, cubic: [0, 0, 0] }));
const QUARTER = Quaternion.FromEulerAngles(0, Math.PI / 2, 0);
let nodes;
let byId;
let byGo;

beforeEach(() => {
  const scene = new Scene(new NullEngine());
  byId = new Map();
  byGo = new Map();
  const add = (name, parent, position) => {
    const node = new TransformNode(name, scene);
    node.parent = parent;
    node.position.copyFrom(position);
    node.rotationQuaternion = Quaternion.Identity();
    node.metadata = { initialPosition: position.clone(), initialRotationQuaternion: Quaternion.Identity(), initialScaling: Vector3.One() };
    byId.set(name, node);
    byGo.set(`go_${name}`, { path_id: name });
    return node;
  };
  const top = add('sceneRoot', null, Vector3.Zero());
  top.scaling.setAll(5);
  const root = add('root', top, Vector3.Zero());
  nodes = { root, hand: add('hand', root, new Vector3(1, 2, 3)), hip: add('hip', root, new Vector3(-1, 0, 0)), item: add('item', root, Vector3.Zero()), gem: add('gem', root, Vector3.Zero()) };
});

const source = (name, weight = 1) => ({ sourceTransform: { path_id: name }, weight });
const constraint = (kind, node, data) => ({ [kind]: { path_id: `c_${node}`, m_GameObject: { path_id: `go_${node}` }, m_Enabled: 1, m_Active: true, m_Weight: 1, ...data } });
const parentTo = (node, sources, data = {}) =>
  constraint('ParentConstraint', node, { m_Sources: sources, m_TranslationOffsets: sources.map(() => xyz(0, 0, 1)), m_RotationOffsets: sources.map(() => xyz(0, 0, 0)), ...data });
const create = (...objects) => createConstraints(objects, byId, byGo);
const at = (node) => node.position.asArray().map((v) => Math.round(v * 1e4) / 1e4 + 0);

test('a parent constraint follows position and rotation without the source scale', () => {
  nodes.hand.rotationQuaternion = QUARTER.clone();
  nodes.hand.scaling.setAll(3);
  applyConstraints(create(parentTo('item', [source('hand')])));
  expect(at(nodes.item)).toEqual([2, 2, 3]);
  expect(Math.abs(Quaternion.Dot(nodes.item.rotationQuaternion, QUARTER))).toBeCloseTo(1, 5);
});

test('sources are mixed by weight and free axes keep their value', () => {
  nodes.item.position.y = 7;
  const list = create(constraint('PositionConstraint', 'item', { m_Sources: [source('hand', 1), source('hip', 3)], m_AffectTranslationY: false }));
  applyConstraints(list);
  applyConstraints(list);
  expect(at(nodes.item)).toEqual([-0.5, 7, 0.75]);
});

test('constraints run after the ones they depend on', () => {
  applyConstraints(create(parentTo('gem', [source('item')]), parentTo('item', [source('hand')])));
  expect(at(nodes.gem)).toEqual([1, 2, 5]);
});

test('switching a constraint off gives back the animated pose', () => {
  const [c] = create(parentTo('item', [source('hand')]));
  nodes.item.position.set(4, 4, 4);
  applyConstraints([c]);
  c.values.weight = 0;
  applyConstraints([c]);
  expect(at(nodes.item)).toEqual([4, 4, 4]);
  resetConstraints([c]);
  expect(c.values.weight).toBe(1);
});

test('missing sources and scale constraints are handled', () => {
  expect(create(parentTo('item', [source('0')]))).toEqual([]);
  nodes.hand.scaling.set(2, 3, 4);
  applyConstraints(create(constraint('ScaleConstraint', 'item', { m_Sources: [source('hand')], m_ScaleOffset: xyz(1, 1, 0.5) })));
  expect(nodes.item.scaling.asArray()).toEqual([2, 3, 2]);
});

const forward = (node, axis = Vector3.Forward()) => axis.applyRotationQuaternion(node.rotationQuaternion).asArray().map((v) => Math.round(v * 1e4) / 1e4 + 0);

test('a look-at constraint turns the forward axis to the source and rolls around it', () => {
  nodes.hand.position.set(5, 0, 0);
  applyConstraints(create(constraint('LookAtConstraint', 'item', { m_Sources: [source('hand')], m_Roll: 90 })));
  expect(forward(nodes.item)).toEqual([1, 0, 0]);
  expect(forward(nodes.item, Vector3.Up())).toEqual([0, 0, 1]);
});

test('an aim constraint points its own axis and takes the up direction from another object', () => {
  nodes.hand.position.set(0, 0, 4);
  nodes.hip.position.set(3, 0, 0);
  const data = { m_Sources: [source('hand')], m_AimVector: xyz(1, 0, 0), m_UpVector: xyz(0, 1, 0), m_WorldUpVector: xyz(0, 1, 0), m_UpType: 1, m_WorldUpObject: { path_id: 'hip' } };
  applyConstraints(create(constraint('AimConstraint', 'item', data)));
  expect(forward(nodes.item, Vector3.Right())).toEqual([0, 0, 1]);
  expect(forward(nodes.item, Vector3.Up())).toEqual([1, 0, 0]);
});

test('aiming straight up stays finite and aiming at itself changes nothing', () => {
  nodes.hand.position.set(0, 2, 0);
  const list = create(constraint('LookAtConstraint', 'item', { m_Sources: [source('hand')] }));
  applyConstraints(list);
  expect(forward(nodes.item)).toEqual([0, 1, 0]);
  nodes.hand.position.setAll(0);
  applyConstraints(list);
  expect(forward(nodes.item)).toEqual([0, 0, 1]);
});

test('a parent rotation is taken out of the aimed rotation', () => {
  nodes.hand.rotationQuaternion = QUARTER.clone();
  nodes.gem.parent = nodes.hand;
  nodes.hip.position.set(1, 2, 9);
  applyConstraints(create(constraint('AimConstraint', 'gem', { m_Sources: [source('hip')], m_AimVector: xyz(0, 0, 1), m_UpType: 4 })));
  expect(forward(nodes.gem)).toEqual([-1, 0, 0]);
});

test('clip attributes name constraint fields', () => {
  expect(readConstraintField(4294967287)).toEqual({ name: 'weight' });
  expect(readConstraintField(4294967280)).toEqual({ name: 'active' });
  expect(readConstraintField(31)).toEqual({ name: 'weights', index: 1 });
  expect(readConstraintField(28)).toEqual({ name: 'rotations', index: 1, axis: 1 });
  expect(readConstraintField(8)).toEqual({ name: 'translations', index: 0, axis: 0 });
});

test('a clip can hand an item from one source to another, also in exports', () => {
  const list = create(parentTo('item', [source('hand'), source('hip', 0)]));
  const read = (attribute, values) => readHashedBinding({ typeID: 1773428102, attribute, customType: 35, path: computeCRC32('item') }, keys(...values));
  const constraints = buildConstraintTracks([read(15, [1, 0]), read(31, [0, 1])], list, (node) => node === nodes.root);
  expect(constraints.length).toBe(2);
  const data = { frameRate: 30, maxFrame: 1, bones: new Map(), muscles: new Map(), morphs: new Map(), constraints };
  const sampled = sampleAnimation(data, [], 0, [], false, list).get(nodes.item);
  expect(sampled.posKeys.map((k) => k.value.asArray())).toEqual([[1, 2, 4], [-1, 0, 1]]);
  applyConstraintTracks(data, 1);
  expect(list[0].values.weights).toEqual([0, 1]);
  resetConstraints(list);
  expect(sampleRestPose([], list).get(nodes.item).posKeys[0].value.asArray()).toEqual([1, 2, 4]);
});
