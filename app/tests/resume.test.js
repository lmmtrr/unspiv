import { expect, test } from 'bun:test';
import { resume } from '../src/lib/extensions/playback/resume.js';

test('resuming continues from the chosen position', () => {
  const calls = [];
  const model = { playback: { paused: true, seekProgress: 0.4 }, renderer: { setPaused: (paused) => calls.push(['paused', paused]) } };
  resume(model);
  expect(model.playback.paused).toBe(false);
  model.renderer.resumeFromProgress = (progress) => calls.push(['from', progress]);
  resume(model);
  expect(calls).toEqual([['paused', false], ['from', 0.4]]);
});
