import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { createDynamicBoneObservers } from '../src/lib/extensions/model3d/uv/dynamic_bone.ts';
import { createSpringBoneSystem, setupSpringBones } from '../src/lib/extensions/model3d/uv/physics_system.ts';
import { setupSpringManagers } from '../src/lib/extensions/model3d/uv/spring_manager.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const DEG = Math.PI / 180;

const build = ({ bone = {}, manager = {}, colliders = [] } = {}) => {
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
  const root = add('root', null, Vector3.Zero());
  const head = add('head', root, new Vector3(0, 1.5, 0));
  const joint = add('joint', head, Vector3.Zero());
  add('tip', joint, new Vector3(-0.2, 0, 0));
  const objects = [
    { SpringManager: { path_id: 'm', m_GameObject: { path_id: 'goroot' }, simulationFrameRate: 60, dynamicRatio: 0.5, gravity: { x: 0, y: -10, z: 0 }, friction: 1, bounce: 0, enableAngleLimits: 1, enableCollision: 1, collideWithGround: 1, groundHeight: 0, springBones: [{ path_id: 'b' }], ...manager } },
    { SpringBone: { path_id: 'b', m_Enabled: 1, m_GameObject: { path_id: 'gojoint' }, stiffnessForce: 0.01, dragForce: 0.4, springForce: { x: 0, y: 0, z: 0 }, angularStiffness: 100, pivotNode: { path_id: 'head' }, radius: 0.01, capsuleColliders: [], sphereColliders: [], panelColliders: [], yAngleLimits: { active: 0 }, zAngleLimits: { active: 0 }, ...bone } },
  ];
  for (const { pos, type, ...data } of colliders) {
    add(data.path_id, root, pos);
    objects.push({ [type]: { m_Enabled: 1, m_GameObject: { path_id: `go${data.path_id}` }, ...data } });
  }
  return { objects, nodes, byGo, head, joint, system: setupSpringManagers(objects, nodes, byGo) };
};

const run = (system, frames) => {
  system.reset();
  for (let i = 0; i < frames; i++) {
    if (i > 0) system.initTransforms();
    system.update(1 / 60);
  }
};

const directionOf = ({ nodes }) => {
  for (const id of ['root', 'head', 'joint', 'tip']) nodes.get(id).computeWorldMatrix(true);
  return nodes.get('tip').getAbsolutePosition().subtract(nodes.get('joint').getAbsolutePosition()).normalize();
};

test('a soft spring bone hangs down under gravity', () => {
  const rig = build();
  run(rig.system, 900);
  expect(directionOf(rig).y).toBeLessThan(-0.99);
});

test('a stiff spring bone stays near its rest pose', () => {
  const rig = build({ bone: { stiffnessForce: 1000 } });
  run(rig.system, 300);
  expect(directionOf(rig).x).toBeLessThan(-0.99);
});

test('y angle limits stop the swing along the up axis of the pivot', () => {
  const rig = build({ bone: { yAngleLimits: { active: 1, min: -30, max: 20 } } });
  run(rig.system, 900);
  expect(Math.asin(-directionOf(rig).y) / DEG).toBeCloseTo(20, 1);
});

test('z angle limits stop the swing along the forward axis of the pivot', () => {
  const rig = build({ manager: { gravity: { x: 0, y: 0, z: 10 } }, bone: { zAngleLimits: { active: 1, min: -40, max: 5 } } });
  run(rig.system, 900);
  expect(Math.asin(directionOf(rig).z) / DEG).toBeCloseTo(40, 1);
});

test('self axes measure the limits from the rest pose instead of the pivot', () => {
  const rig = build({ bone: { useSelfAxes: 1, yAngleLimits: { active: 1, min: -10, max: 10 } } });
  const turned = Quaternion.RotationAxis(new Vector3(0, 0, 1), 30 * DEG);
  rig.joint.rotationQuaternion.copyFrom(turned);
  const system = setupSpringManagers(rig.objects, rig.nodes, rig.byGo);
  run(system, 900);
  expect(Math.asin(-directionOf(rig).y) / DEG).toBeCloseTo(40, 1);
});

test('the tip is pushed out of sphere and capsule colliders', () => {
  for (const type of ['SpringSphereCollider', 'SpringCapsuleCollider']) {
    const pos = new Vector3(-0.05, 1.3, 0);
    const key = type === 'SpringSphereCollider' ? 'sphereColliders' : 'capsuleColliders';
    const rig = build({ bone: { [key]: [{ path_id: 'c' }] }, colliders: [{ type, path_id: 'c', pos, radius: 0.08, height: 0.02 }] });
    run(rig.system, 900);
    const tip = directionOf(rig).scale(0.2).addInPlace(new Vector3(0, 1.5, 0));
    expect(Vector3.Distance(tip, pos)).toBeGreaterThan(0.085);
  }
});

