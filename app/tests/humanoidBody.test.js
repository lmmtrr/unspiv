import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { applyMuscles } from '../src/lib/extensions/model3d/uv/humanoid_pose.ts';
import { sampleAnimation } from '../src/lib/extensions/model3d/uv/pose_sampler.ts';

const DOWN = { x: 0, y: 0, z: -Math.SQRT1_2, w: Math.SQRT1_2 };
const BONES = [
  ['Root', -1, [0, 0, 0], -1, 0],
  ['Hips', 0, [0, 1, 0], 0, 0.3],
  ['LeftUpperLeg', 1, [-0.1, 0, 0], 1, 0.1],
  ['RightUpperLeg', 1, [0.1, 0, 0], 2, 0.1],
  ['LeftLowerLeg', 2, [0, -0.45, 0.02], 3, 0.05],
  ['RightLowerLeg', 3, [0, -0.45, 0.02], 4, 0.05],
  ['LeftFoot', 4, [0, -0.45, -0.02], 5, 0.02],
  ['RightFoot', 5, [0, -0.45, -0.02], 6, 0.02],
  ['LeftUpperArm', 1, [-0.2, 0.5, 0.05], 14, 0.13],
  ['RightUpperArm', 1, [0.2, 0.5, 0.05], 15, 0.13],
];
const ROOT_T = new Vector3(0, 0.98, 0.01);
const ROOT_Q = Quaternion.RotationAxis(new Vector3(1, 0, 0), Math.atan2(0.05, 0.5));

function build() {
  const scene = new Scene(new NullEngine());
  const nodes = {};
  for (const [name, parent, t] of BONES) {
    const node = new TransformNode(name, scene);
    node.parent = parent < 0 ? null : nodes[BONES[parent][0]];
    node.position = Vector3.FromArray(t);
    node.rotationQuaternion = Quaternion.Identity();
    node.metadata = { initialPosition: node.position.clone(), initialRotationQuaternion: Quaternion.Identity() };
    nodes[name] = node;
  }
  const indices = new Array(25).fill(-1);
  const masses = new Array(25).fill(0);
  BONES.forEach(([, , , bone, mass], i) => {
    if (bone < 0) return;
    indices[bone] = i;
    masses[bone] = mass;
  });
  const m_Node = BONES.map(([, parent], i) => ({ m_ParentId: parent, m_AxesId: i }));
  const limit = { m_Min: { x: -1, y: -1, z: -1 }, m_Max: { x: 1, y: 1, z: 1 } };
  const m_AxesArray = BONES.map(() => ({ m_PreQ: DOWN, m_PostQ: DOWN, m_Limit: limit, m_Sgn: { x: 1, y: 1, z: 1 }, m_Length: 0.1 }));
  const all = BONES.map((_, i) => i);
  const avatar = {
    m_Avatar: {
      m_AvatarSkeleton: { data: { m_ID: all, m_Node, m_AxesArray: [] } },
      m_HumanSkeletonIndexArray: all,
      m_HumanSkeletonReverseIndexArray: all,
      m_Human: {
        data: {
          m_Skeleton: { data: { m_Node, m_AxesArray } },
          m_SkeletonPose: { data: { m_X: BONES.map(([, , [x, y, z]]) => ({ t: { x, y, z }, q: { x: 0, y: 0, z: 0, w: 1 } })) } },
          m_HumanBoneIndex: indices,
          m_HumanBoneMass: masses,
          m_RootX: { t: { x: 0, y: 0.98, z: 0.01 }, q: { x: ROOT_Q.x, y: 0, z: 0, w: ROOT_Q.w } },
          m_Scale: 0.98,
        },
      },
    },
    m_TOS: BONES.map(([name], i) => ({ first: i, second: name })),
  };
  return { nodes, avatar };
}

