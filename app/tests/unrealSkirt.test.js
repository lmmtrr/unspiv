import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { buildUnrealMeshes } from '../src/lib/extensions/model3d/uv/engines/unreal/scene.ts';
import { unrealLoadedFile } from '../src/lib/extensions/model3d/uv/engines/unreal/loader.ts';
import { buildUnrealSpringBones } from '../src/lib/extensions/model3d/uv/engines/unreal/physics.ts';
import { createSpringBoneSystem } from '../src/lib/extensions/model3d/uv/physics_system.ts';

const RADIUS = 0.05;
const STEP = 1 / 60 + 1e-9;

const ring = (bone, top, bottom) => {
  const out = [];
  for (let level = 1; level < 10; level++) {
    for (let side = 0; side < 8; side++) {
      const angle = (side / 8) * Math.PI * 2;
      out.push({ bone, at: [Math.cos(angle) * RADIUS, top + ((bottom - top) * level) / 10, Math.sin(angle) * RADIUS] });
    }
  }
  return out;
};

const figure = () => {
  const bone = (name, parent, translation) => ({ name, parent, translation, rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
  const bones = [
    bone('pelvis', -1, [0, 1, 0]),
    bone('thigh_l', 0, [0, 0, 0]),
    bone('calf_l', 1, [0, -0.4, 0]),
    bone('foot_l', 2, [0, -0.4, 0]),
    bone('skirt_01', 0, [0, 0.08, 0.08]),
    bone('skirt_02', 4, [0, -0.12, 0.01]),
    bone('skirt_strap_01', 5, [0.05, 0, 0]),
    bone('skirt_03', 5, [0, -0.12, 0.01]),
  ];
  const vertices = [...ring(1, 1, 0.6), ...ring(2, 0.6, 0.2)];
  const count = vertices.length;
  const mesh = /** @type {any} */ ({
    id: 'ue:f', isStatic: false, name: 'figure', path: 'figure', version: '', skeleton: null, sockets: [], physicsBones: [], bones,
    materials: [{ slot_name: 'm', material: null, info: null, baseColor: null }],
    sections: [{ material_index: 0, first_index: 0, index_count: 3 }],
    positions: new Float32Array(vertices.flatMap((v) => v.at)),
    normals: new Float32Array(count * 3).fill(0.577),
    uvs: new Float32Array(count * 2),
    indices: new Uint32Array([0, 1, 2]),
    skinIndices: new Uint32Array(vertices.flatMap((v) => [v.bone, 0, 0, 0])),
    skinWeights: new Float32Array(vertices.flatMap(() => [1, 0, 0, 0])),
    morphNames: [], morphCounts: [], morphData: new Float32Array(),
  });
  const engine = new NullEngine();
  const file = unrealLoadedFile({ envId: 1, meshes: [mesh], sockets: [], textures: [], animations: [], errors: [], needsMappings: false }, 'n', 'unreal');
  const meshes = buildUnrealMeshes(new Scene(engine), [file]);
  const nodes = Object.fromEntries(meshes[0].skeleton.bones.map((b) => [b.name, b.getTransformNode()]));
  return { engine, nodes, entries: buildUnrealSpringBones(meshes) };
};

const run = (system, frames, pose) => {
  for (let i = 0; i < frames; i++) {
    system.initTransforms();
    pose(i);
    system.update(STEP);
  }
};

test('a skirt rests on a raised thigh instead of hanging through it', () => {
  const { engine, nodes, entries } = figure();
  const system = createSpringBoneSystem(entries);
  system.reset();
  run(system, 180, (i) => nodes.thigh_l.rotationQuaternion.copyFrom(Quaternion.RotationAxis(Vector3.Right(), (-Math.PI / 2) * Math.min(1, i / 30))));
  const tip = entries.find((e) => e.node === nodes.skirt_02).currTipPos;
  const knee = nodes.calf_l.getAbsolutePosition();
  expect(knee.z).toBeCloseTo(0.4, 3);
  expect(tip.y).toBeGreaterThan(1 + RADIUS - 0.002);
  engine.dispose();
});

test('the skirt keeps its shape while the legs are straight', () => {
  const { engine, nodes, entries } = figure();
  const before = nodes.skirt_03.getAbsolutePosition().clone();
  entries.forEach((entry) => entry.springForce.setAll(0));
  const system = createSpringBoneSystem(entries);
  system.reset();
  run(system, 60, () => {});
  nodes.skirt_03.computeWorldMatrix(true);
  expect(Vector3.Distance(nodes.skirt_03.getAbsolutePosition(), before)).toBeLessThan(1e-4);
  engine.dispose();
});

test('springs swing around the pose of the clip and keep it between frames', () => {
  const { engine, nodes, entries } = figure();
  entries.forEach((entry) => entry.springForce.setAll(0));
  const system = createSpringBoneSystem(entries);
  const lifted = Quaternion.RotationAxis(Vector3.Right(), -0.6);
  system.reset();
  run(system, 240, () => nodes.skirt_01.rotationQuaternion.copyFrom(lifted));
  expect(Math.abs(Quaternion.Dot(nodes.skirt_01.rotationQuaternion, lifted))).toBeGreaterThan(0.9999);
  run(system, 5, () => {});
  expect(Math.abs(Quaternion.Dot(nodes.skirt_01.rotationQuaternion, lifted))).toBeGreaterThan(0.9999);
  engine.dispose();
});
