import { expect, test } from 'bun:test';
import { frameIndex } from '../src/lib/extensions/asset-view/FrameClip.ts';

test('exporting visits every frame of a clip once', () => {
  for (const fps of [24, 25, 30, 30000 / 1001, 60]) {
    for (const count of [1, 7, 199, 2632]) {
      const duration = count / fps;
      const total = Math.ceil(duration * fps);
      const visited = Array.from({ length: total }, (_, frame) => frameIndex(Math.min(frame / fps / duration, 1) * duration, fps, count));
      expect(visited.slice(0, count)).toEqual(Array.from({ length: count }, (_, i) => i));
    }
  }
});
