import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { sampleRestPose } from '../src/lib/extensions/model3d/uv/physics_bake.ts';
import { sampleAnimation } from '../src/lib/extensions/model3d/uv/pose_sampler.ts';

const build = () => {
  const scene = new Scene(new NullEngine());
  const root = new TransformNode('Root', scene);
  const tail = new TransformNode('Tail', scene);
  tail.parent = root;
  tail.position.set(0, 1, 0);
  tail.rotationQuaternion = Quaternion.Identity();
  let lag = 0;
  let seconds = 0;
  const system = {
    nodes: [tail],
    stats: { bones: 1, particles: 1, colliders: 0 },
    reset: () => { lag = root.position.x; },
    initTransforms: () => { tail.rotationQuaternion = Quaternion.Identity(); },
    update: (dt) => {
      seconds += dt;
      lag += (root.position.x - lag) * 0.5;
      tail.rotationQuaternion = Quaternion.RotationAxis(new Vector3(0, 0, 1), 0.1 + root.position.x - lag);
    },
    moveParticles: () => {},
  };
  return { root, tail, system, elapsed: () => seconds };
};

const clip = (root, values) => ({
  name: 'clip',
  frameRate: 30,
  maxFrame: values.length - 1,
  bones: new Map([[root, { position: { x: values.map((value, frame) => ({ time: frame / 30, frame, value })) }, rotation: {}, scale: {} }]]),
  muscles: new Map(),
  morphs: new Map(),
});

const angle = (q) => 2 * Math.atan2(q.z, q.w);

test('a sampled clip records what the physics does and leaves the bones unposed', () => {
  const { root, tail, system } = build();
  const keys = sampleAnimation(clip(root, [0, 1, 1, 1, 1]), [], 0, [system], false).get(tail);
  expect(keys.posKeys).toEqual([]);
  expect(keys.rotKeys.map((k) => k.frame)).toEqual([0, 1, 2, 3, 4]);
  expect(angle(keys.rotKeys[0].value)).toBeCloseTo(0.1);
  expect(angle(keys.rotKeys[1].value)).toBeCloseTo(0.6);
  expect(angle(keys.rotKeys[2].value)).toBeCloseTo(0.35);
  expect(angle(tail.rotationQuaternion)).toBe(0);
  expect(root.position.x).toBe(0);
});

test('a looping clip enters its first frame with the motion of its last ones', () => {
  const { root, tail, system } = build();
  const values = [0, 1, 2, 3, 0];
  const first = (loop) => angle(sampleAnimation(clip(root, values), [], 0, [system], loop).get(tail).rotKeys[0].value);
  expect(first(false)).toBeCloseTo(0.1);
  expect(first(true)).toBeLessThan(-0.5);
});

test('without physics the swinging bones get no keys', () => {
  const { root, tail } = build();
  expect(sampleAnimation(clip(root, [0, 1]), [], 0).has(tail)).toBe(false);
  expect(sampleRestPose([]).size).toBe(0);
});

test('the still pose is the settled one', () => {
  const { tail, system, elapsed } = build();
  const keys = sampleRestPose([system]).get(tail);
  expect(angle(keys.rotKeys[0].value)).toBeCloseTo(0.1);
  expect(keys.posKeys[0].value.asArray()).toEqual([0, 1, 0]);
  expect(elapsed()).toBeGreaterThan(1.9);
  expect(angle(tail.rotationQuaternion)).toBe(0);
});
