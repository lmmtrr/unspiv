import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { setupVrmSprings } from '../src/lib/extensions/model3d/uv/vrm_springs.ts';

const HEAD = 1;
const JOINT = 2;
const TIP = 3;
const PROP = 4;

const build = (extensions, { mirrored = true, prop = [0, 0, 0], tip = [0.2, 0, 0] } = {}) => {
  const scene = new Scene(new NullEngine());
  const gltf = {
    nodes: [{ children: [HEAD, PROP] }, { translation: [0, 1, 0], children: [JOINT] }, { children: [TIP] }, { translation: tip }, { translation: prop }],
    extensions,
  };
  const top = new TransformNode('top', scene);
  if (mirrored) {
    top.rotationQuaternion = Quaternion.RotationAxis(new Vector3(0, 1, 0), Math.PI);
    top.scaling.z = -1;
  }
  const nodes = new Map(gltf.nodes.map(({ translation = [0, 0, 0] }, i) => {
    const node = new TransformNode(`n${i}`, scene);
    node.position = Vector3.FromArray(translation);
    node.rotationQuaternion = Quaternion.Identity();
    return [i, node];
  }));
  nodes.get(0).parent = top;
  gltf.nodes.forEach(({ children = [] }, i) => children.forEach((c) => (nodes.get(c).parent = nodes.get(i))));
  const worldOf = (i) => {
    const chain = [];
    for (let n = nodes.get(i); n; n = n.parent) chain.unshift(n);
    chain.forEach((n) => n.computeWorldMatrix(true));
    return nodes.get(i).getAbsolutePosition().clone();
  };
  return { nodes, top, worldOf, system: setupVrmSprings(gltf, nodes) };
};

const old = (group = {}, colliderGroups = []) => ({
  VRM: { secondaryAnimation: { boneGroups: [{ bones: [JOINT], center: -1, stiffiness: 0, gravityPower: 1, gravityDir: { x: 0, y: -1, z: 0 }, dragForce: 0.4, hitRadius: 0.02, colliderGroups: colliderGroups.map((_, i) => i), ...group }], colliderGroups } },
});
const current = (joint = {}, extra = {}, spring = {}) => ({
  VRMC_springBone: { specVersion: '1.0', springs: [{ joints: [{ node: JOINT, stiffness: 0, gravityPower: 1, dragForce: 0.4, hitRadius: 0.02, ...joint }, { node: TIP }], ...spring }], ...extra },
});

const step = (system, frames) => {
  for (let i = 0; i < frames; i++) {
    system.initTransforms();
    system.update(1 / 60);
  }
};

test('VRM springs of both versions hang under gravity and return to the rest pose', () => {
  for (const mirrored of [true, false]) {
    for (const extensions of [old(), current()]) {
      const { system, worldOf } = build(extensions, { mirrored });
      system.reset();
      step(system, 600);
      const hung = worldOf(TIP).subtract(worldOf(JOINT));
      expect(hung.length()).toBeCloseTo(0.2, 5);
      expect(hung.y).toBeLessThan(-0.199);
      system.initTransforms();
      expect(worldOf(TIP).y).toBeCloseTo(1, 5);
    }
  }
});

test('stiffness holds the rest direction and wins over weak gravity', () => {
  const { system, worldOf } = build(current({ stiffness: 4, gravityPower: 0.1 }));
  system.reset();
  step(system, 600);
  expect(worldOf(TIP).y).toBeGreaterThan(0.99);
});

test('sideways gravity follows the glTF axes of a mirrored model', () => {
  const { system, nodes } = build(current({ gravityDir: [0, 0, 1] }));
  system.reset();
  step(system, 600);
  const local = new Vector3(0.2, 0, 0).rotateByQuaternionToRef(nodes.get(JOINT).rotationQuaternion, new Vector3());
  expect(local.z).toBeGreaterThan(0.199);
});

test('spheres of VRM 0.x are read with z reversed and stop the bone', () => {
  const { system, nodes, worldOf } = build(old({}, [{ node: PROP, colliders: [{ offset: { x: 0.05, y: 0.8, z: -0.03 }, radius: 0.1 }] }]));
  system.reset();
  step(system, 600);
  worldOf(PROP);
  const center = Vector3.TransformCoordinates(new Vector3(0.05, 0.8, 0.03), nodes.get(PROP).getWorldMatrix());
  expect(Vector3.Distance(worldOf(TIP), center)).toBeGreaterThan(0.115);
});

test('capsules of VRM 1.0 stop the bone', () => {
  const extra = { colliders: [{ node: PROP, shape: { capsule: { offset: [0.1, 0.85, -1], tail: [0.1, 0.85, 1], radius: 0.05 } } }], colliderGroups: [{ colliders: [0] }] };
  const { system, worldOf } = build(current({}, extra, { colliderGroups: [0] }), { mirrored: false });
  system.reset();
  step(system, 600);
  const tip = worldOf(TIP);
  expect(Math.hypot(tip.x - 0.1, tip.y - 0.85)).toBeGreaterThan(0.065);
});

test('a bone lags behind a moving model unless its centre moves along', () => {
  const lagOf = (center) => {
    const { system, nodes, worldOf } = build(current({ gravityPower: 0 }, {}, center === undefined ? {} : { center }), { mirrored: false, tip: [0, -0.2, 0] });
    system.reset();
    nodes.get(0).position.x = 0.1;
    step(system, 1);
    return worldOf(JOINT).x - worldOf(TIP).x;
  };
  expect(lagOf(undefined)).toBeGreaterThan(0.05);
  expect(lagOf(0)).toBeCloseTo(0, 5);
});

test('a leaf bone of VRM 0.x swings around a virtual tip, and models without springs have no system', () => {
  const { system, nodes } = build(old({ bones: [TIP] }));
  system.reset();
  step(system, 600);
  const tip = new Vector3(1, 0, 0).rotateByQuaternionToRef(nodes.get(TIP).rotationQuaternion, new Vector3());
  expect(tip.y).toBeLessThan(-0.99);
  expect(build({}).system).toBeNull();
});
