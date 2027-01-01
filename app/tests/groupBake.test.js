import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Animation } from '@babylonjs/core/Animations/animation';
import { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { GLTF2Export } from '@babylonjs/serializers/glTF/2.0/glTFSerializer';
import { bakePhysicsForExport } from '../src/lib/extensions/model3d/uv/group_bake.ts';
import { setupVrmSprings } from '../src/lib/extensions/model3d/uv/vrm_springs.ts';

const build = (joint = {}) => {
  const scene = new Scene(new NullEngine());
  const gltf = {
    nodes: [{ children: [1] }, { children: [2] }, {}],
    extensions: { VRMC_springBone: { springs: [{ joints: [{ node: 1, stiffness: 0.5, gravityPower: 0, dragForce: 0.4, ...joint }, { node: 2 }] }] } },
  };
  const file = new TransformNode('fileRoot', scene);
  file.rotation.y = Math.PI;
  const top = new TransformNode('__root__', scene);
  top.parent = file;
  top.rotationQuaternion = Quaternion.RotationAxis(new Vector3(0, 1, 0), Math.PI);
  top.scaling.z = -1;
  const add = (name, parent, position) => {
    const node = new TransformNode(name, scene);
    node.parent = parent;
    node.position = position;
    node.rotationQuaternion = Quaternion.Identity();
    return node;
  };
  const hips = add('hips', top, new Vector3(0, 1, 0));
  const spring = add('spring', hips, new Vector3(0.1, 0, 0));
  const tip = add('tip', spring, new Vector3(0, -0.2, 0.05));
  const system = setupVrmSprings(gltf, new Map([[0, hips], [1, spring], [2, tip]]));
  const animate = () => {
    const group = new AnimationGroup('walk', scene);
    const move = new Animation('move', 'position', 60, Animation.ANIMATIONTYPE_VECTOR3);
    move.setKeys([0, 30, 60].map((frame) => ({ frame, value: new Vector3(frame === 30 ? 0.3 : 0, 1, frame === 30 ? 0.2 : 0) })));
    group.addTargetedAnimation(move, hips);
    return group;
  };
  return { scene, hips, spring, tip, system, animate };
};

const worldOf = (node) => {
  const chain = [];
  for (let n = node; n; n = n.parent) chain.unshift(n);
  chain.forEach((n) => n.computeWorldMatrix(true));
  return node.getAbsolutePosition().clone();
};

const readGlb = async (scene) => {
  const data = await GLTF2Export.GLBAsync(scene, 'out');
  const bytes = await data.glTFFiles['out.glb'].arrayBuffer();
  const view = new DataView(bytes);
  const length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
  const read = (index) => {
    const { bufferView, byteOffset = 0, count, type } = json.accessors[index];
    const size = { SCALAR: 1, VEC3: 3, VEC4: 4 }[type];
    const start = 28 + length + (json.bufferViews[bufferView].byteOffset ?? 0) + byteOffset;
    return Array.from({ length: count }, (_, i) => Array.from({ length: size }, (_, k) => view.getFloat32(start + (i * size + k) * 4, true)));
  };
  const parent = new Map(json.nodes.flatMap((n, i) => (n.children ?? []).map((c) => [c, i])));
  const tipAt = (seconds) => {
    let world = Matrix.Identity();
    for (let i = json.nodes.findIndex((n) => n.name === 'tip'); i !== undefined; i = parent.get(i)) {
      const pose = { ...json.nodes[i] };
      for (const { target, sampler } of json.animations?.[0]?.channels ?? []) {
        if (target.node !== i) continue;
        const { input, output } = json.animations[0].samplers[sampler];
        const times = read(input).map(([t]) => t);
        const values = read(output);
        const at = Math.max(1, times.findIndex((t) => t >= seconds - 1e-4));
        const share = (seconds - times[at - 1]) / (times[at] - times[at - 1]);
        pose[target.path] = values[at].map((v, k) => values[at - 1][k] + (v - values[at - 1][k]) * share);
      }
      const local = Matrix.Compose(Vector3.FromArray(pose.scale ?? [1, 1, 1]), Quaternion.FromArray(pose.rotation ?? [0, 0, 0, 1]).normalize(), Vector3.FromArray(pose.translation ?? [0, 0, 0]));
      world = world.multiply(local);
    }
    return world.getTranslation();
  };
  return { json, tipAt };
};

test('an exported clip contains the swing of the springs at the right place in the mirrored model', async () => {
  const { scene, hips, spring, tip, system, animate } = build();
  const group = animate();
  const before = [...group.targetedAnimations];
  const undo = bakePhysicsForExport([group], [system]);
  const track = group.targetedAnimations.find(({ target }) => target === spring).animation;
  const { tipAt } = await readGlb(scene);
  let swing = 0;
  for (const seconds of [0.2, 0.5, 0.8]) {
    hips.position = before[0].animation.evaluate(seconds * 60).clone();
    const rigid = worldOf(tip);
    spring.rotationQuaternion = track.evaluate(seconds * 60).clone();
    const posed = worldOf(tip);
    swing = Math.max(swing, Vector3.Distance(rigid, posed));
    spring.rotationQuaternion = Quaternion.Identity();
    const stored = tipAt(seconds);
    expect(Vector3.Distance(stored, new Vector3(-posed.x, posed.y, posed.z))).toBeLessThan(1e-3);
  }
  expect(swing).toBeGreaterThan(0.01);
  undo();
  expect(group.targetedAnimations).toEqual(before);
});

test('a looping clip is baked without a jump between its ends', () => {
  const { system, spring, animate } = build();
  const group = animate();
  bakePhysicsForExport([group], [system]);
  const keys = group.targetedAnimations.find(({ target }) => target === spring).animation.getKeys();
  expect(keys[0].frame).toBe(0);
  expect(keys[keys.length - 1].frame).toBe(60);
  expect(Math.abs(Quaternion.Dot(keys[0].value, keys[keys.length - 1].value))).toBeGreaterThan(0.9995);
});

test('without a clip the settled pose is exported and taken back afterwards', async () => {
  const { scene, spring, tip, system } = build({ stiffness: 0, gravityPower: 1, gravityDir: [1, 0, 0] });
  const rest = worldOf(tip);
  const undo = bakePhysicsForExport([], [system]);
  const settled = worldOf(tip);
  expect(Vector3.Distance(rest, settled)).toBeGreaterThan(0.1);
  const stored = (await readGlb(scene)).tipAt(0);
  expect(Vector3.Distance(stored, new Vector3(-settled.x, settled.y, settled.z))).toBeLessThan(1e-4);
  undo();
  expect(spring.rotationQuaternion.equals(Quaternion.Identity())).toBe(true);
});
