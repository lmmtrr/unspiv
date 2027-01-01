import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { setupSwingBones } from '../src/lib/extensions/model3d/uv/swing.ts';

const limitInfo = (z) => ({ useLimit: 1, axisX: { x: 0, y: 0 }, axisY: { x: -30, y: 30 }, axisZ: { x: -z, y: z } });

const build = () => {
  const scene = new Scene(new NullEngine());
  const nodes = new Map();
  const byGo = new Map();
  const objects = [];
  const add = (id, name, parent, pos) => {
    const n = new TransformNode(name, scene);
    n.parent = parent;
    n.position = pos;
    n.rotationQuaternion = Quaternion.Identity();
    nodes.set(id, n);
    byGo.set(`go${id}`, { path_id: id });
    return n;
  };
  const head = add('1', 'Head', null, new Vector3(0, 1.5, 0));
  let parent = head;
  for (let i = 0; i < 4; i++) {
    const id = String(10 + i);
    parent = add(id, `Hair${i + 1}_S`, parent, i === 0 ? new Vector3(0, 0.1, 0) : new Vector3(0, -0.05, 0));
    objects.push({ SwingBone: { path_id: `mb${id}`, m_GameObject: { path_id: `go${id}` }, dynamicCollider: { float_A: 0.01, collisionMask: 8 }, dynamicType: 0, damping: 0.2, stiffness: 0.01, spring: 0.3, pendulum: 0.003, limitInfo: limitInfo(40) } });
  }
  objects.push({ SwingCollider: { m_GameObject: { path_id: 'go1' }, staticCollider: { type: 0, collisionMask: 8, vector3_A: { x: 0, y: 0, z: 0 }, vector3_B: { x: 0, y: 0, z: 0 }, float_A: 0.02, float_B: 0.02 } } });
  return { scene, head, nodes, system: setupSwingBones(objects, nodes, byGo) };
};

const tipOf = (nodes) => {
  const tip = nodes.get('13');
  tip.computeWorldMatrix(true);
  return tip.getAbsolutePosition().clone();
};

test('swing chain stays at rest pose when nothing moves', () => {
  const { system, nodes } = build();
  expect(system.stats).toEqual({ bones: 1, particles: 4, colliders: 1 });
  const rest = tipOf(nodes);
  system.reset();
  for (let i = 0; i < 60; i++) {
    system.update(1 / 60);
    system.initTransforms();
  }
  system.update(1 / 60);
  expect(Vector3.Distance(tipOf(nodes), rest)).toBeLessThan(1e-4);
});

test('swing chain droops after a head tilt within its angle limits', () => {
  const { system, nodes, head } = build();
  system.reset();
  head.rotationQuaternion = Quaternion.RotationAxis(new Vector3(0, 0, 1), Math.PI / 2);
  system.initTransforms();
  const rigid = tipOf(nodes);
  for (let i = 0; i < 600; i++) {
    system.update(1 / 60);
    if (i < 599) system.initTransforms();
  }
  const settled = tipOf(nodes);
  expect(Number.isFinite(settled.x + settled.y + settled.z)).toBe(true);
  expect(settled.y).toBeLessThan(rigid.y - 0.02);
  for (const id of ['10', '11', '12']) {
    const q = nodes.get(id).rotationQuaternion;
    const angle = 2 * Math.acos(Math.min(Math.abs(q.w), 1));
    expect(angle).toBeLessThanOrEqual(((Math.hypot(30, 40) + 1) * Math.PI) / 180);
  }
});

