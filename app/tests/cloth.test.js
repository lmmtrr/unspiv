import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { ClothSolver, defaultParticle } from '../src/lib/extensions/model3d/uv/cloth_solver.ts';
import { createClothSystem } from '../src/lib/extensions/model3d/uv/cloth_system.ts';
import { setupMagicaBones, setupMagicaMeshes } from '../src/lib/extensions/model3d/uv/magica_cloth.ts';
import { setupUnityCloths } from '../src/lib/extensions/model3d/uv/unity_cloth.ts';

const SIZE = 5;
const STEP = 0.1;
const FAR = 3.4028235e38;

const createRig = () => {
  const scene = new Scene(new NullEngine());
  const transformNodes = new Map();
  const transformsByGo = new Map();
  const add = (id, parent, position) => {
    const node = new TransformNode(id, scene);
    node.parent = parent;
    node.position = position;
    node.rotationQuaternion = Quaternion.Identity();
    transformNodes.set(id, node);
    transformsByGo.set(`go${id}`, { path_id: id });
    return node;
  };
  return { scene, add, objects: [], meshes: [], transformNodes, transformsByGo };
};

const createSheet = (rig, { split = false, bone = null } = {}) => {
  const owner = rig.add('owner', bone, Vector3.Zero());
  const positions = [];
  const normals = [];
  const indices = [];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) positions.push(x * STEP, 0, y * STEP) && normals.push(0, 1, 0);
  for (let y = 0; y < SIZE - 1; y++) {
    for (let x = 0; x < SIZE - 1; x++) {
      const a = y * SIZE + x;
      indices.push(a, a + SIZE, a + 1, a + 1, a + SIZE, a + SIZE + 1);
    }
  }
  if (split) {
    const last = positions.length / 3;
    positions.push(...positions.slice(-3));
    normals.push(0, 1, 0);
    indices[indices.length - 1] = last;
  }
  const mesh = new Mesh('sheet', rig.scene);
  const data = new VertexData();
  Object.assign(data, { positions, normals, indices });
  data.applyToMesh(mesh, true);
  mesh.metadata = { gameObjectId: 'goowner', rendererPathId: 'renderer' };
  mesh.parent = bone ? null : owner;
  rig.meshes.push(mesh);
  return { mesh, owner };
};

const coefficients = (maxDistance = FAR, penetration = FAR) =>
  Array.from({ length: SIZE * SIZE }, (_, i) => ({ maxDistance: i < SIZE ? 0 : maxDistance, collisionSphereDistance: penetration }));

const cloth = (values = {}) => ({
  Cloth: { path_id: 'cloth', m_Enabled: 1, m_GameObject: { path_id: 'goowner' }, m_StretchingStiffness: 1, m_BendingStiffness: 0, m_Damping: 0.2, m_UseGravity: true, m_UseTethers: true, m_SolverFrequency: 120, m_WorldVelocityScale: 0.5, m_Coefficients: coefficients(), ...values },
});

const run = (system, seconds, pose = () => {}) => {
  system.reset();
  for (let i = 0; i < seconds * 60; i++) {
    system.initTransforms();
    pose(i / 60);
    system.update(1 / 60);
  }
};

const vertex = (mesh, i) => Vector3.FromArray(mesh.getVerticesData('position'), i * 3);
const LAST = SIZE * SIZE - 1;

test('a Unity cloth hangs from its fixed vertices without stretching', () => {
  const rig = createRig();
  const { mesh } = createSheet(rig);
  rig.objects.push(cloth());
  const system = createClothSystem(setupUnityCloths(rig));
  run(system, 8);
  expect(vertex(mesh, 0).asArray()).toEqual([0, 0, 0]);
  expect(vertex(mesh, LAST).y).toBeLessThan(-0.35);
  expect(vertex(mesh, LAST).y).toBeGreaterThan(-0.45);
  const normal = Vector3.FromArray(mesh.getVerticesData('normal'), LAST * 3);
  expect(Math.abs(normal.z)).toBeGreaterThan(0.9);
  system.release();
  expect(vertex(mesh, LAST).y).toBe(0);
});

