import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SpineRendererBase } from '../src/lib/extensions/spine/SpineRendererBase.js';
import { getSlotAttachment, initializeSkeleton } from '../src/lib/extensions/spine/SpineCommon.js';

const versions = ['3.6', '3.7', '3.8', '4.0', '4.1', '4.2', '4.3'];

function loadSpine(version) {
  const code = readFileSync(new URL(`../static/lib/spine-webgl-${version}.js`, import.meta.url), 'utf8');
  const spine = new Function(`${code}\n;return spine;`)();
  return spine.core ? Object.assign({}, spine.core, spine) : spine;
}

describe.each(versions)('attachment list %s', (version) => {
  const spine = loadSpine(version);
  const names = { brow: ['brow_calm', 'brow_angry'], mouth: ['mouth_calm', 'mouth_angry'], eye: ['eye_calm', 'eye_angry'] };
  const slotNames = Object.keys(names);
  const texture = { setFilters() {}, setWraps() {}, getImage: () => ({ width: 64, height: 64 }) };
  const atlasText = ['page.png', 'size: 64,64', 'format: RGBA8888', 'filter: Linear,Linear', 'repeat: none', ...Object.values(names).flat().flatMap(name => [
    name, '  rotate: false', '  xy: 0, 0', '  size: 10, 10', '  orig: 10, 10', '  offset: 0, 0', '  index: -1',
  ])].join('\n');
  const attachments = Object.fromEntries(slotNames.map(slot => [slot, Object.fromEntries(names[slot].map(name => [name, { width: 10, height: 10 }]))]));
  const show = (name) => ({ slots: { brow: { attachment: [{ time: 0, name }] } } });
  const create = () => {
    const atlas = new spine.TextureAtlas(atlasText, () => texture);
    for (const page of atlas.pages) page.setTexture?.(texture);
    const entry = initializeSkeleton(spine, atlas, JSON.stringify({
      skeleton: { spine: `${version}.0` },
      bones: [{ name: 'root' }],
      slots: slotNames.map(name => ({ name, bone: 'root', ...(name === 'mouth' && { attachment: 'mouth_calm' }) })),
      skins: version < '3.8' ? { default: attachments } : [{ name: 'default', attachments }],
      animations: { calm: show('brow_calm'), angry: show('brow_angry') },
    }), true);
    const renderer = Object.assign(Object.create(SpineRendererBase.prototype), {
      _spine: spine, _skeletons: { 0: { ...entry, name: 'a' } }, _attachmentsCache: {}, _suppressedAttachments: {},
      _chosenAttachments: {}, _scriptedAttachments: {}, parameterOverrides: new Map(), _paused: false,
    });
    const checked = () => renderer.getPropertyItems('attachments').filter(item => item.checked).map(item => item.name).sort();
    const visible = () => {
      renderer._applyPose('0');
      renderer._syncHiddenAttachments(entry.skeleton, '0', true);
      return entry.skeleton.slots.map(slot => getSlotAttachment(slot)?.name ?? null);
    };
    const toggle = (name, value) => renderer.updatePropertyItem('attachments', name, slotNames.indexOf(name.split('_')[0]), value);
    return { renderer, checked, visible, toggle };
  };

  test('checks only what the current animation shows', async () => {
    const { renderer, checked } = create();
    await renderer.setAnimation('angry');
    expect(checked()).toEqual(['brow_angry', 'eye_angry', 'mouth_calm']);
    await renderer.setAnimation('calm');
    expect(checked()).toEqual(['brow_calm', 'eye_calm', 'mouth_calm']);
  });
  test('checking an unused attachment swaps it in, checking the original restores it', async () => {
    const { renderer, checked, visible, toggle } = create();
    await renderer.setAnimation('angry');
    for (const name of ['mouth_angry', 'eye_calm', 'brow_calm']) toggle(name, true);
    expect(visible()).toEqual(['brow_calm', 'mouth_angry', 'eye_calm']);
    expect(checked()).toEqual(['brow_calm', 'eye_calm', 'mouth_angry']);
    for (const name of ['mouth_calm', 'eye_angry', 'brow_angry']) toggle(name, true);
    expect(visible()).toEqual(['brow_angry', 'mouth_calm', 'eye_angry']);
  });
  test('unchecking empties the slot until it is checked again', async () => {
    const { renderer, checked, visible, toggle } = create();
    await renderer.setAnimation('angry');
    toggle('mouth_angry', true);
    for (const name of ['mouth_angry', 'eye_angry']) toggle(name, false);
    expect(visible()).toEqual(['brow_angry', null, null]);
    expect(checked()).toEqual(['brow_angry']);
    for (const name of ['mouth_angry', 'eye_angry']) toggle(name, true);
    expect(visible()).toEqual(['brow_angry', 'mouth_angry', 'eye_angry']);
  });
});