const track = (bone, axes) => Object.entries(axes).map(([axis, value]) => ({ axis, humanBoneIndex: bone, curve: [{ time: 0, frame: 0, value }] }));
const body = (t, q = Quaternion.Identity(), more = {}) => ({ pos_x: t.x, pos_y: t.y, pos_z: t.z, quat_x: q.x, quat_y: q.y, quat_z: q.z, quat_w: q.w, ...more });
const at = (node) => {
  node.computeWorldMatrix(true);
  return node.getAbsolutePosition().asArray().map((v) => Math.round(v * 1e4) / 1e4 + 0);
};
const REST = ROOT_T.scale(1 / 0.98);

test('the stored body root gives back the rest pose', () => {
  const { nodes, avatar } = build();
  nodes.Hips.position.set(9, 9, 9);
  applyMuscles({ avatar, muscles: new Map([[nodes.Hips, track(0, body(REST))]]) }, 0);
  expect(at(nodes.Hips)).toEqual([0, 1, 0]);
  expect(at(nodes.LeftFoot)).toEqual([-0.1, 0.1, 0]);
});

test('raising a leg moves the hips so the mass center stays', () => {
  const { nodes, avatar } = build();
  const center = () => BONES.reduce((sum, [name, , , , mass]) => {
    nodes[name].computeWorldMatrix(true);
    const middle = new Vector3(0, -0.05, 0).applyRotationQuaternion(nodes[name].absoluteRotationQuaternion);
    return sum.add(nodes[name].getAbsolutePosition().add(middle).scale(mass));
  }, Vector3.Zero());
  const before = center();
  applyMuscles({ avatar, muscles: new Map([[nodes.Hips, track(0, body(REST))], [nodes.LeftUpperLeg, track(1, { y: 1 })]]) }, 0);
  expect(Vector3.Distance(nodes.Hips.position, new Vector3(0, 1, 0))).toBeGreaterThan(0.01);
  expect(Vector3.Distance(center(), before)).toBeLessThan(1e-4);
});

test('foot goals are reached only when foot IK is on', () => {
  const { nodes, avatar } = build();
  const foot = Quaternion.FromArray([DOWN.x, DOWN.y, DOWN.z, DOWN.w]);
  const wanted = new Vector3(-0.15, 0.1, 0.2);
  const goal = wanted.subtract(ROOT_T).scale(1 / 0.98);
  const goals = { goal_0: goal.x, goal_1: goal.y, goal_2: goal.z, goal_3: foot.x, goal_4: foot.y, goal_5: foot.z, goal_6: foot.w };
  const data = { avatar, frameRate: 30, maxFrame: 1, bones: new Map(), morphs: new Map(), muscles: new Map([[nodes.Hips, track(0, body(REST, undefined, goals))], [nodes.LeftUpperLeg, track(1, { x: 0 })], [nodes.LeftLowerLeg, track(3, { x: 0 })], [nodes.LeftFoot, track(5, { x: 0 })]]) };
  applyMuscles(data, 0);
  expect(at(nodes.LeftFoot)).toEqual([-0.1, 0.1, 0]);
  applyMuscles(data, 0, true);
  const sole = nodes.LeftFoot;
  sole.computeWorldMatrix(true);
  const down = new Vector3(0.1, 0, 0).applyRotationQuaternion(foot);
  expect(Vector3.Distance(sole.getAbsolutePosition().add(down), wanted)).toBeLessThan(1e-4);
  expect(at(nodes.RightFoot)).toEqual([0.1, 0.1, 0]);
  expect(sampleAnimation(data, [], null, [], false, [], true).get(nodes.LeftLowerLeg).rotKeys.length).toBe(2);
});

test('an avatar without mass data keeps the hips based placement', () => {
  const { nodes, avatar } = build();
  delete avatar.m_Avatar.m_Human.data.m_HumanBoneMass;
  applyMuscles({ avatar, muscles: new Map([[nodes.Hips, track(0, body(REST, ROOT_Q))]]) }, 0);
  expect(at(nodes.Hips)).toEqual([0, 1, 0]);
});