test('max distance and surface penetration keep a Unity cloth near its skinned shape', () => {
  const near = createRig();
  const sheet = createSheet(near);
  near.objects.push(cloth({ m_Coefficients: coefficients(0.05) }));
  run(createClothSystem(setupUnityCloths(near)), 4);
  expect(Math.hypot(...vertex(sheet.mesh, LAST).subtractFromFloats(0.4, 0, 0.4).asArray())).toBeLessThan(0.0501);
  expect(vertex(sheet.mesh, LAST).y).toBeLessThan(-0.04);
  const held = createRig();
  const wall = createSheet(held);
  held.objects.push(cloth({ m_Coefficients: coefficients(FAR, 0.01) }));
  run(createClothSystem(setupUnityCloths(held)), 4);
  expect(vertex(wall.mesh, LAST).y).toBeCloseTo(-0.01, 3);
});

test('vertices at the same place move as one and a wrong coefficient count is refused', () => {
  const rig = createRig();
  const { mesh } = createSheet(rig, { split: true });
  rig.objects.push(cloth());
  run(createClothSystem(setupUnityCloths(rig)), 1);
  expect(vertex(mesh, LAST + 1).asArray()).toEqual(vertex(mesh, LAST).asArray());
  rig.objects[0].Cloth.m_Coefficients.pop();
  expect(setupUnityCloths(rig)).toEqual([]);
});

test('a Unity cloth rests on sphere and capsule colliders', () => {
  for (const type of ['SphereCollider', 'CapsuleCollider']) {
    const rig = createRig();
    const { mesh } = createSheet(rig);
    rig.add('ball', null, new Vector3(0.2, -0.25, 0.3));
    rig.objects.push({ [type]: { path_id: 'c', m_GameObject: { path_id: 'goball' }, m_Radius: 0.2, m_Height: 1, m_Direction: 0, m_Center: { x: 0, y: 0, z: 0 } } });
    rig.objects.push(cloth(type === 'SphereCollider' ? { m_SphereColliders: [{ first: { path_id: 'c' }, second: { path_id: '0' } }] } : { m_CapsuleColliders: [{ path_id: 'c' }] }));
    run(createClothSystem(setupUnityCloths(rig)), 4);
    const p = vertex(mesh, 3 * SIZE + 2);
    expect(Math.hypot(p.x - 0.2, p.y + 0.25, p.z - 0.3)).toBeGreaterThan(0.199);
  }
});

test('a skinned cloth follows its bone and is written back in bind space', () => {
  const rig = createRig();
  const node = rig.add('bone', null, new Vector3(1, 0, 0));
  const { mesh } = createSheet(rig, { bone: node });
  const skeleton = new Skeleton('s', 's', rig.scene);
  new Bone('b', skeleton, null, Matrix.Identity()).linkTransformNode(node);
  mesh.skeleton = skeleton;
  const count = SIZE * SIZE;
  mesh.setVerticesData('matricesIndices', new Float32Array(count * 4));
  mesh.setVerticesData('matricesWeights', Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)));
  rig.objects.push(cloth());
  node.rotationQuaternion = Quaternion.RotationAxis(new Vector3(1, 0, 0), Math.PI / 4);
  run(createClothSystem(setupUnityCloths(rig)), 6);
  const world = Vector3.TransformCoordinates(vertex(mesh, LAST), node.getWorldMatrix());
  const pinned = Vector3.TransformCoordinates(vertex(mesh, SIZE - 1), node.getWorldMatrix());
  expect(pinned.x).toBeCloseTo(1.4, 5);
  expect(world.y).toBeCloseTo(-0.4, 1);
  expect(Math.abs(world.z)).toBeLessThan(0.1);
});

const magica = (values, selection) => ({
  MagicaCloth: { path_id: 'magica', m_Enabled: 1, m_GameObject: { path_id: 'goowner' }, serializeData: { gravity: 5, gravityDirection: { x: 0, y: -1, z: 0 }, ...values }, serializeData2: { selectionData: selection } },
});
const constant = (value) => ({ value, useCurve: 0, curve: { m_Curve: [] } });

