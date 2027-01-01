import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { getSlotAttachment, initializeSkeleton, showScriptedAttachments } from '../src/lib/extensions/spine/SpineCommon.js';

const versions = ['3.6', '3.7', '3.8', '4.0', '4.1', '4.2', '4.3'];

function loadSpine(version) {
  const code = readFileSync(new URL(`../static/lib/spine-webgl-${version}.js`, import.meta.url), 'utf8');
  const spine = new Function(`${code}\n;return spine;`)();
  return spine.core ? Object.assign({}, spine.core, spine) : spine;
}

describe.each(versions)('showScriptedAttachments %s', (version) => {
  const spine = loadSpine(version);
  const region = (height) => ({ width: 10, height });
  const show = (name) => ({ slots: { brow: { attachment: [{ time: 0, name }] } } });
  const attachments = {
    brow: { brow_calm: region(5), brow_angry: region(5) },
    mouth: { mouth_calm: region(5) },
    eye: { eye_calm_shut: region(5), eye_calm_wide: region(9), eye_angry_shut: region(5), eye_angry_wide: region(8) },
    extra: { extra_red: region(5), extra_blue: region(5) },
    single: { single_calm: region(5) },
  };
  const texture = { setFilters() {}, setWraps() {}, getImage: () => ({ width: 64, height: 64 }) };
  const regions = Object.values(attachments).flatMap(Object.keys);
  const atlasText = ['page.png', 'size: 64,64', 'format: RGBA8888', 'filter: Linear,Linear', 'repeat: none', ...regions.flatMap(name => [
    name, '  rotate: false', '  xy: 0, 0', '  size: 10, 10', '  orig: 10, 10', '  offset: 0, 0', '  index: -1',
  ])].join('\n');
  const create = (animations) => {
    const atlas = new spine.TextureAtlas(atlasText, () => texture);
    for (const page of atlas.pages) page.setTexture?.(texture);
    const { skeleton } = initializeSkeleton(spine, atlas, JSON.stringify({
      skeleton: { spine: `${version}.0` },
      bones: [{ name: 'root' }],
      slots: ['brow', 'mouth', 'eye', 'extra', 'single'].map(name => ({ name, bone: 'root', ...(name === 'mouth' && { attachment: 'mouth_calm' }) })),
      skins: version < '3.8' ? { default: attachments } : [{ name: 'default', attachments }],
      animations,
    }), true);
    return skeleton;
  };
  const names = (skeleton) => skeleton.slots.map(slot => getSlotAttachment(slot)?.name ?? null);
  const animations = { calm: show('brow_calm'), angry: show('brow_angry') };

  test('shows the variant of the setup pose', () => {
    const skeleton = create(animations);
    showScriptedAttachments(skeleton);
    expect(names(skeleton)).toEqual([null, 'mouth_calm', 'eye_calm_wide', null, null]);
  });
  test('leaves slots empty when no animation swaps attachments', () => {
    const skeleton = create({});
    showScriptedAttachments(skeleton);
    expect(names(skeleton)).toEqual([null, 'mouth_calm', null, null, null]);
  });
  test('leaves slots alone that an animation controls', () => {
    const skeleton = create({ ...animations, blink: { slots: { eye: { attachment: [{ time: 0, name: 'eye_calm_shut' }] } } } });
    showScriptedAttachments(skeleton);
    expect(names(skeleton)[2]).toBe(null);
  });
});
