import { afterEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { MaterialDefines } from '@babylonjs/core/Materials/materialDefines';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { Matrix } from '@babylonjs/core/Maths/math.vector';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { RAIN_ENTITIES, RAIN_REFS } from '../src/lib/extensions/model3d/uv/wet/rain.ts';
import { canGetWet, restScale, setWetness, WET_CLING_KIND } from '../src/lib/extensions/model3d/uv/wet/plugin.ts';
import { addUnityRain, addUnityWet, buildSkinMask, computeSkeletonWetCling, registerUnitySkinFromTexture, unityWetRole, unityWetSettings, wetMaskSlots, withoutShaderSuffix } from '../src/lib/extensions/model3d/uv/wet/unity.ts';

const info = (name, extra = {}) => ({ name, keywords: [], floats: {}, colors: {}, normal: null, emission: null, rmo: null, shade: null, shadeTint: null, ramp: null, blend: null, shaderName: '', onlyGlows: false, layered: null, masksGlow: false, glowMask: null, ...extra });

afterEach(() => {
  state.wetness = 0;
  state.wetClock = null;
});

test('sorts Unity materials by name and keeps unclear bodies free of streams', () => {
  expect(unityWetRole(info('Hero_Skin'))).toBe('skin');
  expect(unityWetRole(info('m_face'))).toBe('face');
  expect(unityWetRole(info('HairFront'))).toBe('hair');
  expect(unityWetRole(info('m_skirt'))).toBe('cloth');
  expect(unityWetRole(info('m_body'))).toBe('mixed');
  expect(unityWetRole(info('m_eye'))).toBe(null);
  expect(unityWetRole(info('m_body', { onlyGlows: true }))).toBe(null);
  expect(unityWetSettings('skin').trailShape[2]).toBe(1);
  for (const role of ['mixed', 'cloth', 'hair']) expect(unityWetSettings(role).trailShape[2]).toBe(0);
  expect(unityWetSettings('mixed').ink[3]).toBeLessThan(unityWetSettings('cloth').ink[3]);
});

test('ignores the shader name glued to the end of a material name', () => {
  const shaderName = 'Studio/Character/Uber';
  expect(unityWetRole(info('m_body_skinuber', { shaderName }))).toBe('skin');
  expect(unityWetRole(info('m_body_skinuber'))).toBe('mixed');
  expect(unityWetRole(info('m_faceuber', { shaderName }))).toBe('face');
  expect(unityWetRole(info('m_body_uber', { shaderName }))).toBe('mixed');
  expect(withoutShaderSuffix({ name: 'm_body_skin', shaderName: 'Studio/Skin' })).toBe('m_body_skin');
  expect(withoutShaderSuffix({ name: 'uber', shaderName })).toBe('uber');
});

test('reads the part of character shaders that number their parts', () => {
  const part = (type) => unityWetRole(info('m_part', { layered: {}, floats: { _ShaderType: type } }));
  expect(part(9)).toBe('face');
  expect(part(8)).toBe('hair');
  expect(part(4)).toBe(null);
  expect(part(0)).toBe('mixed');
});

test('wets only skinned Unity meshes and gives meshes that share a material their own rain', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const material = new StandardMaterial('m', scene);
  material.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([255, 220, 210, 255]), 1, 1, scene);
  addUnityWet(material, info('m_skin'));
  const plugin = /** @type {any} */ (material.pluginManager?.getPlugin('ModelWet'));
  const prop = MeshBuilder.CreateBox('prop', { size: 0.1 }, scene);
  prop.material = material;
  expect(canGetWet(scene)).toBe(false);
  const meshes = [1, 100].map((scale) => {
    const mesh = MeshBuilder.CreateBox('part', { size: 0.1 / scale, updatable: true }, scene);
    mesh.scaling.setAll(scale);
    mesh.computeWorldMatrix(true);
    mesh.material = material;
    mesh.skeleton = new Skeleton('s', `s${scale}`, scene);
    new Bone('root', mesh.skeleton, null, Matrix.Identity());
    const count = mesh.getTotalVertices();
    mesh.setVerticesData('matricesIndices', new Float32Array(count * 4));
    mesh.setVerticesData('matricesWeights', Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 1)));
    addUnityRain(mesh, scene);
    return mesh;
  });
  expect(canGetWet(scene)).toBe(true);
  expect(plugin.registerForExtraEvents).toBe(true);
  const isWet = (mesh) => {
    const defines = Object.assign(new MaterialDefines(), { DIFFUSE: true });
    plugin.prepareDefines(defines, scene, mesh);
    return defines.MODEL_WET;
  };
  expect(isWet(meshes[0])).toBe(false);
  setWetness(scene, 0.8);
  expect(isWet(meshes[0])).toBe(true);
  expect(isWet(prop)).toBe(false);
  for (let t = 0; t < 1; t += 1 / 30) {
    state.wetClock = t;
    scene.onBeforeRenderObservable.notifyObservers(scene);
  }
  const bound = meshes.map((mesh) => {
    const got = {};
    const buffer = { updateFloat4: (_, ...v) => (got.scale = v[2]), setTexture: (_, texture) => (got.texture = texture) };
    plugin.hardBindForSubMesh(buffer, scene, engine, mesh.subMeshes[0]);
    return got;
  });
  expect(bound[0].texture).toBeDefined();
  expect(bound[0].texture).not.toBe(bound[1].texture);
  expect(bound[0].scale).toBe(1);
  expect(bound[1].scale).toBeCloseTo(100, 3);
  expect(restScale(meshes[1], null)).toBeCloseTo(100, 3);
  const observers = scene.onBeforeRenderObservable.observers.length;
  meshes[0].dispose();
  expect(scene.onBeforeRenderObservable.observers.filter((o) => !o._willBeUnregistered).length).toBeLessThan(observers);
  scene.dispose();
  engine.dispose();
});

