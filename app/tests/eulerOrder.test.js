import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
import { applyCurveSpaces } from '../src/lib/extensions/model3d/uv/curve_space.ts';
import { eulerRotation, readEuler } from '../src/lib/extensions/model3d/uv/euler_order.ts';
import { createPoser } from '../src/lib/extensions/model3d/uv/pose_sampler.ts';

const turned = (rotation, vector) => vector.applyRotationQuaternion(rotation).asArray().map((value) => Math.round(value) + 0);
const still = (value) => [{ time: 0, frame: 0, value }];
const animation = (node, extra) => /** @type {any} */ ({
  bones: new Map([[node, { position: {}, rotation: { x: still(90), y: still(90), z: still(0) }, scale: {}, initialPos: Vector3.Zero(), initialRot: Quaternion.Identity(), initialScale: Vector3.One(), ...extra }]]),
  muscles: new Map(),
  morphs: new Map(),
  maxFrame: 0,
});

test('each order turns about its axes in turn', () => {
  expect(turned(eulerRotation([90, 90, 0], 0), new Vector3(0, 1, 0))).toEqual([1, 0, 0]);
  expect(turned(eulerRotation([90, 90, 0], 3), new Vector3(0, 1, 0))).toEqual([0, 0, 1]);
  expect(turned(eulerRotation([0, 90, 90], 1), new Vector3(1, 0, 0))).toEqual([0, 1, 0]);
  expect(turned(eulerRotation([90, 0, 90], 5), new Vector3(1, 0, 0))).toEqual([0, 0, 1]);
});

test('the default order is the one of Unity and unknown orders fall back to it', () => {
  const expected = Quaternion.FromEulerAngles(0.3, -1.1, 0.7);
  const degrees = [0.3, -1.1, 0.7].map((value) => (value * 180) / Math.PI);
  for (const order of [undefined, 4, 9]) expect(Math.abs(Quaternion.Dot(eulerRotation(degrees, order), expected))).toBeCloseTo(1, 6);
});

test('playback and curve spaces follow the order of the clip', () => {
  const scene = new Scene(new NullEngine());
  const [space, node] = ['space', 'node'].map((name) => new TransformNode(name, scene));
  node.parent = space;
  for (const [eulerOrder, expected] of [[0, [1, 0, 0]], [3, [0, 0, 1]]]) {
    createPoser(animation(node, { eulerOrder }), [], [], false).evaluate(0);
    expect(turned(node.rotationQuaternion, new Vector3(0, 1, 0))).toEqual(expected);
    applyCurveSpaces(animation(node, { eulerOrder, space }), 0);
    expect(turned(node.rotationQuaternion, new Vector3(0, 1, 0))).toEqual(expected);
  }
});

const keyed = (...values) => values.map((value, frame) => ({ time: frame, frame, value }));

test('baked angles turn the short way between frames and stay exact on them', () => {
  const curves = { x: keyed(0, 180), y: keyed(80, 100), z: keyed(0, 180) };
  const [from, to] = [eulerRotation([0, 80, 0], 0), eulerRotation([180, 100, 180], 0)];
  expect(Math.abs(Quaternion.Dot(from, to))).toBeCloseTo(1, 6);
  expect(Math.abs(Quaternion.Dot(readEuler(curves, 0.5, 0), from))).toBeCloseTo(1, 6);
  expect(Math.abs(Quaternion.Dot(readEuler(curves, 1, 0), to))).toBeCloseTo(1, 6);
});

test('smooth angle curves are still read axis by axis', () => {
  const smooth = [{ time: 0, frame: 0, value: 0, cubic: [0, 0, 270] }, { time: 1, frame: 1, value: 270 }];
  const curves = /** @type {any} */ ({ x: smooth, y: keyed(0, 0), z: keyed(0, 0) });
  expect(Math.abs(Quaternion.Dot(readEuler(curves, 0.5, 0), eulerRotation([135, 0, 0], 0)))).toBeCloseTo(1, 6);
});

test('a moved bone stays on its limb between frames of a fast turn', () => {
  const scene = new Scene(new NullEngine());
  const [space, limb, twist] = ['space', 'limb', 'twist'].map((name) => new TransformNode(name, scene));
  limb.parent = space;
  twist.parent = limb;
  const bone = (channels) => ({ position: {}, rotation: {}, scale: {}, initialPos: Vector3.Zero(), initialRot: Quaternion.Identity(), initialScale: Vector3.One(), eulerOrder: 0, ...channels });
  const turn = () => ({ x: keyed(0, 0), y: keyed(0, 0), z: keyed(0, 90) });
  const data = /** @type {any} */ ({
    bones: new Map([
      [limb, bone({ rotation: turn() })],
      [twist, bone({ rotation: turn(), position: { x: keyed(1, 0), y: keyed(0, 1), z: keyed(0, 0) }, space })],
    ]),
    muscles: new Map(),
    morphs: new Map(),
    maxFrame: 1,
  });
  const { evaluate } = createPoser(data, [], [], false);
  for (const frame of [0, 0.25, 0.5, 1]) {
    evaluate(frame);
    expect(twist.position.subtract(new Vector3(1, 0, 0)).length()).toBeCloseTo(0, 5);
  }
});