const createChain = (rig, values, count = 5) => {
  rig.add('owner', null, Vector3.Zero());
  let node = null;
  for (let i = 0; i < count; i++) node = rig.add(`j${i}`, node, i === 0 ? Vector3.Zero() : new Vector3(0.1, 0, 0));
  rig.objects.push(magica({ clothType: 1, rootBones: [{ path_id: 'j0' }], ...values }));
  return node;
};
const positionOf = (node) => {
  for (let n = node, chain = []; ; n = n.parent) {
    if (n) chain.unshift(n);
    else {
      chain.forEach((c) => c.computeWorldMatrix(true));
      return node.getAbsolutePosition().clone();
    }
  }
};

test('a MagicaCloth bone chain hangs when loose and holds its shape when stiff', () => {
  const loose = createRig();
  const tail = createChain(loose, { angleRestorationConstraint: { useAngleRestoration: 0 } });
  const system = createClothSystem(setupMagicaBones(loose));
  run(system, 8);
  expect(positionOf(tail).y).toBeLessThan(-0.38);
  expect(positionOf(tail).y).toBeGreaterThan(-0.42);
  system.initTransforms();
  expect(positionOf(tail).x).toBeCloseTo(0.4, 5);
  const stiff = createRig();
  const held = createChain(stiff, { angleRestorationConstraint: { useAngleRestoration: 1, stiffness: constant(0.9), velocityAttenuation: 0.8 } });
  run(createClothSystem(setupMagicaBones(stiff)), 8);
  expect(positionOf(held).y).toBeGreaterThan(-0.03);
});

test('the MagicaCloth angle limit stops each bone at the given angle', () => {
  const rig = createRig();
  const tail = createChain(rig, { angleRestorationConstraint: { useAngleRestoration: 0 }, angleLimitConstraint: { useAngleLimit: 1, limitAngle: constant(20) } }, 2);
  run(createClothSystem(setupMagicaBones(rig)), 6);
  const p = positionOf(tail);
  expect(Math.atan2(-p.y, p.x) * (180 / Math.PI)).toBeCloseTo(20, 0);
});

test('the angle limit does not throw particles beyond the length of their chain', () => {
  const count = 20;
  const particles = Array.from({ length: count }, (_, i) => ({ ...defaultParticle(), fixed: i === 0, parent: i - 1, angleLimit: 0.3 }));
  const solver = new ClothSolver(particles, [], { rate: 60, friction: 0, velocityAttenuation: 0, acceleration: (out) => out.setAll(0) });
  const aim = (direction) => particles.forEach((_, i) => solver.target.set([i * STEP * direction, 0, i % 2 ? 0.01 : 0], i * 3));
  aim(1);
  solver.reset();
  aim(-1);
  solver.advance(1 / 60, []);
  const farthest = Math.max(...particles.map((_, i) => Vector3.FromArray(solver.position, i * 3).length()));
  expect(farthest).toBeLessThan(count * STEP * 1.01);
});

test('MagicaCloth colliders push bones out, the plane being told by its script', () => {
  const values = { angleRestorationConstraint: { useAngleRestoration: 0 }, radius: constant(0.02), colliderCollisionConstraint: { mode: 1, friction: 0.05, colliderList: [{ path_id: 'c' }] } };
  const rig = createRig();
  const tail = createChain(rig, values);
  rig.add('floor', null, new Vector3(0, -0.1, 0));
  rig.objects.push({ MagicaCollider: { path_id: 'c', m_GameObject: { path_id: 'gofloor' }, script: 'MagicaPlaneCollider', center: { x: 0, y: 0, z: 0 }, size: { x: 0, y: 0, z: 0 } } });
  run(createClothSystem(setupMagicaBones(rig)), 6);
  expect(positionOf(tail).y).toBeCloseTo(-0.08, 2);
  const other = createRig();
  const end = createChain(other, values);
  other.add('bar', null, new Vector3(0.3, -0.12, 0));
  other.objects.push({ MagicaCollider: { path_id: 'c', m_GameObject: { path_id: 'gobar' }, center: { x: 0, y: 0, z: 0 }, size: { x: 0.1, y: 0.1, z: 1 }, direction: 2, radiusSeparation: 0, reverseDirection: 0, alignedOnCenter: 1 } });
  run(createClothSystem(setupMagicaBones(other)), 6);
  const p = positionOf(end);
  expect(Math.hypot(p.x - 0.3, p.y + 0.12)).toBeGreaterThan(0.115);
});

