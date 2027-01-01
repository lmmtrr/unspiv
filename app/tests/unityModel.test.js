import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import { MorphTarget } from '@babylonjs/core/Morph/morphTarget';
import { MorphTargetManager } from '@babylonjs/core/Morph/morphTargetManager';
import { lilShaderAlias, lilTextureNames, lilValues, lilVariant } from '../src/lib/extensions/model3d/lilToon.ts';
import { applyStencil, compareUnityQueue, copyStencil } from '../src/lib/extensions/model3d/unityState.ts';
import { addUts, isUtsShader, utsQueue, utsStencil, utsTextureNames, utsValues, utsVariant } from '../src/lib/extensions/model3d/uts.ts';
import { addLilToon, lilQueue } from '../src/lib/extensions/model3d/lilToon.ts';
import { UnityClipMotion, canPlay, isSamePath, sampleUnityKeys } from '../src/lib/extensions/model3d/unityClip.ts';
import { unityMaterialSlots, usableStencil } from '../src/lib/extensions/model3d/unityProject.ts';

const key = (time, value, incoming = 0, outgoing = 0) => ({ time, value: [value], incoming: [incoming], outgoing: [outgoing] });

function triangles(scene, name, count) {
  const mesh = new Mesh(name, scene);
  const data = new VertexData();
  data.positions = Array.from({ length: count * 9 }, (_, i) => i % 7);
  data.indices = Array.from({ length: count * 3 }, (_, i) => i);
  data.applyToMesh(mesh);
  return mesh;
}

test('hermite keys, steps and clamping', () => {
  const keys = [key(0, 0), key(1, 100, 0, null), key(2, 50)];
  expect(sampleUnityKeys(keys, -1)).toEqual([0]);
  expect(sampleUnityKeys(keys, 0.5)[0]).toBeCloseTo(50);
  expect(sampleUnityKeys(keys, 0.25)[0]).toBeCloseTo(15.625);
  expect(sampleUnityKeys(keys, 1.9)).toEqual([100]);
  expect(sampleUnityKeys(keys, 2)).toEqual([50]);
  expect(sampleUnityKeys([key(0, 0, 0, 10), key(1, 10, 10, 0)], 0.3)[0]).toBeCloseTo(3);
});

test('paths match from the leaf', () => {
  expect(isSamePath(['a', 'b'], 'root/a/b')).toBe(true);
  expect(isSamePath(['root', 'a', 'b'], 'a/b')).toBe(true);
  expect(isSamePath(['a', 'b'], 'c/b')).toBe(false);
  expect(isSamePath([], 'b')).toBe(false);
});

test('shader variants', () => {
  expect(lilVariant('85d6126cae43b6847aff4b13f4adb8ec', {})).toEqual({ mode: 'cutout', outline: false, lite: false });
  expect(lilVariant('lts_trans_o', {})).toEqual({ mode: 'transparent', outline: true, lite: false });
  expect(lilVariant('ltsl_o', {})).toEqual({ mode: 'opaque', outline: true, lite: true });
  expect(lilVariant('ltsmulti', { _TransparentMode: 1, _UseOutline: 1 })).toEqual({ mode: 'cutout', outline: true, lite: false });
  expect(lilVariant('custom', { _lilToonVersion: 30, _DstBlend: 10 })).toEqual({ mode: 'transparent', outline: false, lite: false });
  expect(lilVariant('custom', {})).toBeNull();
});

test('material colors become linear and missing values use defaults', () => {
  const values = lilValues({ floats: { _ShadowBorder: 0.7 }, colors: { _Color: [1, 0.5, 0, 0.5] } }, false);
  expect(values.Color[1]).toBeCloseTo(0.214, 3);
  expect(values.Color[3]).toBe(0.5);
  expect(values.Shadow1).toEqual([0.7, 0.1, 1, 0.08]);
});

test('material slots follow the first vertex', () => {
  const scene = new Scene(new NullEngine());
  const mesh = triangles(scene, 'm', 3);
  expect(unityMaterialSlots(mesh)).toEqual([0]);
  mesh.material = new MultiMaterial('multi', scene);
  mesh.subMeshes = [];
  new SubMesh(0, 0, 9, 6, 3, mesh);
  new SubMesh(1, 0, 9, 0, 3, mesh);
  new SubMesh(2, 0, 9, 3, 3, mesh);
  expect(unityMaterialSlots(mesh)).toEqual([1, 2, 0]);
});

