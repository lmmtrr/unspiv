import { afterEach, beforeEach, expect, jest, test } from 'bun:test';

globalThis.$state = (value) => value;
const { claimLoadProgress, loadProgress, releaseLoadProgress, trackLoadProgress } =
  await import('../src/lib/workbench/services/loadProgress.svelte.js');

beforeEach(() => {
  jest.useFakeTimers();
  releaseLoadProgress(loadProgress.owner);
});

afterEach(() => {
  jest.useRealTimers();
});

test('the model bar starts from zero after the folder bar', () => {
  claimLoadProgress('drop', 'folder', 0);
  loadProgress.ratio = 1;
  releaseLoadProgress('drop');
  expect(loadProgress.owner).toBe(null);
  const model = trackLoadProgress('model');
  model.update(0);
  jest.advanceTimersByTime(300);
  expect(loadProgress.owner).not.toBe(null);
  expect(loadProgress.label).toBe('model');
  expect(loadProgress.ratio).toBe(0);
  model.update(0.5, 'build');
  model.update(0.4);
  expect(loadProgress.ratio).toBe(0.5);
  expect(loadProgress.label).toBe('build');
  model.end();
  expect(loadProgress.owner).toBe(null);
});

test('a quick model shows no bar', () => {
  const model = trackLoadProgress('model');
  model.update(0.5);
  jest.advanceTimersByTime(299);
  expect(loadProgress.owner).toBe(null);
  model.end();
  jest.advanceTimersByTime(1000);
  expect(loadProgress.owner).toBe(null);
});

test('a renderer with its own tracker takes the bar from the outer one', () => {
  const outer = trackLoadProgress('outer');
  const inner = trackLoadProgress('inner');
  inner.update(0.2);
  jest.advanceTimersByTime(300);
  expect(loadProgress.label).toBe('inner');
  outer.update(0.9);
  outer.end();
  expect(loadProgress.ratio).toBe(0.2);
  inner.end();
  expect(loadProgress.owner).toBe(null);
});