test('a MagicaCloth spring bone lags behind and returns within its limit', () => {
  const rig = createRig();
  const owner = rig.add('owner', null, Vector3.Zero());
  const node = rig.add('j0', owner, new Vector3(0, 1, 0));
  rig.objects.push(magica({ clothType: 10, rootBones: [{ path_id: 'j0' }], springConstraint: { springPower: 0.05, limitDistance: 0.05 } }));
  const system = createClothSystem(setupMagicaBones(rig));
  run(system, 0.5);
  owner.position.x = 0.04;
  system.initTransforms();
  system.update(1 / 60);
  const lag = owner.position.x - positionOf(node).x;
  expect(lag).toBeGreaterThan(0.01);
  expect(lag).toBeLessThan(0.0501);
  for (let i = 0; i < 300; i++) {
    system.initTransforms();
    system.update(1 / 60);
  }
  expect(positionOf(node).x).toBeCloseTo(owner.position.x, 3);
});

test('a MagicaCloth mesh moves only the vertices painted as movable', () => {
  const rig = createRig();
  const { mesh } = createSheet(rig);
  const positions = [];
  const attributes = [];
  for (let i = 0; i < SIZE * SIZE; i++) {
    positions.push({ x: (i % SIZE) * STEP, y: 0, z: Math.floor(i / SIZE) * STEP });
    attributes.push({ Value: i < SIZE * 2 ? 1 : 2 });
  }
  rig.objects.push(magica({ clothType: 0, sourceRenderers: [{ path_id: 'renderer' }], angleRestorationConstraint: { useAngleRestoration: 0 } }, { positions, attributes }));
  run(createClothSystem(setupMagicaMeshes(rig)), 6);
  expect(vertex(mesh, SIZE * 2 - 1).y).toBe(0);
  expect(vertex(mesh, LAST).y).toBeLessThan(-0.2);
});

test('a MagicaCloth keeps the meshes it drives joined while following its coarse points', () => {
  const rig = createRig();
  const { mesh, owner } = createSheet(rig);
  const second = new Mesh('second', rig.scene);
  const data = new VertexData();
  const seam = (SIZE - 1) * STEP;
  Object.assign(data, { positions: [0, 0, seam, seam, 0, seam, 0, 0, seam + 0.2, seam, 0, seam + 0.2], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 2, 1, 1, 2, 3] });
  data.applyToMesh(second, true);
  second.metadata = { gameObjectId: 'goowner', rendererPathId: 'other' };
  second.parent = owner;
  rig.meshes.push(second);
  const positions = [0, 0.2, 0.4, 0.6].flatMap((z) => [0, 0.2, 0.4].map((x) => ({ x, y: 0, z })));
  const attributes = positions.map(({ z }) => ({ Value: z === 0 ? 1 : 2 }));
  rig.objects.push(magica({ clothType: 0, sourceRenderers: [{ path_id: 'renderer' }, { path_id: 'other' }], angleRestorationConstraint: { useAngleRestoration: 0 } }, { positions, attributes }));
  const bodies = setupMagicaMeshes(rig);
  expect(bodies.length).toBe(1);
  expect(bodies[0].solver.particles.length).toBeLessThanOrEqual(positions.length);
  run(createClothSystem(bodies), 6);
  expect(vertex(mesh, 0).y).toBeCloseTo(0, 5);
  expect(vertex(second, 2).y).toBeLessThan(-0.2);
  expect(Vector3.Distance(vertex(mesh, SIZE * (SIZE - 1)), vertex(second, 0))).toBeLessThan(1e-5);
  expect(Vector3.Distance(vertex(mesh, LAST), vertex(second, 1))).toBeLessThan(1e-5);
});

