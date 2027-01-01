import { expect, test } from 'bun:test';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { collectUnityPose } from '../src/lib/extensions/model3d/uv/engines/unity/pose_export.ts';

const node = (pathId, parent, x) => ({
  parent,
  metadata: { source: { file: 'a', pathId }, initialPosition: new Vector3(x, 0, 0), initialRotationQuaternion: new Quaternion(0, 0, 0, 1), initialScaling: new Vector3(1, 1, 1) },
});

const mesh = (pathId, { targets = [], subs = 1, shown = subs, enabled = true, skin, ...metadata } = {}) => {
  const all = Array.from({ length: subs }, (_, i) => ({ i }));
  return {
    isEnabled: () => enabled,
    isVisible: true,
    subMeshes: all.slice(subs - shown),
    morphTargetManager: targets.length ? { numTargets: targets.length, getTarget: (i) => targets[i] } : null,
    metadata: { rendererSource: { file: 'a', pathId }, originalSubMeshes: all, subMeshTriangles: all.map(({ i }) => [[i, 0, 2]]), skin, ...metadata },
  };
};

const animation = (morphs = new Map()) => ({ name: 'clip', frameRate: 10, maxFrame: 2, bones: new Map(), muscles: new Map(), morphs });

test('nodes keep their parent and parts keep skin, weights and visible triangles', () => {
  const root = node('1', { name: 'sceneRoot' }, 1);
  const child = node('-2', root, 2);
  const target = { name: 'smile', influence: 0.5 };
  const skin = { nodes: [child, root], bindPoses: [Matrix.Identity(), Matrix.Translation(1, 2, 3)] };
  const { pose, clip } = collectUnityPose(
    [mesh('5', { targets: [target], skin }), mesh('6', { subs: 3, shown: 2 }), mesh('7', { enabled: false }), mesh('8', { isOutlineHull: true })],
    [root, child],
    null,
    new Map(),
    new Set(),
  );
  expect(clip).toBe(null);
  expect(pose.nodes.map((n) => [n.pathId, n.parent, n.translation[0]])).toEqual([['1', null, 1], ['-2', 0, 2]]);
  expect(pose.parts.map((p) => p.pathId)).toEqual(['5', '6']);
  expect(pose.parts[0]).toMatchObject({ triangles: null, weights: [['smile', 0.5]], skin: { nodes: [1, 0] } });
  expect(pose.parts[0].skin.bindPoses.slice(28, 31)).toEqual([1, 2, 3]);
  expect(pose.parts[1]).toMatchObject({ triangles: [[1, 0, 2], [2, 0, 2]], skin: null });
});

test('sampled bones become tracks and constant channels keep one key', () => {
  const root = node('1', null, 0);
  const target = { name: 'a', influence: 0 };
  const keys = (values) => values.map((value, frame) => ({ frame, value }));
  const sampled = new Map([
    [root, { posKeys: keys([0, 1, 2].map((x) => new Vector3(x, 0, 0))), rotKeys: keys([0, 0, 0].map(() => new Quaternion(0, 0, 0, 1))), scaleKeys: [] }],
    [{ name: 'outside' }, { posKeys: keys([new Vector3(9, 9, 9)]), rotKeys: [], scaleKeys: [] }],
  ]);
  const morphs = new Map([[target, [{ time: 0, frame: 0, value: 0 }, { time: 0.2, frame: 2, value: 100 }]]]);
  const { clip, values } = collectUnityPose([mesh('5', { targets: [target] })], [root], animation(morphs), sampled, new Set());
  expect(clip.tracks).toEqual([
    { node: 0, channel: 'translation', width: 3, keys: 3 },
    { node: 0, channel: 'rotation', width: 4, keys: 1 },
    { part: 0, channel: 'weights', width: 1, keys: 3 },
  ]);
  expect([...values[0]]).toEqual([0, 0, 0, 1, 0, 0, 2, 0, 0]);
  expect(values[2][2]).toBeCloseTo(1);
});

test('meshes that no renderer in the files owns are left to the scene exporter', () => {
  expect(collectUnityPose([mesh('orphan_5')], [], null, new Map(), new Set())).toBe(null);
  expect(collectUnityPose([mesh('5', { skin: { nodes: [null], bindPoses: [Matrix.Identity()] } })], [], null, new Map(), new Set())).toBe(null);
  expect(collectUnityPose([], [], null, new Map(), new Set())).toBe(null);
});

test('a still pose uses the settled bones and leaves the others at rest', () => {
  const root = node('1', null, 1);
  const tail = node('2', root, 2);
  const settled = new Map([[tail, { posKeys: [{ frame: 0, value: new Vector3(3, 0, 0) }], rotKeys: [{ frame: 0, value: new Quaternion(0, 0, 1, 0) }], scaleKeys: [] }]]);
  const { pose, clip } = collectUnityPose([mesh('5')], [root, tail], null, settled, new Set());
  expect(clip).toBe(null);
  expect(pose.nodes.map((n) => [n.translation[0], n.rotation])).toEqual([[1, [0, 0, 0, 1]], [3, [0, 0, 1, 0]]]);
});
