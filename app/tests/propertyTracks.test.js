import { beforeEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { EmissionPlugin, bakeGlow, exportedEmission, readEmission, readGlowMask } from '../src/lib/extensions/model3d/uv/emission.ts';
import { fromNeutral, readTiling, readTint, shownTint } from '../src/lib/extensions/model3d/uv/material_tint.ts';
import { createMaterial } from '../src/lib/extensions/model3d/uv/renderer_utils.ts';
import { readLilMaterial } from '../src/lib/extensions/model3d/uv/lil_material.ts';
import { Material } from '@babylonjs/core/Materials/material';
import { computeCRC32 } from '../src/lib/extensions/model3d/uv/utils.ts';
import {
  applyPropertyTracks,
  beginPropertyTracks,
  buildPropertyTracks,
  isEverVisible,
  readHashedBinding,
  readNamedBinding,
  resetPropertyTracks,
} from '../src/lib/extensions/model3d/uv/property_tracks.ts';

const keys = (...values) => values.map((value, frame) => ({ time: frame, frame, value, cubic: [0, 0, 0] }));
let scene;
let nodes;

beforeEach(() => {
  scene = new Scene(new NullEngine());
  const add = (name, parent, metadata = {}) => {
    const node = new TransformNode(name, scene);
    node.parent = parent;
    node.metadata = metadata;
    return node;
  };
  const top = add('sceneRoot', null);
  const root = add('model', top, { animated: true });
  const props = add('props', root);
  nodes = { root, props, item: add('item', props, { activeSelf: false }), face: add('face', root) };
});

function mesh(node, metadata = {}) {
  const m = new Mesh(node.name, scene);
  m.metadata = { owner: node, ...metadata };
  return m;
}

const build = (bindings, meshes) => buildPropertyTracks(bindings, meshes, (m) => m.metadata.owner, (n) => !!n.metadata?.animated);
const active = (path, curve) => readHashedBinding({ typeID: 1, attribute: computeCRC32('m_IsActive'), customType: 0, path: computeCRC32(path) }, curve);

test('an inactive object appears only while its curve is on and is hidden again afterwards', () => {
  const m = mesh(nodes.item, { hiddenByObject: true });
  m.setEnabled(false);
  const data = build([active('props/item', keys(0, 1, 0))], [m]);
  beginPropertyTracks(data);
  const shown = [0, 1, 2].map((frame) => (applyPropertyTracks(data, frame), m.isEnabled() && m.isVisible));
  expect(shown).toEqual([false, true, false]);
  resetPropertyTracks(data);
  expect([m.isEnabled(), m.isVisible]).toEqual([false, true]);
});

test('a parent curve hides the whole branch, but an object that stays inactive is left alone', () => {
  const face = mesh(nodes.face);
  const item = mesh(nodes.item, { hiddenByObject: true });
  const { visibility } = build([active('props', keys(1, 0)), active('face', keys(1, 0))], [face, item]);
  expect([...visibility.keys()]).toEqual([face]);
});

test('renderer curves on the animated object itself use the empty path', () => {
  const body = mesh(nodes.root);
  const face = mesh(nodes.face);
  const { visibility } = build([readNamedBinding(137, 'm_Enabled', '', keys(1, 0))], [body, face]);
  expect([...visibility.keys()]).toEqual([body]);
  expect(isEverVisible({ curves: [keys(0, 0)] })).toBe(false);
});

function material(blended) {
  const mat = new StandardMaterial('m', scene);
  mat.diffuseTexture = new RawTexture(new Uint8Array(4), 1, 1, 5, scene);
  mat.metadata = { unityMaterial: { baseTexture: '_MainTex', colors: { _Color: { r: 1, g: 0.5, b: 1, a: 1 } }, tint: { name: '_Color', hdr: false }, blended } };
  return mat;
}

test('colour and texture offset follow their curves on a private texture and are restored', () => {
  const m = mesh(nodes.face);
  const mat = (m.material = material(true));
  const shared = mat.diffuseTexture;
  const hash = (name, component, rgba) => (((computeCRC32(name) & 0x0fffffff) | (component << 28) | (rgba ? 0x40000000 : 0)) >>> 0);
  const at = (attribute, curve) => readHashedBinding({ typeID: 'SkinnedMeshRenderer', attribute, customType: 22, path: computeCRC32('face') }, curve);
  const data = build([at(hash('_Color', 3, true), keys(1, 0.25)), at(hash('_MainTex_ST', 2, false), keys(0, 0.5))], [m]);
  beginPropertyTracks(data);
  applyPropertyTracks(data, 1);
  expect([mat.alpha, mat.diffuseTexture.uOffset, shared.uOffset, mat.diffuseColor.g]).toEqual([0.25, 0.5, 0, 0.5]);
  resetPropertyTracks(data);
  expect([mat.alpha, mat.diffuseTexture === shared, mat.diffuseColor.g]).toEqual([1, true, 1]);
});

test('opaque materials ignore animated alpha', () => {
  const m = mesh(nodes.face);
  const mat = (m.material = material(false));
  const data = build([readNamedBinding(23, 'material._Color.a', 'face', keys(1, 0))], [m]);
  beginPropertyTracks(data);
  applyPropertyTracks(data, 1);
  expect(mat.alpha).toBe(1);
});

test('emission needs its keyword and follows its colour curves', () => {
  const colors = { _EmissionColor: { r: 2, g: 1, b: 0, a: 1 } };
  expect(readEmission({ keywords: [], colors })).toBe(null);
  expect(readEmission({ keywords: ['_EMISSION'], colors: {} })).toBe(null);
  const lit = readEmission({ keywords: ['_EMISSION'], colors });
  expect(lit).toEqual({ r: 2, g: 1, b: 0 });
  const m = mesh(nodes.face);
  m.material = material(false);
  const plugin = new EmissionPlugin(m.material, lit, null);
  const data = build([readNamedBinding(137, 'material._EmissionColor.r', 'face', keys(0, 3)), readNamedBinding(137, 'material._EmissionColor.a', 'face', keys(0, 1))], [m]);
  beginPropertyTracks(data);
  applyPropertyTracks(data, 1);
  expect(plugin.color).toEqual({ r: 3, g: 1, b: 0 });
  expect(exportedEmission(m.material).color.asArray()).toEqual([1, 1, 0]);
  resetPropertyTracks(data);
  expect(plugin.color).toEqual(lit);
});

test('emission curves are ignored by a material that does not emit', () => {
  const m = mesh(nodes.face);
  m.material = material(false);
  expect(build([readNamedBinding(137, 'material._EmissionColor.r', 'face', keys(0, 3))], [m]).materials.size).toBe(0);
  expect(exportedEmission(m.material).color.asArray()).toEqual([0, 0, 0]);
});

test('a black emission exports no texture, which would otherwise glow at full strength', () => {
  const mat = material(false);
  const plugin = new EmissionPlugin(mat, { r: 0, g: 0, b: 0 }, mat.diffuseTexture);
  expect(exportedEmission(mat).texture).toBe(null);
  plugin.color = { r: 0.5, g: 0, b: 0 };
  expect(exportedEmission(mat).texture).toBe(mat.diffuseTexture);
});

const GREY = { r: 0.5, g: 0.5, b: 0.5, a: 0.25 };
const WHITE = { r: 1, g: 1, b: 1, a: 1 };

test('the colour a shader reads tints the material, others do not', () => {
  const colors = { _BaseColor: GREY, _Color: WHITE };
  expect(readTint([{ name: '_Color', hdr: true }], colors)).toEqual({ name: '_Color', hdr: true });
  expect(readTint([], colors)).toBe(null);
  expect([null, undefined].map((used) => readTint(used, colors))).toEqual([undefined, undefined]);
  expect(shownTint({ r: 1, g: 0, b: -1 }, true)).toEqual({ r: 1, g: 0, b: 0 });
  expect(shownTint({ r: 0.5, g: 0, b: 0 }, true).r).toBeCloseTo(0.73, 2);
  expect(shownTint(GREY, false).r).toBe(0.5);
});

test('a colour set for the game\'s own light is read relative to the shader default', () => {
  const tint = { name: '_Color', hdr: false, neutral: [0.5, 0.5, 0.25] };
  expect(fromNeutral(GREY, tint)).toEqual({ r: 1, g: 1, b: 2, a: 0.25 });
  expect(fromNeutral(GREY, { name: '_Color', hdr: false })).toEqual(GREY);
  expect(fromNeutral(GREY, null)).toEqual(GREY);
});

const unity = (colors) => ({ name: 'm', keywords: [], floats: {}, colors, normal: null, emission: null, rmo: null, shade: null, shadeTint: null, ramp: null, blend: null, shaderName: '', onlyGlows: false, layered: null, masksGlow: false, glowMask: null });
const make = (slot, key) => createMaterial([{ texture: null, baseTexture: '', unity: unity({ _BaseColor: GREY, _Color: WHITE }), ...slot }], key, scene, new Map(), new Map());

test('a material without a texture shows its colour, and fades only when it blends', async () => {
  const opaque = await make({ tint: { name: '_BaseColor', hdr: false }, blend: null }, 'a');
  expect([opaque.diffuseColor.r, opaque.alpha, opaque.emissiveColor.r]).toEqual([0.5, 1, 0.05]);
  const blended = await make({ tint: { name: '_BaseColor', hdr: false }, blend: { src: 5, dst: 10 } }, 'b');
  expect(blended.alpha).toBe(0.25);
  const plain = await make({ tint: null, blend: { src: 5, dst: 10 } }, 'c');
  expect([plain.diffuseColor.r, plain.alpha]).toEqual([1, 1]);
});

const lilUnity = (shaderName, floats = {}, colors = {}) => {
  const info = { ...unity(colors), shaderName, floats };
  const env = { m_Texture: { path_id: '1' }, m_Scale: { x: 2, y: 3 }, m_Offset: { x: 0.5, y: 0 } };
  const envs = { _MainTex: env, _MatCapTex: env, _RimColorTex: env, _EmissionMap: env };
  const meta = { path_id: '1', m_Width: 1, m_Height: 1, m_ColorSpace: 0, image_data: new Uint8Array([255, 255, 255, 128]) };
  return { ...info, lil: readLilMaterial(info, -1, envs, () => meta) };
};

test('a bundled lilToon material is recognised by its shader and reads only the textures it uses', () => {
  const { lil } = lilUnity('Custom/lilToonMultiOutline', { _TransparentMode: 2, _UseMatCap: 1, _UseRim: 0 }, { _Color: WHITE });
  expect(lil.variant).toEqual({ mode: 'transparent', outline: true, lite: false });
  expect([lil.queue, lil.source.colors._Color]).toEqual([2460, [1, 1, 1, 1]]);
  expect(Object.keys(lil.textures)).toEqual(['_MainTex', '_MatCapTex']);
  expect(lil.textures._MainTex).toMatchObject({ transform: [2, 3, 0.5, 0], srgb: false });
  expect(lilUnity('Custom/Other', { _lilToonVersion: 30 }).lil).toBe(null);
  expect(lilUnity('', { _lilToonVersion: 30 }).lil).not.toBe(null);
  expect(lilUnity('').lil).toBe(null);
});

test('a lilToon material culls, blends and glows by its own settings and exports as before', async () => {
  const floats = { _TransparentMode: 2, _Cull: 2, _OutlineWidth: 0.1, _UseEmission: 1, _EmissionBlend: 0.5 };
  const slot = (mode) => ({ unity: { ...lilUnity('lilToonMultiOutline', { ...floats, _TransparentMode: mode }), keywords: ['_EMISSION'] } });
  const blended = await make(slot(2), 'l2');
  expect([blended.transparencyMode, blended.forceDepthWrite, blended.backFaceCulling, blended.sideOrientation]).toEqual([Material.MATERIAL_ALPHABLEND, true, true, Material.ClockWiseSideOrientation]);
  expect(blended.metadata.exported).toMatchObject({ transparencyMode: null, backFaceCulling: false, sideOrientation: null });
  expect(blended.metadata.unityOutline.width).toBeCloseTo(0.001);
  expect(blended.metadata.exportedGlow.color).toEqual({ r: 0.5, g: 0.5, b: 0.5 });
  expect(['LilToon', 'UnityEmission'].map((name) => !!blended.pluginManager.getPlugin(name))).toEqual([true, false]);
  expect((await make(slot(1), 'l1')).transparencyMode).toBe(Material.MATERIAL_ALPHATEST);
  expect((await make(slot(0), 'l0')).transparencyMode).toBe(Material.MATERIAL_OPAQUE);
});

test('colour and tiling curves drive a lilToon material and are undone afterwards', async () => {
  const material = await make({ unity: lilUnity('lilToon', {}, { _BaseColor: GREY, _Color: WHITE }), baseTexture: '_MainTex' }, 'l3');
  const m = mesh(nodes.item);
  m.material = material;
  const curve = (attribute, values) => readNamedBinding(137, `material.${attribute}`, 'props/item', keys(...values));
  const data = build([curve('_Color.g', [1, 0]), curve('_Color.a', [1, 0.5]), curve('_MainTex_ST.x', [2, 4])], [m]);
  const lil = material.pluginManager.getPlugin('LilToon');
  beginPropertyTracks(data);
  applyPropertyTracks(data, 1);
  expect([lil.baseColor.r, lil.baseColor.g, lil.baseColor.a].map((v) => Math.round(v * 100) / 100)).toEqual([1, 0, 0.5]);
  expect(lil.mainTransform).toEqual([4, 3, 0.5, 0]);
  resetPropertyTracks(data);
  expect(Math.round(lil.baseColor.g * 100)).toBe(100);
  expect([lil.baseColor.a, lil.mainTransform]).toEqual([1, [2, 3, 0.5, 0]]);
});

test('a painted glow keeps its own colour and alpha', () => {
  const paint = { rgba: new Uint8Array([255, 255, 255, 0, 255, 128, 0, 255]), width: 2, height: 1 };
  expect([...bakeGlow(paint, null, { albedo: 0 }, WHITE)]).toEqual([0, 0, 0, 255, 255, 128, 0, 255]);
});

test('a colour left in a material whose shader is missing neither darkens it nor fills in for missing curves', async () => {
  const colors = { _Color: { r: 0, g: 0, b: 0, a: 1 } };
  const m = mesh(nodes.face);
  m.material = await make({ tint: readTint(undefined, colors), unity: unity(colors) }, 'missing');
  expect(m.material.diffuseColor.asArray()).toEqual([1, 1, 1]);
  const data = build([readNamedBinding(137, 'material._Color.r', 'face', keys(0.25, 0.25))], [m]);
  beginPropertyTracks(data);
  applyPropertyTracks(data, 1);
  expect(m.material.diffuseColor.asArray()).toEqual([0.25, 1, 1]);
  resetPropertyTracks(data);
  expect(m.material.diffuseColor.asArray()).toEqual([1, 1, 1]);
});

test('a shader that only glows shows its texture times the emission colour, without light', async () => {
  const colors = { _EmissionColor: { r: 2, g: 0.5, b: 0, a: 1 }, _BaseColor: WHITE };
  const glow = await make({ tint: null, unity: { ...unity(colors), onlyGlows: true } }, 'glow');
  expect([glow.diffuseColor.asArray(), glow.emissiveColor.asArray()]).toEqual([[0, 0, 0], [0, 0, 0]]);
  expect(glow.pluginManager.getPlugin('UnityEmission').color).toEqual({ r: 2, g: 0.5, b: 0 });
  expect(exportedEmission(glow).color.asArray()).toEqual([1, 0.5, 0]);
  const plain = await make({ tint: null, unity: unity(colors) }, 'plain');
  expect(plain.pluginManager?.getPlugin('UnityEmission') ?? null).toBe(null);
});

test('the background shader masks its glow with the green channel and may tint it with the base colour', () => {
  const colors = { _EmissionColor: { r: 4, g: 4, b: 4, a: 1 }, _DefValue: WHITE };
  const info = { ...unity(colors), masksGlow: true, floats: { _EmissionAlbedoScale: 1 } };
  expect(readGlowMask(info)).toEqual({ gain: 1, albedo: 1 });
  expect(readEmission(info)).toEqual({ r: 4, g: 4, b: 4 });
  expect(readGlowMask({ ...info, masksGlow: false })).toBe(null);
  const mask = { rgba: new Uint8Array([255, 0, 255, 255, 0, 255, 0, 0]), width: 2, height: 1 };
  const base = { rgba: new Uint8Array([255, 0, 0, 255]), width: 1, height: 1 };
  const bake = (albedo) => [...bakeGlow(mask, base, { gain: 1, albedo }, WHITE)];
  expect(bake(1)).toEqual([0, 0, 0, 255, 253, 0, 0, 255]);
  expect(bake(0).slice(4)).toEqual([253, 253, 253, 255]);
});

test('a masked glow is exported only once its mask is baked', () => {
  const mat = material(false);
  new EmissionPlugin(mat, { r: 4, g: 0, b: 0 }, null, { texture: mat.diffuseTexture, gain: 1, albedo: 0 });
  expect(exportedEmission(mat).color.asArray()).toEqual([0, 0, 0]);
  expect(exportedEmission(mat, mat.diffuseTexture)).toEqual({ color: expect.objectContaining({ r: 1, g: 0, b: 0 }), texture: mat.diffuseTexture });
});

test('tiling vectors replace the transform of the textures the shader tiles', () => {
  const colors = { _Tiling: { r: 4, g: 2, b: 0, a: 0 }, _Offset: { r: 0.5, g: 0, b: 0, a: 0 } };
  expect(readTiling(['_BaseMap'], '_BaseMap', colors)).toEqual({ scale: { x: 4, y: 2 }, offset: { x: 0.5, y: 0 } });
  expect(readTiling(['_BaseMap'], '_MainTex', colors)).toBe(null);
  expect(readTiling(undefined, '_BaseMap', colors)).toBe(null);
  expect(readTiling(['_BaseMap'], '_BaseMap', {})).toBe(null);
});

test('curves move only the colour the shader reads', async () => {
  const m = mesh(nodes.face);
  m.material = await make({ tint: { name: '_BaseColor', hdr: false } }, 'd');
  const curve = (name) => readNamedBinding(137, `material.${name}.r`, 'face', keys(0, 1));
  expect(build([curve('_Color')], [m]).materials.size).toBe(0);
  const data = build([curve('_BaseColor')], [m]);
  beginPropertyTracks(data);
  applyPropertyTracks(data, 1);
  expect([m.material.diffuseColor.r, m.material.diffuseColor.g]).toEqual([1, 0.5]);
  resetPropertyTracks(data);
  expect(m.material.diffuseColor.r).toBe(0.5);
});