test('skips the drop simulation at full wetness but still measures the mesh for the wet look', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const material = new StandardMaterial('m', scene);
  material.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([255, 220, 210, 255]), 1, 1, scene);
  addUnityWet(material, info('m_skin'));
  const plugin = /** @type {any} */ (material.pluginManager?.getPlugin('ModelWet'));
  const mesh = MeshBuilder.CreateBox('part', { size: 0.001, updatable: true }, scene);
  mesh.scaling.setAll(100);
  mesh.computeWorldMatrix(true);
  mesh.material = material;
  mesh.skeleton = new Skeleton('s', 's', scene);
  new Bone('root', mesh.skeleton, null, Matrix.Identity());
  mesh.setVerticesData('matricesIndices', new Float32Array(mesh.getTotalVertices() * 4));
  addUnityRain(mesh, scene);
  const play = (wetness) => {
    setWetness(scene, wetness);
    for (let t = 0; t < 1; t += 1 / 30) {
      state.wetClock = t;
      scene.onBeforeRenderObservable.notifyObservers(scene);
    }
    const got = {};
    plugin.hardBindForSubMesh({ updateFloat4: (_, ...v) => (got.state = v), setTexture: (_, texture) => (got.width = texture.getSize().width) }, scene, engine, mesh.subMeshes[0]);
    return got;
  };
  const gloss = play(1);
  expect(gloss.width).toBe(1);
  expect(gloss.state[0]).toBe(1);
  expect(gloss.state[2]).toBeCloseTo(100, 3);
  expect(play(0.99).width).toBeGreaterThan(1);
  scene.dispose();
  engine.dispose();
});

const maskSource = (scene, isSkin) => {
  const rgba = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < 64 * 64; i++) rgba[i * 4 + 3] = isSkin(i % 64, Math.floor(i / 64)) ? 255 : 0;
  return { texture: RawTexture.CreateRGBATexture(rgba, 64, 64, scene), rgba, width: 64, height: 64, channel: 3 };
};

