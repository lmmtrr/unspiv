import { expect, test } from 'bun:test';
import { followingAttachments } from '../src/lib/extensions/model3d/uv/animation_system.ts';

const node = (name) => ({ name });
const bone = (target) => ({ getTransformNode: () => target });

test('parts driven by the clip do not follow the body', () => {
  const [driven, idle] = [node('driven'), node('idle')];
  const attachments = [{ partNode: driven }, { partNode: idle }];
  const bones = new Map([[bone(driven), {}]]);
  expect(followingAttachments(attachments, { bones, muscles: new Map() })).toEqual([{ partNode: idle }]);
  expect(followingAttachments(attachments, { bones, muscles: new Map([[bone(idle), []]]) })).toEqual(attachments);
});
