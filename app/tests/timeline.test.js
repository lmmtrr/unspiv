import { beforeEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { interpolate } from '../src/lib/extensions/model3d/uv/animation_interpolator.ts';
import { isCurveOn } from '../src/lib/extensions/model3d/uv/property_tracks.ts';
import { poseOfRig, ShotCamera, watchShots } from '../src/lib/extensions/model3d/uv/shot_camera.ts';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { blendCurves, buildTimelineData, clipKey, SlotTime } from '../src/lib/extensions/model3d/uv/timeline.ts';

globalThis.window ??= globalThis;
const RATE = 10;
const still = { position: [0, 0, 0], euler: [0, 0, 0] };
const instant = { duration: 0 };
const slotOf = (pathId, start, duration, more = {}) => ({ cab: 'cab-a', pathId, start, duration, clipIn: 0, timeScale: 1, mixIn: instant, mixOut: instant, before: 0, after: 0, looping: 0, removesStart: false, offset: still, ...more });
const animate = (target, clips, more = {}) => ({ kind: 'animation', target, layer: 0, offset: still, keepsSceneOffset: false, clips, ...more });
const activate = (target, ...spans) => ({ kind: 'activation', target, spans, after: 2 });
const control = (target, slots, more = {}) => ({ kind: 'control', target, slots, after: 2, ...more });
const span = (start, duration, more = {}) => ({ start, duration, clipIn: 0, timeScale: 1, switches: true, ...more });
const child = (slot, tracks, more = {}) => ({ slot, loops: false, timeline: { director: '7', frameRate: 0, duration: 2, isFixed: false, tracks, ...more } });
const curve = (points, value = (v) => v) => ({ m_Curve: points.map(([time, v], i) => {
  const near = points[i + 1] ?? points[i - 1] ?? [time + 1, v];
  const slope = value((near[1] - v) / (near[0] - time));
  return { time, value: value(v), inSlope: slope, outSlope: slope };
}) });
const alongX = (path, points) => ({ m_SampleRate: RATE, m_PositionCurves: [{ path, curve: curve(points, (x) => ({ x, y: 0, z: 0 })) }] });
const switching = (path, points) => ({ m_SampleRate: RATE, m_FloatCurves: [{ classID: 1, attribute: 'm_IsActive', path, curve: curve(points) }] });
let scene;
let nodes;

beforeEach(() => {
  scene = new Scene(new NullEngine());
  state.clearState();
  const add = (id, name, parent, activeSelf = true) => {
    const node = new TransformNode(name, scene);
    node.parent = parent;
    node.metadata = { gameObjectId: id, activeSelf };
    state.transformNodesByPathId.set(`t${id}`, node);
    return node;
  };
  const top = new TransformNode('sceneRoot', scene);
  const model = add('1', 'model', top);
  const left = add('2', 'figure', model);
  const right = add('3', 'figure', model);
  const stage = add('6', 'stage', model, false);
  nodes = { model, left, right, leftArm: add('4', 'arm', left), rightArm: add('5', 'arm', right), stage, director: add('7', 'director', stage), item: add('8', 'item', stage), spare: add('9', 'spare', model, false) };
});

const meshOn = (id) => {
  const mesh = new Mesh(`mesh${id}`, scene);
  mesh.metadata = { transformPathId: `t${id}` };
  return mesh;
};

const build = (tracks, clips = {}, meshes = [], more = {}, partner = []) =>
  buildTimelineData({ info: { fileIndex: 0, name: 'cut', parts: [{ director: '7', frameRate: RATE, duration: 4, isFixed: false, tracks }].concat(partner).map((part) => ({ ...part, ...more })) }, clips: new Map(Object.entries(clips).map(([id, clip]) => [clipKey('CAB-A', id), clip])) }, meshes, scene);
const xOf = (data, node, ...seconds) => seconds.map((s) => Math.round(interpolate(data.bones.get(node).position.x, s * RATE) * 1000) / 1000);
const shownAt = (data, mesh, ...seconds) => seconds.map((s) => data.visibility.get(mesh).curves.every((keys) => isCurveOn(keys, s * RATE)));

test('a clip only moves the nodes under its own target', () => {
  const data = build([animate('2', [slotOf('a', 0, 2)])], { a: alongX('arm', [[0, 0], [2, 4]]) });
  expect(xOf(data, nodes.leftArm, 0, 1)).toEqual([0, 2]);
  expect(data.bones.has(nodes.rightArm)).toBe(false);
  expect([data.maxFrame, data.frameRate]).toEqual([40, RATE]);
});

test('start, speed and clip-in choose the clip time, and gaps fall back to the rest pose', () => {
  nodes.leftArm.position.x = 9;
  const data = build([animate('2', [slotOf('a', 1, 1, { clipIn: 0.5, timeScale: 2 })])], { a: alongX('arm', [[0, 0], [4, 4]]) });
  expect(xOf(data, nodes.leftArm, 0.5, 1, 1.5, 2.5)).toEqual([9, 0.5, 1.5, 9]);
});

test('extrapolation holds, loops, bounces or continues after the clip', () => {
  const clip = { start: 0, length: 10, rate: 1, loops: false };
  const at = (after) => new SlotTime(slotOf('a', 1, 2, { after }), clip, -Infinity, Infinity).at(3.5);
  expect(at(0)).toBeNull();
  expect([1, 2, 3, 4].map((mode) => at(mode).frame)).toEqual([2, 0.5, 1.5, 2.5]);
});

test('a held clip gives way when the next one starts', () => {
  const clips = { a: alongX('arm', [[0, 0], [1, 1]]), b: alongX('arm', [[0, 7], [1, 8]]) };
  const data = build([animate('2', [slotOf('a', 0, 1, { after: 1 }), slotOf('b', 2, 1, { after: 1 })])], clips);
  expect(xOf(data, nodes.leftArm, 1.5, 2, 3.5)).toEqual([1, 7, 8]);
});

test('overlapping clips are cross-faded', () => {
  const clips = { a: alongX('arm', [[0, 2], [4, 2]]), b: alongX('arm', [[0, 6], [4, 6]]) };
  const data = build([animate('2', [slotOf('a', 0, 2, { mixOut: { duration: 1 } }), slotOf('b', 1, 2, { mixIn: { duration: 1 } })])], clips);
  expect(xOf(data, nodes.leftArm, 0.5, 1, 1.5, 2.5)).toEqual([2, 2, 4, 6]);
});

test('a later layer replaces only what it animates, by its weight', () => {
  const clips = { a: alongX('arm', [[0, 2], [4, 2]]), b: alongX('arm', [[0, 6], [4, 6]]), c: alongX('', [[0, 5], [4, 5]]) };
  const data = build([animate('2', [slotOf('a', 0, 4)]), animate('2', [slotOf('b', 1, 2, { mixIn: { duration: 1 } })], { layer: 1 }), animate('2', [slotOf('c', 0, 4)], { layer: 1 })], clips);
  expect(xOf(data, nodes.leftArm, 0, 1.5, 2.5, 3.5)).toEqual([2, 4, 6, 2]);
  expect(xOf(data, nodes.left, 1)).toEqual([5]);
});

test('rotations take the short way and stay normalised', () => {
  const half = Math.SQRT1_2;
  const time = { at: () => ({ weight: 0.5, frame: 0 }) };
  const curves = blendCurves([[{ time, read: () => [0, 0, 0, 1] }, { time, read: () => [0, -half, 0, -half] }]], [0, 0, 0, 1], RATE, true);
  const [x, y, z, w] = curves.map((keys) => interpolate(keys, 0));
  expect(Math.hypot(x, y, z, w)).toBeCloseTo(1);
  expect(2 * Math.atan2(y, w)).toBeCloseTo(Math.PI / 4);
});

test('the root starts from the clip offset when its own start is removed', () => {
  const offset = { position: [10, 0, 0], euler: [0, 90, 0] };
  const clip = { a: alongX('', [[0, 3], [2, 5]]) };
  const [removed, kept] = [true, false].map((removesStart) => build([animate('2', [slotOf('a', 0, 2, { removesStart, offset })])], clip));
  const at = (data, seconds) => ['x', 'y', 'z'].map((axis) => Math.round(interpolate(data.bones.get(nodes.left).position[axis], seconds * RATE) * 100) / 100 + 0);
  expect(at(removed, 0)).toEqual([10, 0, 0]);
  expect(at(removed, 1)).toEqual([10, 0, -1]);
  expect(at(kept, 0)).toEqual([10, 0, -3]);
});

test('an endless recorded clip sets the length unless the timeline is fixed', () => {
  const track = animate('2', [slotOf('a', 0, null)]);
  const clip = { a: alongX('arm', [[0, 0], [6, 6]]) };
  expect(build([track], clip).maxFrame).toBe(60);
  expect(build([track], clip, [], { isFixed: true, duration: 2 }).maxFrame).toBe(20);
});

test('activation shows an object only during its spans, up to the very last frame', () => {
  const [item, spare] = [meshOn('8'), meshOn('9')];
  const data = build([activate('8', [1, 2]), activate('9', [3, 4])], {}, [item, spare]);
  expect(shownAt(data, item, 0, 1, 1.9, 2)).toEqual([false, true, true, false]);
  expect(shownAt(data, spare, 2.9, 3, 4)).toEqual([false, true, true]);
});

test('objects next to the director are shown with it, other inactive ones stay hidden', () => {
  const [item, spare, arm] = [meshOn('8'), meshOn('9'), meshOn('4')];
  const data = build([], {}, [item, spare, arm]);
  expect(data.visibility.get(item)).toEqual({ curves: [] });
  expect([spare, arm].map((mesh) => data.visibility.has(mesh))).toEqual([false, false]);
});

test('switches keyed in a clip follow the timeline clock', () => {
  const arm = meshOn('4');
  const data = build([animate('2', [slotOf('a', 1, 2)])], { a: switching('arm', [[0, 0], [2, 0]]) }, [arm]);
  expect(shownAt(data, arm, 0.5, 1.5, 3.5)).toEqual([true, false, true]);
});

test('missing clips are skipped', () => {
  const data = build([animate('2', [slotOf('none', 0, 1)]), animate('404', [slotOf('a', 0, 1)])], { a: alongX('arm', [[0, 1], [1, 1]]) });
  expect([data.bones.size, data.maxFrame]).toEqual([0, 40]);
});

test('timelines that play together share one clock, and the shorter one keeps its last state', () => {
  const [item, spare] = [meshOn('8'), meshOn('9')];
  const clips = { a: alongX('arm', [[0, 0], [4, 4]]), b: alongX('arm', [[0, 5], [2, 7]]) };
  const partner = { director: '7', frameRate: 0, duration: 2, isFixed: false, tracks: [animate('3', [slotOf('b', 0, 2)]), activate('9', [1, 2]), activate('8', [0, 1])] };
  const data = build([animate('2', [slotOf('a', 0, 4)])], clips, [item, spare], {}, partner);
  expect([data.maxFrame, data.frameRate]).toEqual([40, RATE]);
  expect(xOf(data, nodes.leftArm, 1, 3)).toEqual([1, 3]);
  expect(xOf(data, nodes.rightArm, 1, 3)).toEqual([6, 7]);
  expect(shownAt(data, spare, 0, 1.5, 3)).toEqual([false, true, true]);
  expect(shownAt(data, item, 0.5, 1.5, 3)).toEqual([true, false, false]);
});

test('a child timeline runs on the clock of its control clip and keeps its last pose', () => {
  const clips = { a: alongX('arm', [[0, 0], [2, 2]]) };
  const children = [child(span(1, 1, { clipIn: 0.5, timeScale: 1.5 }), [animate('2', [slotOf('a', 0, 2)])])];
  expect(xOf(build([], clips, [], { children }), nodes.leftArm, 0.5, 1, 1.5, 3)).toEqual([0, 0.5, 1.25, 2]);
  children[0].loops = true;
  children[0].slot = span(0, 4);
  expect(xOf(build([], clips, [], { children }), nodes.leftArm, 1, 3)).toEqual([1, 1]);
});

test('the parent wins over a finished child but not over a running one', () => {
  const clips = { a: alongX('arm', [[0, 1], [4, 1]]), b: alongX('arm', [[0, 5], [2, 5]]) };
  const children = [child(span(1, 1), [animate('2', [slotOf('b', 0, 2)])])];
  expect(xOf(build([animate('2', [slotOf('a', 0, 4)])], clips, [], { children }), nodes.leftArm, 0.5, 1.5, 2.5)).toEqual([1, 5, 1]);
});

test('timelines can be nested more than once', () => {
  const clips = { a: alongX('arm', [[0, 0], [2, 2]]) };
  const inner = child(span(0.5, 1), [animate('2', [slotOf('a', 0, 2)])]);
  const data = build([], clips, [], { children: [child(span(1, 2), [], { children: [inner] })] });
  expect(xOf(data, nodes.leftArm, 1.4, 2, 3.5)).toEqual([0, 0.5, 1]);
});

test('a control clip shows its target only while it plays', () => {
  const spare = meshOn('9');
  const data = build([control('9', [span(1, 1), span(3, 0.5)])], {}, [spare]);
  expect(shownAt(data, spare, 0.5, 1.5, 2.5, 3.2, 3.8)).toEqual([false, true, false, true, false]);
  expect(build([control('9', [span(1, 1, { switches: false })])], {}, [spare]).visibility.has(spare)).toBe(false);
});

test('objects switched by a finished child end in the state it asks for', () => {
  const spare = meshOn('9');
  const after = (state) => shownAt(build([], {}, [spare], { children: [child(span(1, 1), [{ ...activate('9', [0.5, 2]), after: state }])] }), spare, 0.5, 1.2, 1.8, 3);
  expect(after(0)).toEqual([false, false, true, true]);
  expect(after(1)).toEqual([false, false, true, false]);
  expect(after(2)).toEqual([false, false, true, false]);
  expect(after(3)).toEqual([false, false, true, true]);
});

const filming = (...shots) => ({ kind: 'camera', shots: shots.map(([camera, start, duration, more]) => ({ camera, start, duration, mixIn: instant, fov: 40, roll: 0, near: 0.1, far: 100, ...more })) });

test('the camera cuts between shots and is free in the gaps', () => {
  nodes.leftArm.position.set(1, 2, 3);
  nodes.rightArm.position.set(5, 0, 0);
  const { camera } = build([filming(['4', 0, 1], ['5', 1, 1, { fov: 20 }], ['4', 3, 1])]);
  const at = (seconds) => camera(seconds) && [...camera(seconds).position.asArray(), camera(seconds).fov];
  expect([0, 0.9, 1, 2.5, 4].map(at)).toEqual([[1, 2, 3, 40], [1, 2, 3, 40], [5, 0, 0, 20], null, [1, 2, 3, 40]]);
});

test('overlapping shots are blended', () => {
  nodes.rightArm.position.set(4, 0, 0);
  const { camera } = build([filming(['4', 0, 2], ['5', 1, 2, { fov: 20, mixIn: { duration: 1 } }])]);
  expect([camera(1.5).position.x, camera(1.5).fov]).toEqual([2, 30]);
});

test('a keyed lens replaces the resting one', () => {
  const zoom = { m_SampleRate: RATE, m_FloatCurves: [{ classID: 114, attribute: 'm_Lens.FieldOfView', path: 'arm', curve: curve([[0, 10], [2, 30]]) }] };
  const { camera } = build([animate('2', [slotOf('a', 1, 2)]), filming(['4', 0, 4])], { a: zoom });
  expect([0.5, 2].map((s) => Math.round(camera(s).fov * 100) / 100)).toEqual([40, 20]);
});

test('a child timeline films only while it runs', () => {
  const { camera } = build([], {}, [], { children: [child(span(1, 1), [filming(['4', 0, 2])])] });
  expect([0.5, 1.5, 2.5].map((s) => camera(s) !== null)).toEqual([false, true, false]);
});

test('the shot is used only while drawing, and looks along the node', () => {
  const viewer = new FreeCamera('viewer', new Vector3(0, 0, -9), scene);
  scene.activeCamera = viewer;
  nodes.leftArm.position.set(1, 2, 3);
  nodes.leftArm.rotation.y = Math.PI / 2;
  const clip = { maxFrame: 10, frameRate: 10, accumulatedTime: 0, camera: () => poseOfRig({ node: nodes.leftArm }, { fov: 90, roll: 0, near: 0.1, far: 50 }, 1) };
  let isEnabled = true;
  let margin = 1;
  watchShots(scene, { isEnabled: () => isEnabled, clip: () => clip, margin: () => margin });
  const seen = [];
  scene.onBeforeRenderObservable.add(() => {
    const { name, fov, globalPosition } = scene.activeCamera;
    seen.push([name, Math.round(fov * 1000) / 1000, ...globalPosition.asArray().map((v) => Math.round(v) + 0), ...scene.activeCamera.getDirection(Vector3.Forward()).asArray().map((v) => Math.round(v) + 0)]);
  });
  scene.render();
  margin = 2;
  scene.render();
  isEnabled = false;
  scene.render();
  expect(seen).toEqual([['shotCamera', 1.571, 1, 2, 3, 1, 0, 0], ['shotCamera', 2.214, 1, 2, 3, 1, 0, 0], ['viewer', 0.8, 0, 0, -9, 0, 0, 1]]);
  expect(scene.activeCamera).toBe(viewer);
});

const LENS = { fov: 40, roll: 0, near: 0.1, far: 100 };
const place = (node, position, [x, y, z] = [0, 0, 0]) => {
  node.position.fromArray(position);
  node.rotation.set((x * Math.PI) / 180, (y * Math.PI) / 180, (z * Math.PI) / 180);
};
const rounded = (vector) => vector.asArray().map((v) => Math.round(v * 1000) / 1000 + 0);

test('a following camera keeps its offset in the frame of its binding mode', () => {
  const at = (binding, turn) => {
    place(nodes.right, [10, 0, 0], turn);
    return rounded(poseOfRig({ node: nodes.leftArm, follow: { node: nodes.right, offset: [0, 1, 5], binding } }, LENS, 1).position);
  };
  expect(at(4, [0, 90, 0])).toEqual([10, 1, 5]);
  expect([1, 2, 3].map((mode) => at(mode, [0, 90, 0]))).toEqual([[15, 1, 0], [15, 1, 0], [15, 1, 0]]);
  expect([1, 2].map((mode) => at(mode, [0, 0, 90]))).toEqual([[10, 1, 5], [10, 1, 5]]);
  expect(at(3, [0, 0, 90])).toEqual([9, 0, 5]);
  expect(at(1, [30, 0, 0])).toEqual([10, 1, 5]);
});

test('an aiming camera puts its target at the asked place of the screen, without rolling', () => {
  place(nodes.right, [3, 1, 6], [0, 90, 0]);
  const aspect = 16 / 9;
  const camera = new ShotCamera(scene);
  const screenOf = (from, screen, offset) => {
    place(nodes.leftArm, from, [10, 20, 30]);
    camera.take(poseOfRig({ node: nodes.leftArm, aim: { node: nodes.right, offset, screen } }, LENS, aspect), 1);
    const target = nodes.right.position.add(new Vector3(offset[2], offset[1], -offset[0]));
    const seen = Vector3.TransformCoordinates(target, camera.getViewMatrix());
    const height = Math.tan((LENS.fov * Math.PI) / 360) * seen.z;
    expect(seen.z).toBeGreaterThan(0);
    expect(camera.getDirection(Vector3.Right()).y).toBeCloseTo(0, 5);
    return [seen.x / (height * aspect) / 2 + 0.5, 0.5 - seen.y / height / 2].map((v) => Math.round(v * 1000) / 1000);
  };
  expect(screenOf([0, 0, 0], [0.5, 0.5], [0, 0, 0])).toEqual([0.5, 0.5]);
  expect(screenOf([0, 4, 9], [0.3, 0.7], [0, 0, 0])).toEqual([0.3, 0.7]);
  expect(screenOf([-5, 2, 1], [0.5, 0.25], [1, 2, 0.5])).toEqual([0.5, 0.25]);
});

test('a following shot moves with the clip that moves its target', () => {
  const clips = { a: alongX('arm', [[0, 0], [4, 4]]) };
  const links = { follow: { target: '4', offset: [0, 0, -5], binding: 4 }, aim: { target: '4', offset: [0, 0, 0], screen: [0.5, 0.5] } };
  const { camera, bones } = build([animate('2', [slotOf('a', 0, 4)]), filming(['8', 0, 4, links])], clips);
  nodes.leftArm.position.x = interpolate(bones.get(nodes.leftArm).position.x, 2 * RATE);
  expect(rounded(camera(2, 1).position)).toEqual([2, 0, -5]);
  expect(rounded(Vector3.Forward().applyRotationQuaternion(camera(2, 1).rotation))).toEqual([0, 0, 1]);
});