test('animated bones blend with the clip by the dynamic ratio', () => {
  const rig = build({ bone: { stiffnessForce: 1000 }, manager: { gravity: { x: 0, y: 0, z: 0 } } });
  const posed = Quaternion.RotationAxis(new Vector3(0, 0, 1), 60 * DEG);
  rig.system.reset();
  for (let i = 0; i < 600; i++) {
    rig.joint.rotationQuaternion.copyFrom(posed);
    rig.system.update(1 / 60);
  }
  const angle = 2 * Math.acos(Math.min(Math.abs(rig.joint.rotationQuaternion.w), 1));
  expect(angle / DEG).toBeCloseTo(30, 0);
});

test('spring bones with a manager are not simulated twice', () => {
  const { objects, nodes, byGo } = build();
  expect(setupSpringBones(objects, nodes, new Map(), byGo)).toEqual([]);
});

test('the physics setting drives the generic spring bones', () => {
  const scene = new Scene(new NullEngine());
  const node = new TransformNode('joint', scene);
  node.rotationQuaternion = Quaternion.Identity();
  const tip = new Vector3(1, 0, 0);
  const entry = { type: 'SpringBone', node, targetBones: [], boneAxis: tip.clone(), springLength: 1, initialLocalRotation: Quaternion.Identity(), initialLocalScaling: Vector3.One(), currTipPos: tip.clone(), prevTipPos: tip.clone(), stiffnessForce: 1, dragForce: 0.4, springForce: new Vector3(0, -50, 0), depth: 0 };
  createDynamicBoneObservers(scene, [createSpringBoneSystem([entry])], () => state.dynamicBonesEnabled);
  const realNow = performance.now;
  let now = realNow.call(performance);
  performance.now = () => now;
  const frames = () => {
    for (let i = 0; i < 30; i++) {
      now += 20;
      scene.onBeforeRenderObservable.notifyObservers(scene);
    }
  };
  const previous = state.dynamicBonesEnabled;
  try {
    state.dynamicBonesEnabled = false;
    frames();
    expect(node.rotationQuaternion.w).toBe(1);
    state.dynamicBonesEnabled = true;
    frames();
    expect(node.rotationQuaternion.w).toBeLessThan(0.99);
  } finally {
    state.dynamicBonesEnabled = previous;
    performance.now = realNow;
  }
});

test('generic spring chains settle from the root down whatever their order', () => {
  const scene = new Scene(new NullEngine());
  const add = (name, parent, x) => {
    const n = new TransformNode(name, scene);
    n.parent = parent;
    n.position.x = x;
    n.rotationQuaternion = Quaternion.Identity();
    return n;
  };
  const root = add('root', null, 0);
  const first = add('first', root, 0);
  const second = add('second', add('between', first, 1), 0);
  const entry = (node) => ({ type: 'SpringBone', node, targetBones: [], boneAxis: new Vector3(1, 0, 0), springLength: 1, initialLocalRotation: Quaternion.Identity(), initialLocalScaling: Vector3.One(), currTipPos: Vector3.Zero(), prevTipPos: Vector3.Zero(), stiffnessForce: 100, dragForce: 0.4, springForce: Vector3.Zero(), depth: 0 });
  const system = createSpringBoneSystem([entry(second), entry(first)]);
  system.reset();
  root.rotationQuaternion = Quaternion.RotationAxis(new Vector3(0, 0, 1), 1);
  system.update(1 / 60);
  expect(first.rotationQuaternion.z).toBeLessThan(-0.1);
  const lagging = first.rotationQuaternion.clone();
  system.initTransforms();
  expect(first.rotationQuaternion.z).toBe(0);
  system.update(0);
  expect(Quaternion.Dot(first.rotationQuaternion, lagging)).toBeCloseTo(1, 6);
  for (let i = 0; i < 600; i++) {
    system.initTransforms();
    system.update(1 / 60);
  }
  expect(first.rotationQuaternion.z).toBeCloseTo(0, 3);
  expect(second.rotationQuaternion.z).toBeCloseTo(0, 3);
  expect(new Set(system.nodes)).toEqual(new Set([first, second]));
  expect(createSpringBoneSystem([])).toBe(null);
});