test('clips drive morphs and visibility and restore them', () => {
  const scene = new Scene(new NullEngine());
  const mesh = triangles(scene, 'face', 1);
  const hat = triangles(scene, 'hat', 1);
  const manager = new MorphTargetManager(scene);
  const smile = new MorphTarget('smile', 0.25, scene);
  const blink = new MorphTarget('blink', 0, scene);
  for (const target of [smile, blink]) {
    target.setPositions(new Float32Array(9));
    manager.addTarget(target);
  }
  mesh.morphTargetManager = manager;
  const curves = [
    { kind: 'morph', path: 'face', name: 'smile', keys: [key(0, 100)] },
    { kind: 'morph', path: 'face', name: 'blink', keys: [key(0, 100)] },
    { kind: 'active', path: 'hat', name: '', keys: [key(0, 0)] },
  ];
  const motion = new UnityClipMotion(scene, curves, { meshes: [mesh, hat], skeletons: [], unitScale: 1, isOverridden: (target) => target === blink });
  expect(motion.duration).toBe(0);
  motion.start(1, false);
  expect([smile.influence, blink.influence, hat.isEnabled()]).toEqual([1, 0, false]);
  motion.stop();
  expect([smile.influence, hat.isEnabled()]).toEqual([0.25, true]);
  const target = { meshes: [mesh, hat], skeletons: [], unitScale: 1 };
  const missing = { kind: 'morph', path: 'face', name: 'none' };
  expect([[missing], [missing, curves[0]], [curves[2]], []].map((targets) => canPlay(targets, target))).toEqual([false, true, true, false]);
  expect(() => new UnityClipMotion(scene, [{ ...curves[0], name: 'none' }], { meshes: [mesh], skeletons: [], unitScale: 1 })).toThrow();
});

test('only the textures of enabled features are requested', () => {
  const variant = { mode: 'opaque', outline: false, lite: false };
  expect(lilTextureNames({ floats: {}, colors: {} }, variant)).toEqual(['_MainTex']);
  const floats = { _UseMatCap: 1, _AlphaMaskMode: 1, _UseMain2ndTex: 1, _Main2ndTexIsDecal: 1 };
  expect(lilTextureNames({ floats, colors: {} }, variant)).toEqual(['_MainTex', '_MatCapTex', '_MatCapBlendMask']);
  expect(lilTextureNames({ floats, colors: {} }, { ...variant, mode: 'cutout', outline: true })).toEqual(['_MainTex', '_AlphaMask', '_MatCapTex', '_MatCapBlendMask', '_OutlineTex', '_OutlineWidthMask']);
});

test('uts variants follow the shader file and then the stored modes', () => {
  expect(utsVariant('97b7edb5fc0f5744c9b264c2224a0b1e', {})).toEqual({ mode: 'transparent', outline: false, graded: false, ring: false });
  expect(utsVariant('e8e7d781c3155254b9ea8956c5bd1218', {})).toEqual({ mode: 'transparent', outline: true, graded: false, ring: false });
  expect(utsVariant('Toon_DoubleShadeWithFeather_Clipping_StencilOut', {})).toEqual({ mode: 'cutout', outline: true, graded: false, ring: false });
  expect(utsVariant('Toon_ShadingGradeMap_AngelRing', {})).toEqual({ mode: 'opaque', outline: true, graded: true, ring: true });
  expect(utsVariant('UnityToon', { _utsTechnique: 0, _ClippingMode: 1 })?.mode).toBe('cutout');
  expect(utsVariant('UnityToon', { _utsTechnique: 1, _ClippingMode: 1 })?.mode).toBe('transparent');
  expect(utsVariant('custom', { _utsVersion: 2.09, _Tweak_transparency: 0 })?.mode).toBe('transparent');
  expect(utsVariant('0000000000000000f000000000000000', { _utsVersion: 2.09 })).toBeNull();
  expect(utsVariant('lts', {})).toBeNull();
  expect(isUtsShader('custom')).toBe(false);
});

test('uts settings pick the steps of their technique', () => {
  const floats = { _BaseColor_Step: 0.3, _BaseShade_Feather: 0, _1st_ShadeColor_Step: 0.7, _1st_ShadeColor_Feather: 0.2 };
  expect(utsValues({ floats, colors: {} }, false).Steps).toEqual([0.3, 0.0001, 0, 0.0001]);
  expect(utsValues({ floats, colors: {} }, true).Steps).toEqual([0.7, 0.2, 0, 0.0001]);
});

