import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { createDynamicBoneObservers } from '../src/lib/extensions/model3d/uv/dynamic_bone.ts';
import { CameraFollow, asFollowMode, planFollow } from '../src/lib/extensions/model3d/uv/camera_follow.ts';

const SOURCE = { attachments: [], constraints: [], footIk: false };

const build = () => {
  const scene = new Scene(new NullEngine());
  const skeleton = new Skeleton('body', 'body', scene);
  const nodes = [0, 1].map((y, i) => {
    const node = new TransformNode(`bone${i}`, scene);
    node.position.y = y;
    return node;
  });
  nodes[1].parent = nodes[0];
  const root = new Bone('bone0', skeleton, null, Matrix.Identity());
  const top = new Bone('bone1', skeleton, root, Matrix.Translation(0, 1, 0));
  [root, top].forEach((bone, i) => bone.linkTransformNode(nodes[i]));
  const mesh = new Mesh('body', scene);
  mesh.skeleton = skeleton;
  return { root: nodes[0], mesh };
};

const clip = (root, xs) => ({
  frameRate: 10,
  maxFrame: xs.length - 1,
  accumulatedTime: 0,
  bones: new Map([[root, { position: { x: xs.map((value, frame) => ({ frame, value })) }, rotation: {}, scale: {} }]]),
  muscles: new Map(),
  morphs: new Map(),
});

const ramp = (length, speed) => Array.from({ length }, (_, i) => i * speed);

test('a clip that plays away from the origin is centered, one near it is left alone', () => {
  const { root, mesh } = build();
  const follow = CameraFollow.of([mesh], 1);
  const shown = (xs, mode = 'auto') => {
    follow.prepare(clip(root, xs), mode, SOURCE);
    return follow.offset(true).x;
  };
  expect(shown([3, 3.2, 3])).toBeCloseTo(3.1);
  expect(shown([0.1, 0.1])).toBe(0);
  expect(shown([3, 3], 'fixed')).toBe(0);
  expect(shown([0.1, 0.1], 'always')).toBeCloseTo(0.1);
  follow.prepare(null, 'auto', SOURCE);
  expect(follow.offset(true).x).toBe(0);
});

test('a long walk is followed by playback time, so seeking gives the same view', () => {
  const { root, mesh } = build();
  const follow = CameraFollow.of([mesh], 1);
  const data = clip(root, ramp(41, 0.1));
  follow.prepare(data, 'auto', SOURCE);
  const at = (seconds, loop = true) => {
    data.accumulatedTime = seconds;
    return follow.offset(loop).x;
  };
  expect(at(2)).toBeCloseTo(2);
  expect(at(3.5)).toBeCloseTo(3.5);
  expect(at(2)).toBeCloseTo(2);
  expect(at(6)).toBeCloseTo(2);
  expect(at(9, false)).toBeCloseTo(4);
});

test('the place of the mesh is part of the position', () => {
  const { root, mesh } = build();
  mesh.rotation.y = Math.PI;
  const follow = CameraFollow.of([mesh], 1);
  follow.prepare(clip(root, [3, 3]), 'auto', SOURCE);
  expect(follow.offset(true).x).toBeCloseTo(-3);
});

test('small shaking on the way is smoothed and the ends stay in place', () => {
  const points = ramp(61, 0.1).map((x, i) => new Vector3(x, i % 2 ? 0.1 : -0.1, 0));
  const plan = planFollow({ points, step: 0.1 }, 1, 'auto');
  expect(Math.max(...plan.slice(5, -5).map((p) => Math.abs(p.y)))).toBeLessThan(0.02);
  expect(plan[0].x).toBeCloseTo(0);
  expect(plan[60].x).toBeCloseTo(6);
});

test('scenes without a body, or with only a small rig in them, are not followed', () => {
  const { mesh } = build();
  const plain = new Mesh('floor', mesh.getScene());
  expect(CameraFollow.of([plain], 1)).toBeNull();
  expect(CameraFollow.of([mesh, plain], 100)).toBeNull();
  expect(asFollowMode('unknown')).toBe('auto');
});

test('hair and cloth swing when the view is dragged, not when the camera follows', () => {
  const scene = new Scene(new NullEngine());
  const camera = new ArcRotateCamera('viewer', 0, 1, 5, Vector3.Zero(), scene);
  scene.activeCamera = camera;
  const offset = new Vector3();
  let moves = 0;
  const system = { nodes: [], stats: { bones: 0, particles: 0, colliders: 0 }, reset() {}, initTransforms() {}, update() {}, moveParticles: () => { moves++; } };
  createDynamicBoneObservers(scene, [system], () => true, () => offset);
  scene.render();
  offset.set(3, 0, 0);
  camera.setTarget(new Vector3(3, 0, 0), false, false, true);
  scene.render();
  expect(moves).toBe(0);
  camera.setTarget(new Vector3(4, 0, 0), false, false, true);
  scene.render();
  expect(moves).toBe(1);
});