test('helper bone follows its reference bone by coefficient', () => {
  const scene = new Scene(new NullEngine());
  const leg = new TransformNode('LeftLeg', scene);
  leg.rotationQuaternion = Quaternion.RotationAxis(new Vector3(1, 0, 0), 0.3);
  const helper = new TransformNode('LeftLeg_H', scene);
  helper.parent = leg;
  helper.rotationQuaternion = Quaternion.Identity();
  const nodes = new Map([['1', leg], ['2', helper]]);
  const byGo = new Map([['go1', { path_id: '1' }], ['go2', { path_id: '2' }]]);
  const objects = [{ SwingHelper: { m_GameObject: { path_id: 'go2' }, setting: { rotationOrder: 0, coefficient: { x: 0, y: 0, z: -0.5 }, limitMin: { x: -180, y: -180, z: -180 }, limitMax: { x: 180, y: 180, z: 180 }, referenceBone: { path_id: 'go1' } } } }];
  const system = setupSwingBones(objects, nodes, byGo);
  leg.rotationQuaternion = Quaternion.RotationAxis(new Vector3(1, 0, 0), 0.3).multiply(Quaternion.RotationAxis(new Vector3(0, 0, 1), Math.PI / 3));
  system.reset();
  system.update(0);
  const expected = Quaternion.RotationAxis(new Vector3(0, 0, 1), -Math.PI / 6);
  expect(Math.abs(Quaternion.Dot(helper.rotationQuaternion, expected))).toBeGreaterThan(0.9999);
});

test('zero-length jiggle bone lags within its limits and settles back', () => {
  const scene = new Scene(new NullEngine());
  const arm = new TransformNode('Arm', scene);
  arm.rotationQuaternion = Quaternion.Identity();
  const pivot = new TransformNode('Skin1_S', scene);
  pivot.parent = arm;
  pivot.position = new Vector3(-0.12, 0, 0);
  pivot.rotationQuaternion = Quaternion.Identity();
  const flesh = new TransformNode('Skin2_S', scene);
  flesh.parent = pivot;
  flesh.rotationQuaternion = Quaternion.Identity();
  const nodes = new Map([['1', arm], ['2', pivot], ['3', flesh]]);
  const byGo = new Map([['go1', { path_id: '1' }], ['go2', { path_id: '2' }], ['go3', { path_id: '3' }]]);
  const objects = ['go2', 'go3'].map((go, i) => ({ SwingBone: { m_GameObject: { path_id: go }, dynamicType: 1, dynamicCollider: { type: 4, collisionMask: 0, float_A: 0.05 }, damping: 0.35, stiffness: 0.3, spring: 1, pendulum: 0.3, limitInfo: i === 0 ? { useLimit: 0 } : limitInfo(10) } }));
  const system = setupSwingBones(objects, nodes, byGo);
  expect(system.stats.particles).toBe(1);
  system.reset();
  const angle = () => 2 * Math.acos(Math.min(Math.abs(flesh.rotationQuaternion.w), 1));
  let peak = 0;
  for (let i = 0; i < 180; i++) {
    arm.rotationQuaternion = Quaternion.RotationAxis(new Vector3(0, 0, 1), (Math.PI / 3) * Math.min(i / 8, 1));
    system.update(1 / 60);
    peak = Math.max(peak, angle());
    if (i < 179) system.initTransforms();
  }
  expect(peak).toBeGreaterThan(0.02);
  expect(peak).toBeLessThanOrEqual(((Math.hypot(30, 10) + 1) * Math.PI) / 180);
  expect(angle()).toBeLessThan(0.01);
});

const buildOverlapping = () => {
  const { scene, head, nodes } = build();
  const node = new TransformNode('Collider', scene);
  node.parent = head;
  node.position = new Vector3(0.02, 0, 0);
  node.rotationQuaternion = Quaternion.Identity();
  nodes.set('2', node);
  const byGo = new Map([...nodes.keys()].map((id) => [`go${id}`, { path_id: id }]));
  const objects = [];
  for (let i = 0; i < 4; i++) {
    const id = String(10 + i);
    objects.push({ SwingBone: { path_id: `mb${id}`, m_GameObject: { path_id: `go${id}` }, dynamicCollider: { float_A: 0.01, collisionMask: 8 }, dynamicType: 0, damping: 0.2, stiffness: 0.01, spring: 0.3, pendulum: 0, limitInfo: limitInfo(40) } });
  }
  objects.push({ SwingCollider: { m_GameObject: { path_id: 'go2' }, staticCollider: { type: 0, collisionMask: 8, vector3_A: { x: 0, y: 0, z: 0 }, vector3_B: { x: 0, y: 0, z: 0 }, float_A: 0.03, float_B: 0.03 } } });
  return { node, nodes, system: setupSwingBones(objects, nodes, byGo) };
};