test('puts drops only on the skin part of a body that shares one material with its clothes', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const body = info('m_body', { layered: { shade: {} }, floats: { _ShaderType: 0 } });
  const build = (source, material = body) => {
    const mat = new StandardMaterial('m', scene);
    mat.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([255, 220, 210, 255]), 1, 1, scene);
    addUnityWet(mat, material, { skin: wetMaskSlots(material).skin && source });
    return { mat, plugin: /** @type {any} */ (mat.pluginManager?.getPlugin('ModelWet')) };
  };
  expect(build(maskSource(scene, () => true)).plugin.skinMask).toBe(null);
  expect(build(maskSource(scene, () => false)).plugin.rainWeight).toBe(0);
  expect(build(maskSource(scene, (x) => x < 32), info('m_body')).plugin.skinMask).toBe(null);
  const { mat, plugin } = build(maskSource(scene, (_, y) => y < 32));
  expect(plugin.pattern).toBe(0);
  expect(plugin.rainWeight).toBe(1);
  const mesh = MeshBuilder.CreateCylinder('body', { height: 0.6, diameter: 0.2, tessellation: 24, subdivisions: 20 }, scene);
  const positions = mesh.getVerticesData('position') ?? [];
  mesh.setVerticesData('uv', Float32Array.from({ length: (positions.length / 3) * 2 }, (_, i) => (i % 2 ? positions[(i >> 1) * 3 + 1] / 0.6 * 0.9 + 0.5 : 0.5)));
  mesh.material = mat;
  mesh.skeleton = new Skeleton('s', 's', scene);
  new Bone('root', mesh.skeleton, null, Matrix.Identity());
  addUnityRain(mesh, scene);
  setWetness(scene, 0.99);
  let drops = 0;
  let highest = -1;
  for (let t = 0; t < 4; t += 1 / 30) {
    state.wetClock = t;
    scene.onBeforeRenderObservable.notifyObservers(scene);
  }
  const got = {};
  plugin.hardBindForSubMesh({ updateFloat4() {}, setTexture: (name, texture) => (got[name] = texture) }, scene, engine, mesh.subMeshes[0]);
  expect(got.wetMaskSampler).toBe(plugin.skinMask.texture);
  const data = got.wetRainSampler._texture._bufferView;
  for (let i = RAIN_ENTITIES * 4; i < RAIN_REFS * 4; i += 8) {
    if (!(data[i + 3] > 0)) continue;
    drops++;
    highest = Math.max(highest, data[i + 1]);
  }
  expect(drops).toBeGreaterThan(20);
  expect(highest).toBeLessThan(0.035);
  scene.dispose();
  engine.dispose();
});

test('looks up the skin mask through the base texture transform', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const base = RawTexture.CreateRGBATexture(new Uint8Array(4), 1, 1, scene);
  const mask = buildSkinMask(maskSource(scene, (x) => x < 32), base);
  expect([mask?.at(0.2, 0.5), mask?.at(0.7, 0.5), mask?.at(1.2, 0.5)]).toEqual([1, 0, 1]);
  base.uOffset = 0.5;
  expect([mask?.at(0.2, 0.5), mask?.at(0.7, 0.5)]).toEqual([0, 1]);
  scene.dispose();
  engine.dispose();
});

test('takes metal from the known shader slots only', () => {
  const metallic = { m_Width: 1 };
  const def = { m_Width: 2 };
  expect(wetMaskSlots(info('m_body', { metallic })).metal).toEqual({ meta: metallic, channel: 0, alpha: false });
  expect(wetMaskSlots(info('m_body', { rmo: metallic })).metal).toBe(null);
  expect(wetMaskSlots(info('m_face', { metallic })).metal).toBe(null);
  const part = (type) => wetMaskSlots(info('m_part', { layered: { def }, floats: { _ShaderType: type } })).metal;
  expect(part(0)).toEqual({ meta: def, channel: 2, alpha: true });
  expect(part(8)?.meta).toBe(def);
  expect(part(9)).toBe(null);
});

