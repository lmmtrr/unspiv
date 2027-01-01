import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
import { applyCurveSpaces, enterSpace } from '../src/lib/extensions/model3d/uv/curve_space.ts';

const rig = (...chain) => {
  const scene = new Scene(new NullEngine());
  const nodes = {};
  let parent = null;
  chain.forEach(([name, y]) => {
    const node = new TransformNode(name, scene);
    node.parent = parent;
    node.position.y = y;
    node.rotationQuaternion = Quaternion.Identity();
    node.metadata = { initialPosition: node.position.clone(), initialRotationQuaternion: Quaternion.Identity(), initialScaling: Vector3.One() };
    nodes[name] = parent = node;
  });
  return nodes;
};
const still = (value) => [{ time: 0, frame: 0, value }];
const place = (node) => {
  for (const at of [...chainOf(node)]) at.computeWorldMatrix(true);
  return node.getAbsolutePosition().asArray().map((v) => Math.round(v * 1000) / 1000);
};
const chainOf = (node) => (node ? [...chainOf(node.parent), node] : []);
const play = (node, path, channels) => {
  const bone = enterSpace(node, { position: {}, rotation: {}, scale: {}, ...channels }, path);
  applyCurveSpaces(/** @type {any} */ ({ bones: new Map([[node, bone]]), muscles: new Map() }), 0);
  return bone;
};

test('a clip made without a bone in between puts the child where the clip has it', () => {
  const { neck } = rig(['spine', 1], ['chest', 0.5], ['neck', 0.5]);
  play(neck, 'spine/neck', { position: { x: still(0), y: still(1.1), z: still(0) } });
  expect(place(neck)).toEqual([0, 2.1, 0]);
});

test('a clip with the same parent is applied as it is', () => {
  const { neck } = rig(['spine', 1], ['chest', 0.5], ['neck', 0.5]);
  expect(play(neck, 'spine/chest/neck', {}).space).toBeUndefined();
  expect(play(neck, null, {}).space).toBeUndefined();
});

test('a twist bone moved under its limb turns by its curve in the space of its own parent', () => {
  const { shoulder, arm, twist } = rig(['shoulder', 0], ['arm', 1], ['twist', 0]);
  twist.metadata.sourceParent = shoulder;
  const half = Math.SQRT1_2;
  arm.rotationQuaternion = new Quaternion(0, half, 0, half);
  play(twist, 'shoulder/twist', { rotation: { x: still(0), y: still(0.3826834), z: still(0), w: still(0.9238795) } });
  expect(place(twist)).toEqual([0, 1, 0]);
  const turned = arm.rotationQuaternion.multiply(/** @type {any} */ (twist.rotationQuaternion));
  expect(turned.y).toBeCloseTo(0.3826834);
  expect(turned.w).toBeCloseTo(0.9238795);
});
