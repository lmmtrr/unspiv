import { afterAll, beforeEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { interpolate } from '../src/lib/extensions/model3d/uv/animation_interpolator.ts';
import { UnityEngine } from '../src/lib/extensions/model3d/uv/engines/unity/unity_engine.ts';
import { flowOf, leavesOf, listStates, StatePlayer } from '../src/lib/extensions/model3d/uv/state_machine.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { clipKey } from '../src/lib/extensions/model3d/uv/timeline.ts';

const hadWindow = 'window' in globalThis;
globalThis.window ??= globalThis;
afterAll(() => {
  if (!hadWindow) delete globalThis.window;
});

const leaf = (pathId, more = {}) => ({ kind: 0, parameters: [null], children: [], places: [], isNormalized: false, clip: { cab: 'cab-a', pathId }, scale: 1, offset: 0, ...more });
const tree = (kind, parameters, places, more = {}) => ({ kind, parameters, children: places.map((_, i) => i + 1), places, isNormalized: false, scale: 0, offset: 0, ...more });
const exit = (to, at, duration, more = {}) => ({ to, at, duration, fixed: true, offset: 0, conditions: [], ...more });
const stateOf = (name, nodes, exits = [], more = {}) => ({ name, speed: 1, loops: false, nodes, exits, ...more });
const layerOf = (states, selectors = []) => ({ name: 'Base', states, selectors });
const float = (name, value = 0) => ({ name, value, kind: 'float' });
const bool = (name, value = 0) => ({ name, value, kind: 'bool' });
const weights = (nodes, values) => Object.fromEntries(leavesOf(stateOf('s', nodes), values).map(({ clip, weight }) => [clip.pathId, Math.round(weight * 1e4) / 1e4]));
const leaves = (count) => Array.from({ length: count }, (_, i) => leaf(String.fromCharCode(97 + i)));
const one = () => 1;
let scene;
let figure;

beforeEach(() => {
  scene = new Scene(new NullEngine());
  state.clearState();
  figure = new TransformNode('figure', scene);
  const arm = new TransformNode('arm', scene);
  arm.parent = figure;
  figure.metadata = { gameObjectId: '1' };
  arm.metadata = { gameObjectId: '2' };
  state.transformNodesByPathId.set('t1', figure);
  state.transformNodesByPathId.set('t2', arm);
});

test('a one dimensional tree mixes the two nearest motions', () => {
  const nodes = [tree(0, [0], [[0, 0], [1, 0], [3, 0]]), ...leaves(3)];
  expect(weights(nodes, [-1])).toEqual({ a: 1 });
  expect(weights(nodes, [0.25])).toEqual({ a: 0.75, b: 0.25 });
  expect(weights(nodes, [2.5])).toEqual({ b: 0.25, c: 0.75 });
  expect(weights(nodes, [9])).toEqual({ c: 1 });
});

test('every two dimensional tree plays a motion alone at its own place', () => {
  const places = [[0, 0], [0, 1], [1, 0], [0, -1], [-1, 0]];
  for (const kind of [1, 2, 3]) {
    const nodes = [tree(kind, [0, 1], places), ...leaves(5)];
    places.forEach((place, i) => expect(weights(nodes, place)).toEqual({ [String.fromCharCode(97 + i)]: 1 }));
    const mixed = weights(nodes, [0.5, 0.5]);
    expect(mixed.b).toBeCloseTo(mixed.c, 4);
    expect(mixed.b).toBeGreaterThan(0.3);
    expect(Object.values(mixed).reduce((sum, weight) => sum + weight)).toBeCloseTo(1, 3);
  }
});

test('nested and direct trees multiply their weights', () => {
  const nested = [{ ...tree(0, [0], [[0, 0], [1, 0]]), children: [1, 2] }, leaf('a'), { ...tree(0, [1], [[0, 0], [1, 0]]), children: [3, 4] }, leaf('b'), leaf('c')];
  expect(weights(nested, [0.5, 0.5])).toEqual({ a: 0.5, b: 0.25, c: 0.25 });
  const direct = (isNormalized) => [tree(4, [0, 1], [[], []], { isNormalized }), ...leaves(2)];
  expect(weights(direct(false), [0.5, 0.25])).toEqual({ a: 0.5, b: 0.25 });
  expect(weights(direct(true), [0.5, 0.25])).toEqual({ a: 0.6667, b: 0.3333 });
});

test('a state leaves for the next one and stays in its loop', () => {
  const layer = layerOf([stateOf('Start', [leaf('a')], [exit(1, 0.75, 0.25)]), stateOf('Loop', [leaf('b')], [], { loops: true })]);
  const flow = flowOf(layer, 0, [], one);
  expect(flow.segments.map(({ state: at, start, end, fadeIn, fadeOut }) => [at, start, end, fadeIn, fadeOut])).toEqual([[0, 0, 1, 0, 0.25], [1, 0.75, 2, 0.25, 0]]);
  expect([flow.duration, flow.loopFrom]).toEqual([2, 1]);
});

test('states that return to each other repeat without a seam', () => {
  const layer = layerOf([stateOf('A', [leaf('a')], [exit(1, 0.8, 0.2)]), stateOf('B', [leaf('b')], [exit(0, 0.8, 0.2)])]);
  const { segments, duration, loopFrom } = flowOf(layer, 0, [], one);
  expect(segments.map(({ state: at }) => at)).toEqual([0, 1, 0]);
  expect(loopFrom).toBeCloseTo(0.2, 6);
  expect(duration - segments[2].start).toBeCloseTo(loopFrom, 6);
});

test('conditions and selectors choose where a state goes', () => {
  const layer = layerOf(
    [stateOf('Land', [leaf('a')], [exit(30000, 0.9, 0.1)]), stateOf('Rest', [leaf('b')], [], { loops: true }), stateOf('Run', [leaf('c')], [], { loops: true })],
    [[{ to: 2, conditions: [{ mode: 3, parameter: 0, threshold: 0.5 }] }, { to: 1, conditions: [] }]],
  );
  expect(flowOf(layer, 0, [0], one).segments.map(({ state: at }) => at)).toEqual([0, 1]);
  expect(flowOf(layer, 0, [1], one).segments.map(({ state: at }) => at)).toEqual([0, 2]);
});

test('only states that a single clip cannot show are listed', () => {
  const machine = { fileIndex: 0, targets: ['1'], name: 'M', parameters: [float('speed')], layers: [layerOf([
    stateOf('Plain', [leaf('a')]),
    stateOf('Chain', [leaf('a')], [exit(0, 1, 0)]),
    stateOf('Blend', [tree(0, [0], [[0, 0], [2, 0]]), ...leaves(2)], [], { loops: true }),
  ])] };
  expect(listStates([machine]).map(({ name }) => name)).toEqual(['Chain', 'Blend']);
  expect(listStates([machine, { ...machine, name: 'N' }]).map(({ name }) => name)).toEqual(['M / Chain', 'M / Blend', 'N / Chain', 'N / Blend']);
});

test('a played state blends its clips and follows the parameters', async () => {
  const clip = (x, seconds) => ({ m_SampleRate: 10, m_AnimationClipSettings: { m_StartTime: 0, m_StopTime: seconds, m_LoopTime: true }, m_PositionCurves: [{ path: 'arm', curve: { m_Curve: [0, seconds].map((time) => ({ time, value: { x, y: 0, z: 0 }, inSlope: { x: 0, y: 0, z: 0 }, outSlope: { x: 0, y: 0, z: 0 } })) } }] });
  const clips = new Map([['a', clip(0, 1)], ['b', clip(10, 3)]].map(([id, value]) => [clipKey('cab-a', id), value]));
  const machine = { fileIndex: 0, targets: ['1'], name: 'M', parameters: [float('speed'), bool('spare')], layers: [layerOf([stateOf('Move', [tree(0, [0], [[0, 0], [2, 0]]), ...leaves(2)], [], { loops: true })])] };
  const loads = [];
  const player = new StatePlayer(machine, 0, 0, async (wanted) => (loads.push(wanted.map(({ pathId }) => pathId)), clips));
  expect(player.controls).toEqual([{ name: 'speed', min: 0, max: 2, value: 0, rest: 0, isSwitch: false }]);
  const build = () => new UnityEngine().buildAnimation({ name: 'Move', engine: 'unity', clipData: {}, player }, [], scene, state);
  const arm = state.transformNodesByPathId.get('t2');
  const xAt = (data, seconds) => interpolate(data.bones.get(arm).position.x, seconds * data.frameRate);
  const still = await build();
  expect([xAt(still, 0.5), still.maxFrame / still.frameRate, still.loopFrame]).toEqual([0, 1, 0]);
  player.set('speed', 1);
  const mixed = await build();
  expect(xAt(mixed, 0.5)).toBeCloseTo(5, 4);
  expect(mixed.maxFrame / mixed.frameRate).toBeCloseTo(2, 2);
  expect(xAt(mixed, 2)).toBeCloseTo(5, 4);
  expect(loads).toEqual([['a'], ['a', 'b']]);
});