test('keeps skin rain and metal beads apart on one material', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const band = (channel, from, to) => {
    const rgba = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) rgba[i * 4 + channel] = Math.floor(i / 64) >= from && Math.floor(i / 64) < to ? 255 : 0;
    return { texture: RawTexture.CreateRGBATexture(rgba, 64, 64, scene), rgba, width: 64, height: 64, channel };
  };
  const mat = new StandardMaterial('m', scene);
  mat.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([200, 200, 200, 255]), 1, 1, scene);
  addUnityWet(mat, info('m_body'), { skin: band(3, 0, 20), metal: band(2, 40, 64) });
  const plugin = /** @type {any} */ (mat.pluginManager?.getPlugin('ModelWet'));
  const mesh = MeshBuilder.CreateCylinder('body', { height: 0.6, diameter: 0.2, tessellation: 24, subdivisions: 30, cap: 0 }, scene);
  const positions = mesh.getVerticesData('position') ?? [];
  mesh.setVerticesData('uv', Float32Array.from({ length: (positions.length / 3) * 2 }, (_, i) => (i % 2 ? (positions[(i >> 1) * 3 + 1] / 0.6) * 0.9 + 0.5 : 0.5)));
  mesh.material = mat;
  mesh.skeleton = new Skeleton('s', 's', scene);
  new Bone('root', mesh.skeleton, null, Matrix.Identity());
  addUnityRain(mesh, scene);
  setWetness(scene, 0.99);
  for (let t = 0; t < 4; t += 1 / 30) {
    state.wetClock = t;
    scene.onBeforeRenderObservable.notifyObservers(scene);
  }
  const bound = {};
  const vectors = {};
  const buffer = { updateFloat4: (name, ...v) => (vectors[name] = v), setTexture: (name, texture) => (bound[name] = texture) };
  plugin.bindForSubMesh(buffer, scene);
  plugin.hardBindForSubMesh(buffer, scene, engine, mesh.subMeshes[0]);
  expect(vectors.wetMaskChannel).toEqual([0, 0, 0, 1]);
  expect(vectors.wetMetalChannel).toEqual([0, 0, 1, 0]);
  expect(bound.wetMetalSampler).toBe(plugin.metalMask.texture);
  const data = bound.wetRainSampler._texture._bufferView;
  const count = { skin: 0, metal: 0, cloth: 0 };
  for (let i = RAIN_ENTITIES * 4; i < RAIN_REFS * 4; i += 8) {
    if (!(data[i + 3] > 0)) continue;
    const row = ((data[i + 1] / 0.6) * 0.9 + 0.5) * 64;
    const place = row < 23 ? 'skin' : row > 37 ? 'metal' : 'cloth';
    count[place]++;
  }
  expect(count.skin).toBeGreaterThan(10);
  expect(count.metal).toBeGreaterThan(5);
  expect(count.cloth).toBe(0);
  scene.dispose();
  engine.dispose();
});

const fillRgba = (count, [r, g, b, a = 255]) => {
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
};