test('uts requests a clipping mask only when the base alpha is not the mask', () => {
  const colors = { _Emissive_Color: [0.2, 0, 0, 1], _HighColor: [0, 0, 0, 1] };
  const variant = { mode: 'transparent', outline: false, graded: false, ring: false };
  const floats = { _Use_BaseAs1st: 1, _Use_1stAs2nd: 1, _IsBaseMapAlphaAsClippingMask: 1 };
  const shared = ['_Set_1st_ShadePosition', '_Set_2nd_ShadePosition', '_Set_HighColorMask', '_Emissive_Tex'];
  expect(utsTextureNames({ floats, colors }, variant)).toEqual(['_MainTex', ...shared]);
  expect(utsTextureNames({ floats: { ...floats, _IsBaseMapAlphaAsClippingMask: 0 }, colors }, variant)).toEqual(['_MainTex', '_ClippingMask', ...shared]);
  expect(utsTextureNames({ floats, colors }, { ...variant, mode: 'opaque', outline: true })).toEqual(['_MainTex', ...shared, '_Outline_Sampler']);
});

test('built lilToon shader names map to their source files', () => {
  const names = ['lilToon', 'Hidden/lilToonOutline', 'Hidden/lilToonTwoPassTransparentOutline', 'Hidden/lilToonLiteCutout', '_lil/lilToonMulti', 'Hidden/lilToonRefraction', '_lil/[Optional] lilToonOutlineOnlyCutout', 'Hidden/lilToonFurCutout'];
  expect(names.map(lilShaderAlias)).toEqual(['lts', 'lts_o', 'lts_trans_o', 'ltsl_cutout', 'ltsmulti', 'lts_ref', 'lts_cutout_oo', 'lts_fur_cutout']);
  expect(['Standard', 'lilToon/Other', ''].map(lilShaderAlias)).toEqual([null, null, null]);
});

test('toon plugins attach to a material and expose their textures', () => {
  const scene = new Scene(new NullEngine());
  const entry = { texture: new Texture(null, scene), transform: [1, 1, 0, 0], srgb: true };
  const defines = {};
  const uts = addUts(new StandardMaterial('a', scene), { floats: {}, colors: { _Emissive_Color: [1, 1, 1, 1] } }, { _MainTex: entry, _Emissive_Tex: entry }, { mode: 'transparent', outline: false, graded: false, ring: false });
  uts.prepareDefines(defines);
  expect([defines.UTS_TOON, defines.UTS_TRANSPARENT, defines.UTS_OPAQUE, defines.UTS_TEX_GLOW, defines.UTS_TEX_CAP]).toEqual([true, true, false, true, false]);
  expect(uts.hasTexture(entry.texture)).toBe(true);
  const lil = addLilToon(new StandardMaterial('b', scene), { floats: {}, colors: {} }, { _MainTex: entry }, { mode: 'cutout', outline: false, lite: true });
  lil.prepareDefines(defines);
  expect([defines.LIL_TOON, defines.LIL_LITE, defines.LIL_OPAQUE]).toEqual([true, true, false]);
  for (const plugin of [uts, lil]) expect(plugin.getCustomCode('fragment').CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).not.toContain('undefined');
});

test('stencils come from the uts shader variant or its stored state', () => {
  expect(utsStencil('Toon_DoubleShadeWithFeather_StencilMask', { _StencilNo: 3 })).toEqual({ ref: 3, compare: 8, pass: 2, fail: 2 });
  expect(utsStencil('Toon_ShadingGradeMap_TransClipping_StencilOut', {})).toEqual({ ref: 1, compare: 6, pass: 0, fail: 0 });
  expect(utsStencil('UnityToon', { _StencilMode: 1, _StencilNo: 2, _StencilComp: 6 })).toEqual({ ref: 2, compare: 6, pass: 0, fail: 0 });
  expect(utsStencil('UnityToon', { _StencilMode: 0, _StencilComp: 8 })).toBeNull();
  expect(utsStencil('Toon_DoubleShadeWithFeather', { _StencilNo: 3 })).toBeNull();
});