const run = (system, frames) => {
  for (let i = 0; i < frames; i++) {
    system.initTransforms();
    system.update(1 / 60);
  }
};

test('collider overlapping a chain in the rest pose does not push it away', () => {
  const { system, nodes } = buildOverlapping();
  const rest = tipOf(nodes);
  system.reset();
  run(system, 120);
  expect(Vector3.Distance(tipOf(nodes), rest)).toBeLessThan(1e-4);
});

test('collider still pushes a chain beyond its rest-pose overlap', () => {
  const { system, nodes, node } = buildOverlapping();
  system.reset();
  node.position = new Vector3(0.005, 0, 0);
  run(system, 120);
  const hair = nodes.get('12');
  hair.computeWorldMatrix(true);
  node.computeWorldMatrix(true);
  expect(Vector3.Distance(hair.getAbsolutePosition(), node.getAbsolutePosition())).toBeGreaterThan(0.019);
});

const skirt = (flare, upper) => {
  const scene = new Scene(new NullEngine());
  const nodes = new Map();
  const byGo = new Map();
  const add = (id, parent, pos) => {
    const n = new TransformNode(id, scene);
    n.parent = parent;
    n.position = pos;
    n.rotationQuaternion = Quaternion.Identity();
    nodes.set(id, n);
    byGo.set(`go${id}`, { path_id: id });
    return n;
  };
  const x = (a) => Quaternion.RotationAxis(new Vector3(1, 0, 0), a);
  const thigh = add('thigh', null, new Vector3(0, 1, 0));
  add('calf', thigh, new Vector3(0, -0.4, 0));
  const helper = add('helper', null, new Vector3(0, 1.1, 0.1));
  const first = add('s1', helper, Vector3.Zero());
  first.rotationQuaternion = x(-flare);
  const tip = add('s2', first, new Vector3(0, -0.2, 0));
  const limitInfo = { useLimit: 1, axisX: { x: -165, y: upper }, axisY: { x: 0, y: 0 }, axisZ: { x: 0, y: 0 } };
  const bone = (id) => ({ SwingBone: { path_id: `mb${id}`, m_GameObject: { path_id: `go${id}` }, dynamicCollider: { float_A: 0.01, collisionMask: 1 }, dynamicType: 0, damping: 0.5, stiffness: 0.005, spring: 0.5, pendulum: 0, limitInfo } });
  const one = { x: 1, y: 1, z: 1 };
  const objects = [bone('s1'), bone('s2'), { SwingHelper: { m_GameObject: { path_id: 'gohelper' }, setting: { rotationOrder: 0, innerCoefficient: one, outerCoefficient: one, limitMin: { x: -180, y: -180, z: -180 }, limitMax: { x: 180, y: 180, z: 180 }, referenceBone: { path_id: 'gothigh' } } } }];
  const system = setupSwingBones(objects, nodes, byGo);
  const elevation = (lift) => {
    system.initTransforms();
    thigh.rotationQuaternion = x(-lift);
    system.reset();
    for (let i = 0; i < 400; i++) {
      system.initTransforms();
      system.update(1 / 60);
    }
    tip.computeWorldMatrix(true);
    const d = tip.getAbsolutePosition().subtract(first.getAbsolutePosition());
    return (Math.asin(d.y / d.length()) * 180) / Math.PI;
  };
  return elevation;
};

test('flared skirt settles along a raised thigh instead of above it', () => {
  const elevation = skirt(Math.PI / 4, 90);
  expect(elevation(0)).toBeCloseTo(-45, 1);
  expect(elevation(Math.PI / 2)).toBeCloseTo(0, 0);
});

test('skirt never drops past its limit from the followed pose', () => {
  expect(skirt(Math.PI / 4, 20)(Math.PI / 2)).toBeCloseTo(25, 0);
  expect(skirt(Math.PI / 4, 0)(Math.PI / 2)).toBeCloseTo(45, 0);
});

test('straight skirt keeps following the thigh', () => {
  const elevation = skirt(0, 90);
  expect(elevation(Math.PI / 2)).toBeCloseTo(0, 0);
  expect(elevation(Math.PI / 4)).toBeCloseTo(-45, 0);
});
