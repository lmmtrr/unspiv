import { afterEach, expect, test } from 'bun:test';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { applyTwinFollowers, twinFollowerNodes } from '../src/lib/extensions/model3d/uv/twin_follow.ts';

afterEach(() => state.clearState());

function variant(scene, name, prefabVariant, bones, strips) {
  const skeleton = new Skeleton(prefabVariant, prefabVariant, scene);
  const nodes = {};
  const made = bones.map(([bone, parent, y]) => {
    const node = new TransformNode(bone, scene);
    node.parent = parent ? nodes[parent] : null;
    node.position.y = y;
    node.rotationQuaternion = Quaternion.Identity();
    nodes[bone] = node;
    const created = new Bone(bone, skeleton, parent ? skeleton.bones.find((b) => b.name === parent) : null, Matrix.Translation(0, y, 0));
    created.linkTransformNode(node);
    return bone;
  });
  const mesh = new Mesh(name, scene);
  const points = strips.flatMap(({ bone, from, to, x = 0 }) => Array.from({ length: 5 }, (_, i) => ({ bone, at: [x + (i % 2) * 0.02, from + ((to - from) * i) / 4, 0] })));
  mesh.setVerticesData('position', points.flatMap(({ at }) => at));
  mesh.setVerticesData('matricesIndices', points.flatMap(({ bone }) => [made.indexOf(bone), 0, 0, 0]));
  mesh.setVerticesData('matricesWeights', points.flatMap(() => [1, 0, 0, 0]));
  mesh.skeleton = skeleton;
  mesh.metadata = { prefabVariant };
  return { mesh, nodes };
}

function twins({ name = 'body', x = 0 } = {}) {
  const scene = new Scene(new NullEngine());
  const shown = variant(scene, 'Body', 'high', [['hips', null, 1], ['a1', 'hips', 0], ['a2', 'a1', -0.2], ['hand', 'hips', 0.5]], [{ bone: 'hips', from: 1, to: 1.3 }, { bone: 'a1', from: 0.8, to: 0.98, x }, { bone: 'a2', from: 0.6, to: 0.78, x }, { bone: 'hand', from: 1.5, to: 1.7 }]);
  const other = variant(scene, name, 'low', [['hips', null, 1], ['cloth', 'hips', 0]], [{ bone: 'hips', from: 1, to: 1.7 }, { bone: 'cloth', from: 0.6, to: 0.98 }]);
  state.createdMeshes = [shown.mesh, other.mesh];
  const driven = [shown.nodes.hips, other.nodes.hips, other.nodes.cloth];
  return { shown: shown.nodes, other: other.nodes, data: { bones: new Map(driven.map((node) => [node, {}])), muscles: new Map() } };
}

const worldOf = (node) => {
  for (let at = node, chain = []; ; at = at.parent) {
    if (at) chain.unshift(at);
    else return chain.forEach((n) => n.computeWorldMatrix(true)) ?? node.getAbsolutePosition().asArray().map((v) => Math.round(v * 1000) / 1000 + 0);
  }
};

test('bones the clip does not know follow the same place of the other variant', () => {
  const { shown, other, data } = twins();
  const quarter = Quaternion.RotationAxis(new Vector3(0, 0, 1), Math.PI / 2);
  other.cloth.rotationQuaternion = quarter.clone();
  shown.hips.position.x = other.hips.position.x = 3;
  applyTwinFollowers(data);
  expect(twinFollowerNodes(data).map((node) => node.name)).toEqual(['a1', 'a2']);
  expect(worldOf(shown.a1)).toEqual([3, 1, 0]);
  expect(worldOf(shown.a2)).toEqual([3.2, 1, 0]);
  expect(shown.hand.position.asArray()).toEqual([0, 0.5, 0]);
});

test('a pose without cloth movement keeps the rest pose', () => {
  const { shown, data } = twins();
  applyTwinFollowers(data);
  expect(worldOf(shown.a2)).toEqual([0, 0.8, 0]);
});

test('parts that differ in name or place, bones with own curves and physics bones are left alone', () => {
  expect(twinFollowerNodes(twins({ name: 'hat' }).data)).toEqual([]);
  expect(twinFollowerNodes(twins({ x: 5 }).data)).toEqual([]);
  const own = twins();
  own.data.bones.set(own.shown.a2, {});
  expect(twinFollowerNodes(own.data)).toEqual([]);
  const simulated = twins();
  state.dynamicBones = /** @type {any} */ ([{ nodes: [simulated.shown.a1, simulated.shown.a2] }]);
  expect(twinFollowerNodes(simulated.data)).toEqual([]);
});
