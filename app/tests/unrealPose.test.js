import { expect, test } from 'bun:test';
import { Quaternion } from '@babylonjs/core/Maths/math.vector';
import { collectUnrealPose } from '../src/lib/extensions/model3d/uv/engines/unreal/pose_export.ts';
import { encodePoseRequest } from '../src/lib/extensions/model3d/uv/pose_request.ts';

const keys = (...values) => values.map((value, frame) => ({ time: frame, frame, value }));

function model(path, extra = {}) {
  const nodes = [{}, {}];
  const targets = [{ influence: 0.25 }, { influence: 0 }];
  const subs = [{}, {}];
  const mesh = {
    metadata: { unrealPath: path, originalSubMeshes: subs },
    subMeshes: subs,
    isEnabled: () => true,
    skeleton: { bones: nodes.map((node) => ({ name: 'same', getTransformNode: () => node })) },
    morphTargetManager: { numTargets: 2, getTarget: (i) => targets[i] },
    ...extra,
  };
  return { mesh, nodes, targets, subs };
}

test('hidden sections, weights and outline copies', () => {
  const a = model('/a');
  a.mesh.subMeshes = [a.subs[1]];
  const b = model('/b', { isEnabled: () => false });
  const hull = model('/a');
  hull.mesh.metadata.isOutlineHull = true;
  const { pose, clip } = collectUnrealPose([a.mesh, b.mesh, hull.mesh], null, new Map(), new Set());
  expect(pose).toEqual({ parts: [{ mesh: '/a', hidden: [0], weights: [0.25, 0], pose: [] }, { mesh: '/b', hidden: [0, 1], weights: [0.25, 0], pose: [] }] });
  expect(clip).toBe(null);
});

test('tracks name their mesh and bone index, constants keep one key, overridden morphs stay fixed', () => {
  const [a, b] = [model('/a'), model('/b')];
  const none = { position: {}, rotation: {}, scale: {} };
  const bones = new Map([
    [a.nodes[1], { ...none, position: { x: keys(1, 1, 1), y: keys(2, 2, 2), z: keys(3, 3, 3) } }],
    [b.nodes[0], { ...none, scale: { x: keys(1, 2, 3), y: keys(1, 1, 1), z: keys(1, 1, 1) } }],
  ]);
  const morphs = new Map([[a.targets[0], keys(0, 50, 100)], [a.targets[1], keys(0, 50, 100)]]);
  const animation = { name: 'c', frameRate: 30, maxFrame: 2, bones, morphs, muscles: new Map() };
  const { clip, values } = collectUnrealPose([a.mesh, b.mesh], animation, new Map(), new Set([a.targets[0]]));
  expect(clip).toMatchObject({ name: 'c', frameRate: 30, frames: 3 });
  expect(clip.tracks).toEqual([
    { part: 0, node: 1, channel: 'translation', width: 3, keys: 1 },
    { part: 0, channel: 'weights', width: 2, keys: 3 },
    { part: 1, node: 0, channel: 'scale', width: 3, keys: 3 },
  ]);
  expect(values.map((v) => [...v])).toEqual([[1, 2, 3], [0.25, 0, 0.25, 0.5, 0.25, 1], [1, 1, 1, 2, 1, 1, 3, 1, 1]]);
});

test('requests are a length, the header and the floats', () => {
  const bytes = encodePoseRequest({ id: 'あ', name: 'n', dest: 'd' }, { pose: {}, clip: null, values: [new Float32Array([1, 2]), new Float32Array([3])] });
  const view = new DataView(bytes.buffer);
  const end = 4 + view.getUint32(0, true);
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4, end)))).toEqual({ id: 'あ', name: 'n', dest: 'd', pose: {}, clip: null });
  expect([0, 4, 8].map((o) => view.getFloat32(end + o, true))).toEqual([1, 2, 3]);
});

test('sampled rotations replace the clip ones and pose the still model', () => {
  const { mesh, nodes } = model('/a');
  const turn = (z) => new Quaternion(0, 0, z, 1);
  const rotKeys = [0, 1, 2].map((frame) => ({ frame, value: turn(frame) }));
  const sampled = new Map([[nodes[1], { posKeys: [], rotKeys, scaleKeys: [] }]]);
  const bones = new Map([[nodes[1], { position: { x: keys(1, 2, 3) }, rotation: { x: keys(9, 9, 9) }, scale: {} }]]);
  const animation = { name: 'c', frameRate: 30, maxFrame: 2, bones, morphs: new Map(), muscles: new Map() };
  const moving = collectUnrealPose([mesh], animation, sampled, new Set());
  expect(moving.pose.parts[0].pose).toEqual([]);
  expect(moving.clip.tracks.map((t) => [t.node, t.channel, t.keys])).toEqual([[1, 'rotation', 3], [1, 'translation', 3]]);
  expect([...moving.values[0]]).toEqual([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 2, 1]);
  expect(collectUnrealPose([mesh], null, sampled, new Set()).pose.parts[0].pose).toEqual([[1, [0, 0, 0, 1]]]);
});