test('a cloth keeps its drape when the model jumps to another place', () => {
  const rig = createRig();
  const { mesh, owner } = createSheet(rig);
  rig.objects.push(cloth({ m_WorldVelocityScale: 1 }));
  const system = createClothSystem(setupUnityCloths(rig));
  run(system, 6);
  const before = vertex(mesh, LAST);
  owner.position.x = 50;
  system.update(1 / 60);
  expect(Vector3.Distance(vertex(mesh, LAST), before)).toBeLessThan(0.05);
});

test('a steady turn of the view gives a steady lag when steps and frames do not match', () => {
  for (const rate of [90, 50]) {
    const solver = new ClothSolver([{ ...defaultParticle(), damping: 0.3, spring: 0.06 }], [], { rate, friction: 0, velocityAttenuation: 0, acceleration: (out) => out.setAll(0) });
    solver.target.set([0.2, 0, 0]);
    solver.reset();
    const turn = Quaternion.RotationAxis(new Vector3(0, 1, 0), 0.02);
    const lags = Array.from({ length: 300 }, () => {
      solver.move(turn, Vector3.Zero(), Vector3.Zero());
      solver.advance(1 / 60, []);
      return Math.hypot(solver.position[0] - 0.2, solver.position[1], solver.position[2]);
    }).slice(200);
    expect(Math.min(...lags)).toBeGreaterThan(0.005);
    expect(Math.max(...lags) - Math.min(...lags)).toBeLessThan(1e-5);
  }
});

test('the blend weight of a MagicaCloth scales the swing and keeps the bone lengths', () => {
  const tipOf = (blendWeight) => {
    const rig = createRig();
    const tip = createChain(rig, { blendWeight, angleRestorationConstraint: { useAngleRestoration: 0 } });
    run(createClothSystem(setupMagicaBones(rig)), 6);
    const lengths = [];
    for (let n = tip; n.parent; n = n.parent) lengths.push(Vector3.Distance(positionOf(n), positionOf(n.parent)));
    return { drop: -positionOf(tip).y, shortest: Math.min(...lengths) };
  };
  const [none, half, full] = [0, 0.5, 1].map(tipOf);
  expect(none.drop).toBeCloseTo(0, 5);
  expect(half.drop).toBeGreaterThan(full.drop * 0.3);
  expect(half.drop).toBeLessThan(full.drop * 0.9);
  expect(half.shortest).toBeCloseTo(0.1, 5);
});

test('the speed limits of a MagicaCloth cap a fast turn or pan and leave a slow one alone', () => {
  const swingOf = (angle, shift, use) => {
    const rig = createRig();
    rig.add('owner', null, Vector3.Zero());
    const node = rig.add('j0', null, new Vector3(0.2, 0, 0));
    const inertiaConstraint = { movementSpeedLimit: { use, value: 1 }, rotationSpeedLimit: { use, value: 360 } };
    rig.objects.push(magica({ clothType: 10, rootBones: [{ path_id: 'j0' }], springConstraint: { springPower: 0.05, limitDistance: 1 }, inertiaConstraint }));
    const system = createClothSystem(setupMagicaBones(rig));
    system.reset();
    let swing = 0;
    for (let i = 0; i < 20; i++) {
      system.initTransforms();
      system.moveParticles(Quaternion.RotationAxis(new Vector3(0, 1, 0), angle), Vector3.Zero(), new Vector3(shift, 0, 0));
      system.update(1 / 60);
      swing = Math.max(swing, Vector3.Distance(positionOf(node), new Vector3(0.2, 0, 0)));
    }
    return swing;
  };
  expect(swingOf(0.02, 0, 1)).toBeCloseTo(swingOf(0.02, 0, 0), 6);
  expect(swingOf(0, 0.01, 1)).toBeCloseTo(swingOf(0, 0.01, 0), 6);
  expect(swingOf(0.4, 0, 1)).toBeLessThan(swingOf(0.4, 0, 0) * 0.6);
  expect(swingOf(0, 0.1, 1)).toBeLessThan(swingOf(0, 0.1, 0) * 0.3);
});
