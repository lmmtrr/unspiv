import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const calls = [];
let pending = [];
mock.module('@tauri-apps/api/core', () => ({
  Channel: class {},
  invoke: (command, args) => {
    calls.push([command, args]);
    return new Promise((resolve) => pending.push(resolve));
  },
}));
const { blendControls, buildUnrealAnimationData, setBlendControl } = await import('../src/lib/extensions/model3d/uv/engines/unreal/animation.ts');
const { SceneManager } = await import('../src/lib/extensions/model3d/uv/scene_manager.ts');
const { state } = await import('../src/lib/extensions/model3d/uv/state.ts');
const { loopedFrame } = await import('../src/lib/extensions/model3d/uv/loop_time.ts');

const reply = (length, extra = {}) => {
  const meta = new TextEncoder().encode(JSON.stringify({ ...extra, name: 'm', num_frames: length * 30 + 1, length, bones: [], channels: [], curves: [] }));
  const out = new Uint8Array(4 + meta.length);
  new DataView(out.buffer).setUint32(0, meta.length, true);
  out.set(meta, 4);
  pending.shift()(out.buffer);
};
const settle = () => Bun.sleep(1);
const entry = (path) => ({ path, name: 'm', skeleton: null, num_frames: 31, length: 1, hasBoneTracks: true, curves: [], additive: null, envId: 1, axes: [{ name: 'a', min: -1, max: 1 }, { name: 'b', min: 10, max: 20 }] });
const clip = () => ({ name: 'm', engine: 'unreal', clipData: { UnrealAnimation: { ...entry('one'), companions: [entry('two')] } } });

beforeEach(() => {
  state.clearState();
  calls.length = 0;
  pending = [];
});
afterAll(() => mock.restore());

test('axes start at zero or the nearest edge and are set on every part', async () => {
  const item = clip();
  expect(blendControls(item).map(({ value }) => value)).toEqual([0, 10]);
  setBlendControl(item, 0, 0.5);
  expect(blendControls(item).map(({ value }) => value)).toEqual([0.5, 10]);
  const built = buildUnrealAnimationData(item.clipData, []);
  reply(1);
  await settle();
  reply(1);
  await built;
  expect(calls.map(([, { path, at }]) => [path, at])).toEqual([['one', [0.5, 10]], ['two', [0.5, 10]]]);
  expect(blendControls({ clipData: { UnrealAnimation: { ...entry('x'), axes: undefined, companions: [] } } })).toEqual([]);
});

test('moving an axis keeps the phase and only the last of several moves is loaded', async () => {
  const item = clip();
  item.clipData.UnrealAnimation.companions = [];
  state.animationClips = [item];
  const manager = new SceneManager({ isDisposed: false });
  manager.playAnimation(0);
  reply(1);
  await settle();
  state.currentAnimationData.accumulatedTime = 0.5;
  for (const value of [0.1, 0.2, 0.3]) {
    setBlendControl(item, 0, value);
    manager.refreshAnimation(0);
  }
  reply(2);
  await settle();
  expect(state.currentAnimationData.accumulatedTime).toBe(1);
  reply(3);
  await settle();
  expect(state.currentAnimationData.accumulatedTime).toBe(1.5);
  expect(calls.map(([, { at }]) => at?.[0])).toEqual([undefined, 0.1, 0.3]);
});

test('a montage offers its sections and slots and starts over when one is chosen', async () => {
  const item = clip();
  item.clipData.UnrealAnimation = { ...entry('one'), axes: undefined, companions: [], choices: [{ name: 'section', options: ['Start', 'Loop', ''] }, { name: 'slot', options: ['Upper', 'Lower'] }] };
  expect(blendControls(item).map(({ options, max, value }) => [options.length, max, value])).toEqual([[3, 2, 0], [2, 1, 0]]);
  state.animationClips = [item];
  const manager = new SceneManager({ isDisposed: false });
  manager.playAnimation(0);
  reply(2, { loop_frame: 30 });
  await settle();
  expect(state.currentAnimationData.loopFrame).toBe(30);
  state.currentAnimationData.accumulatedTime = 1.5;
  setBlendControl(item, 1, 1);
  manager.refreshAnimation(0, true);
  reply(1);
  await settle();
  expect(calls.at(-1)[1].at).toEqual([0, 1]);
  expect([state.currentAnimationData.accumulatedTime, state.currentAnimationData.loopFrame]).toEqual([0, 0]);
});

test('playback returns to the looping part instead of the beginning', () => {
  const clip = { maxFrame: 60, loopFrame: 40 };
  expect([10, 59, 60, 75, 80, 105].map((frame) => loopedFrame(frame, clip))).toEqual([10, 59, 40, 55, 40, 45]);
  expect([59, 60, 130].map((frame) => loopedFrame(frame, { maxFrame: 60 }))).toEqual([59, 0, 10]);
});
