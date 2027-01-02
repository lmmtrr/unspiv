import { expect, test } from 'bun:test';
import { getUnityToonMode, readUnityMaterialInfo } from '../src/lib/extensions/model3d/uv/unity_toon.ts';
import { layeredPart } from '../src/lib/extensions/model3d/uv/layered_toon.ts';

const envs = { _DefMap: { id: 'def' }, _ShadeMap: { id: 'shade' } };
const read = (shader, type) => readUnityMaterialInfo({ m_Name: 'm', m_SavedProperties: { m_Floats: type === undefined ? {} : { _ShaderType: type } } }, envs, (env) => /** @type {any} */ (env ?? null), shader);

test('the properties a shader declares pick the layered shading, whatever its name', () => {
  const named = read({ name: 'Any/Shader', layeredToon: true }, 9);
  expect(named.layered?.def).toEqual(envs._DefMap);
  expect(layeredPart(named)).toBe('face');
  expect(read({ name: 'Any/Shader' }, 9).layered).toBe(null);
  expect(read({ name: 'Any/Shader', masksGlow: true }).glowMask).toEqual(envs._DefMap);
  expect(read({ name: 'Any/Shader' }).glowMask).toBe(null);
});

test('a missing shader falls back to the values saved in the material', () => {
  expect(read(undefined, 8).layered).not.toBe(null);
  expect(read(undefined).layered).toBe(null);
});

test('a blend written in the shader beats the stale values saved in the material', () => {
  const pass = (src, dst) => ({ srcBlend: { val: src, name: '' }, dstBlend: { val: dst, name: '' } });
  const material = { m_Name: 'm', m_SavedProperties: { m_Floats: { _SrcBlend: 1, _DstBlend: 10 } } };
  const mode = (passes, traits = {}) => getUnityToonMode(readUnityMaterialInfo(material, {}, () => null, { name: 'Any/Shader', passes, ...traits }));
  expect(mode([pass(1, 1), pass(1, 1)])).toBe('additive');
  expect(mode([pass(1, 0), pass(1, 1)])).toBe(null);
  expect(mode([pass(1, 1)], { onlyGlows: true })).toBe(null);
  expect(mode([])).toBe(null);
});

test('the shade offset and the highlight band need a shader that declares them', () => {
  const offset = read({ name: 'Any/Shader', shadeOffset: true, bandHighlight: true });
  expect(offset.shadeOffset).toEqual(envs._DefMap);
  expect(offset.bandHighlight).toBe(true);
  expect(read({ name: 'Any/Shader' }).shadeOffset).toBe(null);
  expect(read({ name: 'Any/Shader', layeredToon: true, shadeOffset: true }).shadeOffset).toBe(null);
});

test('a stocking is read only when it is on and both of its textures are there', () => {
  const maps = { _StockingMap: { id: 'cloth', m_ColorSpace: 1 }, _StockingMaskMap: { id: 'mask', m_ColorSpace: 0 } };
  const colors = { _StockingColor: { r: 1.2, g: 1.1, b: 1, a: 1 }, _StockingShadingRemap: { r: 0.4, g: 1, b: 1.4, a: -0.5 } };
  const stocking = (on, textures = maps) =>
    readUnityMaterialInfo({ m_Name: 'm', m_SavedProperties: { m_Floats: { _StockingEnable: on, _StockingPower: 9 }, m_Colors: colors } }, textures, (env) => /** @type {any} */ (env ?? null)).stocking;
  const worn = stocking(1);
  expect([worn?.map, worn?.mask]).toEqual(/** @type {any} */ ([maps._StockingMap, maps._StockingMaskMap]));
  expect(worn?.uniforms.toonStockingColor).toEqual([1.2, 1.1, 1, 1]);
  expect(worn?.uniforms.toonStockingShadow).toEqual([1, 1, 1, 0]);
  expect(worn?.uniforms.toonStockingShape[3]).toBe(9);
  expect(worn?.uniforms.toonStockingRemap.slice(0, 2)).toEqual([1.4, -0.5]);
  expect(stocking(0)).toBe(null);
  expect(stocking(1, /** @type {any} */ ({ _StockingMap: maps._StockingMap }))).toBe(null);
});