test('a stencil test that nothing can satisfy is dropped', () => {
  const lil = (floats) => ({ name: 'm', shader: 'lts_o', render_queue: -1, keywords: [], floats, colors: {}, textures: {} });
  const outside = lil({ _StencilRef: 0, _StencilComp: 6 });
  const inside = lil({ _StencilRef: 2, _StencilComp: 3 });
  const masked = lil({ _StencilRef: 2, _StencilComp: 6 });
  const writer = lil({ _StencilRef: 2, _StencilComp: 8, _StencilPass: 2 });
  for (const source of [outside, inside]) {
    expect(usableStencil(source, [source, masked])).toBeNull();
    expect(usableStencil(source, [source, writer])?.compare).toBe(source.floats._StencilComp);
  }
  expect(usableStencil(masked, [masked])?.ref).toBe(2);
});

test('stencilled materials and their outlines share a queue', () => {
  const scene = new Scene(new NullEngine());
  const plain = new StandardMaterial('plain', scene);
  applyStencil(plain, { ref: 1, compare: 8, pass: 0, fail: 0 });
  expect([plain.stencil.enabled, !!plain.needAlphaBlending()]).toEqual([false, false]);
  const mask = new StandardMaterial('mask', scene);
  mask.metadata = { unityQueue: 2449 };
  applyStencil(mask, { ref: 5, compare: 8, pass: 2, fail: 2 });
  const { enabled, funcRef, func, opStencilDepthPass } = mask.stencil;
  expect([enabled, funcRef, func, opStencilDepthPass, mask.needAlphaBlending(), mask.forceDepthWrite]).toEqual([true, 5, 519, 7681, true, true]);
  const hull = new StandardMaterial('hull', scene);
  copyStencil(mask, hull);
  expect([hull.stencil.funcRef, hull.metadata.unityQueue, hull.needAlphaBlending()]).toEqual([5, 2449, true]);
});

test('transparent parts follow the render queue before the distance', () => {
  const part = (unityQueue, distance) => ({ getMaterial: () => ({ metadata: { unityQueue } }), _alphaIndex: 0, _distanceToCamera: distance });
  const [mask, far, near, last] = [part(2449, 1), part(2450, 9), part(2450, 2), part(undefined, 20)];
  expect([last, near, far, mask].sort(compareUnityQueue)).toEqual([mask, far, near, last]);
  const opaque = { mode: 'opaque', outline: true, graded: false, ring: false };
  expect(['Toon_DoubleShadeWithFeather', 'Toon_DoubleShadeWithFeather_StencilMask', 'Toon_DoubleShadeWithFeather_StencilOut'].map((name) => utsQueue(name, opaque))).toEqual([2000, 2449, 2450]);
  expect(utsQueue('97b7edb5fc0f5744c9b264c2224a0b1e', { ...opaque, mode: 'transparent' })).toBe(3000);
  expect(lilQueue('lts_trans_o', { mode: 'transparent', outline: true, lite: false })).toBe(2460);
});

test('reflection and animated emission are enabled by the material', () => {
  const scene = new Scene(new NullEngine());
  const entry = { texture: new Texture(null, scene), transform: [1, 1, 0, 0], srgb: false };
  const floats = { _UseReflection: 1, _Reflectance: 0.04 };
  expect(lilTextureNames({ floats, colors: {} }, { mode: 'opaque', outline: false, lite: false })).toEqual(['_MainTex', '_SmoothnessTex', '_MetallicGlossMap', '_ReflectionColorTex']);
  expect(lilTextureNames({ floats, colors: {} }, { mode: 'opaque', outline: false, lite: true })).toEqual(['_MainTex']);
  expect(lilValues({ floats, colors: {} }, false).ShineTone[2]).toBeCloseTo(0.0031, 4);
  const variant = { mode: 'opaque', outline: false, graded: false, ring: false };
  const colors = { _Emissive_Color: [1, 1, 1, 1] };
  const flags = (keywords) => {
    const defines = {};
    addUts(new StandardMaterial('glow', scene), { floats: {}, colors, keywords }, { _MainTex: entry }, variant).prepareDefines(defines);
    return [defines.UTS_GLOW, defines.UTS_FLOW];
  };
  expect(flags(['_EMISSIVE_ANIMATION'])).toEqual([true, true]);
  expect(flags(['_EMISSIVE_SIMPLE'])).toEqual([true, false]);
});
