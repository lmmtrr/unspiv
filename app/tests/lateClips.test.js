import { expect, test } from 'bun:test';
import { LateClips, sourceClipPaths, unopenedClips } from '../src/lib/extensions/model3d/uv/engines/unity/worker_api';

const clip = (name) => ({ path: name, name });

test('clips that arrive before the model is shown are kept in order', async () => {
  const late = new LateClips();
  const seen = [];
  late.receive([clip('a')], false);
  late.receive([clip('b')], false);
  late.listen((clips) => seen.push(clips.map((c) => c.name)));
  late.receive([clip('c')], false);
  late.receive([], true);
  await late.done;
  expect(seen).toEqual([['a', 'b'], ['c']]);
});

test('shared clips are written to the source files only when asked for', () => {
  const clips = [{ ...clip('own'), companions: ['face'] }, { ...clip('common'), shared: true }, { path: 'model', name: 'inside', pathId: '1' }];
  expect(sourceClipPaths(clips, false)).toEqual(['own', 'face']);
  expect(sourceClipPaths(clips, true)).toEqual(['own', 'face', 'common']);
});

test('a clip file is left out only when the same file is open, not one of the same name', () => {
  const clips = ['hero/res/common', 'hero/res/body', 'hero/res/late'].map((path) => ({ path, name: 'walk' }));
  const left = unopenedClips(clips, [{ path: 'shared/res/common' }, { path: 'hero/res/body' }], [{ path: 'hero/res/late' }]);
  expect(left.map((c) => c.path)).toEqual(['hero/res/common']);
});
