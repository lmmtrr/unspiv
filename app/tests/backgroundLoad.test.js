import { afterEach, beforeEach, expect, jest, test } from 'bun:test';

globalThis.$state = (value) => value;
const { backgroundLoad, trackBackgroundLoad } = await import('../src/lib/workbench/services/backgroundLoad.svelte.js');
const { LateClips } = await import('../src/lib/extensions/model3d/uv/engines/unity/worker_api');

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

const shown = () => backgroundLoad.tasks.map(({ label, ratio }) => [label, ratio]);

test('a quick background load shows no bar', () => {
  const load = trackBackgroundLoad('clip');
  load.update(0.5);
  load.end();
  jest.advanceTimersByTime(1000);
  expect(shown()).toEqual([]);
});

test('loads running at the same time each have a bar until they end', () => {
  const clips = trackBackgroundLoad('clips');
  const folder = trackBackgroundLoad('folder');
  clips.update(0.4);
  jest.advanceTimersByTime(300);
  clips.update(0.2);
  expect(shown()).toEqual([['clips', 0.4], ['folder', null]]);
  clips.update(0.1, 'shared');
  expect(shown()[0]).toEqual(['shared', 0.1]);
  clips.end();
  expect(shown()).toEqual([['folder', null]]);
  folder.end();
  expect(shown()).toEqual([]);
});

test('the clip search reported before the model is shown is passed on', () => {
  const late = new LateClips();
  const seen = [];
  late.report({ shared: false, ratio: 0.3 });
  late.watch(({ ratio }) => seen.push(ratio));
  late.report({ shared: true, ratio: 0.6 });
  expect(seen).toEqual([0.3, 0.6]);
});