test('attaches wetCling on Unity cloth meshes, skips non-cloth meshes, and propagates skin color in any order', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);

  const clothMat = new StandardMaterial('cloth', scene);
  clothMat.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([240, 240, 245, 255]), 1, 1, scene);
  addUnityWet(clothMat, info('m_shirt'));
  const clothPlugin = /** @type {any} */ (clothMat.pluginManager?.getPlugin('ModelWet'));

  const skinMat = new StandardMaterial('skin', scene);
  skinMat.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([220, 185, 170, 255]), 1, 1, scene);
  addUnityWet(skinMat, info('m_skin'));
  const skinPlugin = /** @type {any} */ (skinMat.pluginManager?.getPlugin('ModelWet'));

  const skeleton = new Skeleton('s', 's', scene);
  const pelvis = new Bone('pelvis', skeleton, null, Matrix.Translation(0, 0.9, 0));
  const spine = new Bone('spine_01', skeleton, pelvis, Matrix.Translation(0, 0.3, 0));
  new Bone('neck', skeleton, spine, Matrix.Translation(0, 0.3, 0));

  const body = MeshBuilder.CreateBox('SK_Hero_Body', { size: 0.1 }, scene);
  body.skeleton = skeleton;
  body.material = clothMat;
  const vCount = body.getTotalVertices();
  body.setVerticesData('position', Float32Array.from({ length: vCount * 3 }, (_, i) => (i % 3 === 1 ? 1.2 + (((i / 3) | 0) % 4) * 0.1 : 0.02)));
  body.setVerticesData('matricesIndices', Float32Array.from({ length: vCount * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)));
  body.setVerticesData('matricesWeights', Float32Array.from({ length: vCount * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)));
  addUnityRain(body, scene);

  const head = MeshBuilder.CreateBox('SK_Hero_Head', { size: 0.1 }, scene);
  head.skeleton = skeleton;
  head.material = clothMat;
  head.setVerticesData('matricesIndices', Float32Array.from({ length: head.getTotalVertices() * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)));
  head.setVerticesData('matricesWeights', Float32Array.from({ length: head.getTotalVertices() * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)));
  addUnityRain(head, scene);

  expect(body.isVerticesDataPresent(WET_CLING_KIND)).toBe(true);
  expect(head.isVerticesDataPresent(WET_CLING_KIND)).toBe(false);
  expect(computeSkeletonWetCling(body)?.[0]).toBeCloseTo(1, 5);

  setWetness(scene, 0.8);
  const definesBefore = Object.assign(new MaterialDefines(), { DIFFUSE: true });
  clothPlugin.prepareDefines(definesBefore, scene, body);
  expect(definesBefore.MODEL_WET_SKIN).toBe(false);

  registerUnitySkinFromTexture(scene, info('m_face'), fillRgba(16, [250, 220, 200]), 4, 4);
  const definesFace = Object.assign(new MaterialDefines(), { DIFFUSE: true });
  clothPlugin.prepareDefines(definesFace, scene, body);
  expect(definesFace.MODEL_WET_SKIN).toBe(true);

  registerUnitySkinFromTexture(scene, info('m_skin'), fillRgba(16, [210, 175, 160]), 4, 4);
  const vectors = {};
  clothPlugin.bindForSubMesh({ updateFloat4: (name, ...v) => (vectors[name] = v) }, scene);
  expect(vectors.wetSkin[0]).toBeCloseTo((210 / 255) ** 2.2, 4);
  expect(vectors.wetSkin[1]).toBeCloseTo((175 / 255) ** 2.2, 4);
  expect(vectors.wetSkin[2]).toBeCloseTo((160 / 255) ** 2.2, 4);
  expect(vectors.wetSkin[3]).toBeGreaterThan(0);

  const skinDefines = Object.assign(new MaterialDefines(), { DIFFUSE: true });
  skinPlugin.prepareDefines(skinDefines, scene, body);
  expect(skinDefines.MODEL_WET_SKIN).toBe(false);

  scene.dispose();
  engine.dispose();
});

test('samples skin color from masked skin texels on a combined Unity body material', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const body = info('m_body', { layered: { shade: {} }, floats: { _ShaderType: 0 } });
  const rgba = new Uint8Array(64 * 64 * 4);
  const maskRgba = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < 64 * 64; i++) {
    const isSkin = Math.floor(i / 64) < 32;
    maskRgba[i * 4 + 3] = isSkin ? 255 : 0;
    rgba[i * 4] = isSkin ? 215 : 240;
    rgba[i * 4 + 1] = isSkin ? 180 : 190;
    rgba[i * 4 + 2] = isSkin ? 165 : 150;
    rgba[i * 4 + 3] = 255;
  }
  const mat = new StandardMaterial('m_body', scene);
  mat.diffuseTexture = RawTexture.CreateRGBATexture(rgba, 64, 64, scene);
  addUnityWet(mat, body, { skin: { texture: RawTexture.CreateRGBATexture(maskRgba, 64, 64, scene), rgba: maskRgba, width: 64, height: 64, channel: 3 } });
  const plugin = /** @type {any} */ (mat.pluginManager?.getPlugin('ModelWet'));
  const picked = registerUnitySkinFromTexture(scene, body, rgba, 64, 64, plugin.skinMask);
  expect(picked?.[0]).toBeCloseTo((215 / 255) ** 2.2, 4);
  expect(picked?.[1]).toBeCloseTo((180 / 255) ** 2.2, 4);
  expect(picked?.[2]).toBeCloseTo((165 / 255) ** 2.2, 4);
  const vectors = {};
  plugin.bindForSubMesh({ updateFloat4: (name, ...v) => (vectors[name] = v) }, scene);
  expect(vectors.wetSkin[3]).toBeGreaterThan(0);
  scene.dispose();
  engine.dispose();
});
