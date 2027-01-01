import { doubleColors, premultiplyAlpha } from '../src/lib/extensions/model3d/uv/renderer_utils.ts';
import { expect, test } from 'bun:test';
import { isMaterialTransparent, readSoftBlend, readSurfaceLayer } from '../src/lib/extensions/model3d/uv/texture_resolver.ts';

const solid = { m_SavedProperties: { m_Floats: { _DstBlend: 0, _ZWrite: 1 } } };
const shader = (traits) => ({ tags: { rendertype: 'Opaque' }, passes: [{}], ...traits });

test('an opaque shader cuts out when all of its programs discard', () => {
  expect(isMaterialTransparent(solid, shader({ discards: true, cutsOut: true }))).toBe(true);
  expect(isMaterialTransparent(solid, shader({ discards: true, cutsOut: false }))).toBe(false);
  expect(isMaterialTransparent(solid, shader({ discards: false, cutsOut: false }))).toBe(false);
});

test('a blended shader whose alpha never comes from a texture does not cut out', () => {
  const blended = [{ dstBlend: { val: 10, name: '' } }];
  expect(isMaterialTransparent(solid, shader({ passes: blended, flatAlpha: true }))).toBe(false);
  expect(isMaterialTransparent(solid, shader({ passes: blended, flatAlpha: false }))).toBe(true);
});

test('the pass whose blend the material chooses beats the helper passes', () => {
  const state = (val, name = '') => ({ val, name });
  const main = { srcBlend: state(0, '_SrcBlend'), dstBlend: state(0, '_DstBlend'), zWrite: state(0, '_ZWrite'), cull: state(0, '_CullMode') };
  const helper = { srcBlend: state(5), dstBlend: state(10), zWrite: state(0), cull: state(1) };
  const material = (src, dst, queue) => /** @type {any} */ ({ m_CustomRenderQueue: queue, m_SavedProperties: { m_Floats: { _SrcBlend: src, _DstBlend: dst, _ZWrite: 1, _CullMode: 2 } } });
  const mixed = /** @type {any} */ (shader({ passes: [main, helper] }));
  expect(isMaterialTransparent(material(1, 0, 2015), mixed)).toBe(false);
  expect(isMaterialTransparent(material(1, 0, -1), mixed)).toBe(true);
  expect(readSoftBlend(material(1, 0, 2015), mixed)).toBe(null);
  expect(isMaterialTransparent(material(5, 10, 2452), mixed)).toBe(true);
  expect(readSoftBlend(material(5, 10, 2452), mixed)).toEqual({ queue: 2452, zWrite: 1, cull: 2 });
  expect(readSoftBlend(material(5, 10, 2452), /** @type {any} */ (shader({ passes: [helper] })))).toBe(null);
});

test('a blended layer drawn with the opaque surfaces is a decal kept in its queue', () => {
  const state = (val, name = '') => ({ val, name });
  const layer = (queue, zWrite = state(0), material = {}) => readSurfaceLayer(/** @type {any} */ (material), /** @type {any} */ ({ tags: { queue }, passes: [{ zWrite, srcBlend: state(1), dstBlend: state(10) }] }));
  expect(layer('Geometry+4')).toEqual({ queue: 2004, isDecal: true });
  expect(layer('Geometry+4', state(1))).toEqual({ queue: 2004, isDecal: false });
  expect(layer('Geometry+4', state(0, '_ZWrite'))?.isDecal).toBe(false);
  expect(layer('Transparent')).toBe(null);
  expect(layer('Geometry+4', state(0), { m_CustomRenderQueue: 3000 })).toBe(null);
  expect(readSurfaceLayer(/** @type {any} */ ({}), null)).toBe(null);
});

test('doubled colours stop at white and keep their alpha', () => {
  const rgba = new Uint8Array([128, 97, 0, 90]);
  doubleColors(rgba);
  expect([...rgba]).toEqual([255, 194, 0, 90]);
});

test('added colours are weighted by their alpha unless nothing would be left', () => {
  const weigh = (...values) => {
    const rgba = new Uint8Array(values);
    premultiplyAlpha(rgba);
    return [...rgba];
  };
  expect(weigh(255, 255, 255, 0, 200, 100, 0, 128)).toEqual([0, 0, 0, 255, 100, 50, 0, 255]);
  expect(weigh(255, 255, 255, 0, 0, 0, 0, 255)).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
});
