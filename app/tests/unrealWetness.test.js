import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { MaterialDefines } from '@babylonjs/core/Materials/materialDefines';
import { buildUnrealMeshes } from '../src/lib/extensions/model3d/uv/engines/unreal/scene.ts';
import { WET_CLING_KIND } from '../src/lib/extensions/model3d/uv/wet/plugin.ts';
import {
  computeWetCling,
  isClothWetTarget,
  pickCharacterSkinColor,
  sampleSkinColor,
} from '../src/lib/extensions/model3d/uv/engines/unreal/wetness.ts';
import { isHairMaterial, skinMaterialRole, wetPattern, wetSettings } from '../src/lib/extensions/model3d/uv/wet/settings.ts';

const info = (textures = {}, scalars = {}, vectors = {}, parents = [], name = 'MI_Test') => ({
  name,
  parents,
  textures: Object.entries(textures).map(([param, texture]) => ({ name: param, texture })),
  scalars: Object.entries(scalars).map(([param, value]) => ({ name: param, value })),
  vectors: Object.entries(vectors).map(([param, value]) => ({ name: param, value })),
  blend_mode: 'BLEND_Masked',
  two_sided: null,
  shading_model: 'MSM_LimitedLit',
  opacity_mask_clip_value: null,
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

test('returns generic wetness settings and disables stain darkening when requested', () => {
  const cloth = wetSettings(false);
  const skinOrHair = wetSettings(true);
  expect(cloth.ink[3]).toBeGreaterThan(0);
  expect(cloth.film[3]).toBeGreaterThan(1);
  expect(skinOrHair.ink).toEqual([0, 0, 0, 0]);
  expect(skinOrHair.film[3]).toBe(1);
  expect(skinOrHair.dropTiling).toEqual(cloth.dropTiling);
});

test('runs water down skin, weaker on the face, and never on cloth or hair', () => {
  expect(wetPattern('skin', false)).toBe(1);
  expect(wetPattern('face', false)).toBeLessThan(1);
  expect(wetPattern('face', false)).toBeGreaterThan(0);
  expect(wetPattern(null, false)).toBe(0);
  expect(wetSettings(false).trailShape[2]).toBe(0);
  expect(wetPattern('skin', true)).toBe(0);
  expect(wetSettings(true, wetPattern(null, true)).trailShape[2]).toBe(0);
});

test('distinguishes clothing slots from skin, face, hair, shoes, gloves, and weapons', () => {
  const bodyMesh = { isStatic: false, name: 'SK_Hero_Body', path: 'Char/Hero/Meshes/SK_Hero_Body' };
  const hairMesh = { isStatic: false, name: 'SK_Hero_Hair', path: 'Char/Hero/Meshes/SK_Hero_Hair' };
  const clothInfo = info({}, {}, {}, ['M_Cloth'], 'MI_Body_A');
  const skinInfo = info({}, {}, {}, ['M_Skin'], 'MI_Skin_A');
  const shoeInfo = info({}, {}, {}, ['M_Shoes'], 'MI_Body_B');
  const hairInfo = info({}, {}, {}, ['M_Hair'], 'MI_Hair_A');

  expect(skinMaterialRole('Skin_A', '/Game/MI_Skin_A', skinInfo)).toBe('skin');
  expect(skinMaterialRole('Face_A', '/Game/MI_Face_A', info({}, {}, {}, ['M_Face']))).toBe('face');
  expect(skinMaterialRole('Skin_C', '/Game/MI_Towel', info({}, {}, {}, ['M_Cloth']))).toBe(null);
  expect(isHairMaterial('Hair', '/Game/MI_Hair_A', hairInfo)).toBe(true);
  expect(isHairMaterial('Body', '/Game/MI_Body_A', clothInfo)).toBe(false);

  expect(isClothWetTarget(bodyMesh, { slot_name: 'Body_A', material: '/Game/MI_Body_A', info: clothInfo })).toBe(true);
  expect(isClothWetTarget(bodyMesh, { slot_name: 'Skin_A', material: '/Game/MI_Skin_A', info: skinInfo })).toBe(false);
  expect(isClothWetTarget(bodyMesh, { slot_name: 'Body_B', material: '/Game/MI_Body_B', info: shoeInfo })).toBe(false);
  expect(isClothWetTarget(bodyMesh, { slot_name: 'Weapon_A', material: '/Game/MI_Pistol', info: clothInfo })).toBe(false);
  expect(isClothWetTarget(hairMesh, { slot_name: 'Body_A', material: '/Game/MI_Body_A', info: clothInfo })).toBe(false);
  expect(isClothWetTarget({ ...bodyMesh, isStatic: true }, { slot_name: 'Body_A', material: '/Game/MI_Body', info: clothInfo })).toBe(false);
});

test('samples linear character skin color and prefers body skin over face', () => {
  expect(sampleSkinColor(fillRgba(32, [120, 130, 140, 255]))).toBe(null);
  const bodySkin = fillRgba(32, [206, 172, 162, 255]);
  const faceSkin = fillRgba(32, [230, 195, 180, 255]);
  const textures = new Map([
    ['/Game/Skin_D', { path: '/Game/Skin_D', width: 8, height: 4, format: 'RGBA8', pixels: bodySkin }],
    ['/Game/Face_D', { path: '/Game/Face_D', width: 8, height: 4, format: 'RGBA8', pixels: faceSkin }],
  ]);
  const picked = pickCharacterSkinColor(
    [
      {
        materials: [
          { slot_name: 'Face_A', material: '/Game/MI_Face', baseColor: '/Game/Face_D', info: info({}, {}, {}, ['M_Face']) },
          { slot_name: 'Skin_A', material: '/Game/MI_Skin', baseColor: '/Game/Skin_D', info: info({}, {}, {}, ['M_Skin']) },
        ],
      },
    ],
    (p) => (p ? textures.get(p) : undefined),
  );
  expect(picked?.[0]).toBeCloseTo((206 / 255) ** 2.2, 4);
  expect(picked?.[1]).toBeCloseTo((172 / 255) ** 2.2, 4);
  expect(picked?.[2]).toBeCloseTo((162 / 255) ** 2.2, 4);
});

test('computes body-clinging vertex weights while excluding gloves, loose skirts, and distant attachments', () => {
  const bone = (name, parent, y) => ({ name, parent, rotation: [0, 0, 0, 1], translation: [0, y, 0], scale: [1, 1, 1] });
  const bones = [
    bone('root', -1, 0),
    bone('pelvis', 0, 0.9),
    bone('spine_01', 1, 0.2),
    bone('neck_01', 2, 0.35),
    bone('head', 3, 0.15),
    bone('lowerarm_r', 2, 0),
    bone('hand_r', 5, -0.25),
    bone('thigh_l', 1, 0),
    bone('calf_l', 7, -0.45),
    bone('foot_l', 8, -0.45),
    bone('dyn_skirt1_01_l', 1, -0.1),
  ];
  const positions = new Float32Array([
    0.08, 1.2, 0,
    0.05, 0.7, 0,
    0.05, 0.85, 0,
    0.05, 0.02, 0,
    0.55, 1.2, 0,
  ]);
  const skinIndices = new Uint32Array([
    2, 0, 0, 0,
    7, 10, 0, 0,
    6, 0, 0, 0,
    9, 0, 0, 0,
    2, 0, 0, 0,
  ]);
  const skinWeights = new Float32Array([
    1, 0, 0, 0,
    0.5, 0.5, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ]);
  const cling = computeWetCling(bones, positions, skinIndices, skinWeights);
  expect(cling).not.toBe(null);
  expect(cling[0]).toBeCloseTo(1, 5);
  expect(cling[1]).toBeCloseTo(0.5, 5);
  expect(cling[2]).toBe(0);
  expect(cling[3]).toBe(0);
  expect(cling[4]).toBe(0);
});

test('attaches wetCling, enables skin see-through only on clothing, and disables stain on skin and hair', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const bones = [
    { name: 'pelvis', parent: -1, rotation: [0, 0, 0, 1], translation: [0, 0.9, 0], scale: [1, 1, 1] },
    { name: 'spine_01', parent: 0, rotation: [0, 0, 0, 1], translation: [0, 0.3, 0], scale: [1, 1, 1] },
  ];
  const positions = new Float32Array([0, 0.9, 0, 0.05, 1.1, 0, -0.05, 1.2, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
  const indices = new Uint32Array([0, 1, 2]);
  const skinIndices = new Uint32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const skinWeights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const bodyInfo = info({ BaseMap: '/Game/Body_D' }, {}, {}, ['M_Base'], 'MI_Body');
  const skinInfo = info({ BaseMap: '/Game/Skin_D' }, {}, {}, ['M_Base'], 'MI_Skin');
  const hairInfo = info({ BaseMap: '/Game/Hair_D' }, {}, {}, ['M_Hair'], 'MI_Hair');

  const meshes = buildUnrealMeshes(scene, [
    {
      name: 'character',
      objects: [{ SkinnedMeshRenderer: { path_id: 'ue:hero', m_Enabled: true } }],
      engineData: {
        envId: 1,
        sockets: [],
        animations: [],
        textures: [
          { path: '/Game/Body_D', width: 4, height: 4, format: 'RGBA8', pixels: fillRgba(16, [235, 235, 240, 255]) },
          { path: '/Game/Skin_D', width: 4, height: 4, format: 'RGBA8', pixels: fillRgba(16, [242, 214, 198, 255]) },
          { path: '/Game/Hair_D', width: 4, height: 4, format: 'RGBA8', pixels: fillRgba(16, [220, 180, 100, 255]) },
        ],
        meshes: [
          {
            id: 'ue:hero',
            isStatic: false,
            name: 'SK_Hero',
            path: 'Game/Hero/SK_Hero',
            version: 'UE5',
            skeleton: null,
            sockets: [],
            physicsBones: [],
            bones,
            materials: [
              { slot_name: 'Body', material: '/Game/MI_Body', baseColor: '/Game/Body_D', info: bodyInfo },
              { slot_name: 'Skin', material: '/Game/MI_Skin', baseColor: '/Game/Skin_D', info: skinInfo },
              { slot_name: 'Hair', material: '/Game/MI_Hair', baseColor: '/Game/Hair_D', info: hairInfo },
            ],
            sections: [
              { material_index: 0, first_index: 0, index_count: 3 },
              { material_index: 1, first_index: 0, index_count: 3 },
              { material_index: 2, first_index: 0, index_count: 3 },
            ],
            positions,
            normals,
            uvs,
            indices,
            skinIndices,
            skinWeights,
            morphNames: [],
            morphCounts: [],
            morphData: new Float32Array(),
          },
        ],
      },
    },
  ]);

  expect(meshes.length).toBe(1);
  expect(meshes[0].isVerticesDataPresent(WET_CLING_KIND)).toBe(true);
  const multi = /** @type {import('@babylonjs/core/Materials/multiMaterial').MultiMaterial} */ (meshes[0].material);
  const bodyPlugin = /** @type {any} */ (multi.subMaterials[0]?.pluginManager?.getPlugin('ModelWet'));
  const skinPlugin = /** @type {any} */ (multi.subMaterials[1]?.pluginManager?.getPlugin('ModelWet'));
  const hairPlugin = /** @type {any} */ (multi.subMaterials[2]?.pluginManager?.getPlugin('ModelWet'));
  expect(bodyPlugin?.settings?.ink[3]).toBeGreaterThan(0);
  expect(skinPlugin?.settings?.ink).toEqual([0, 0, 0, 0]);
  expect(hairPlugin?.settings?.ink).toEqual([0, 0, 0, 0]);

  const bodyDefines = Object.assign(new MaterialDefines(), { DIFFUSE: true });
  const skinDefines = Object.assign(new MaterialDefines(), { DIFFUSE: true });
  const hairDefines = Object.assign(new MaterialDefines(), { DIFFUSE: true });
  bodyPlugin?.prepareDefines(bodyDefines, scene, meshes[0]);
  skinPlugin?.prepareDefines(skinDefines, scene, meshes[0]);
  hairPlugin?.prepareDefines(hairDefines, scene, meshes[0]);
  expect(bodyDefines.MODEL_WET_SKIN).toBe(true);
  expect(skinDefines.MODEL_WET_SKIN).toBe(false);
  expect(hairDefines.MODEL_WET_SKIN).toBe(false);
  scene.dispose();
  engine.dispose();
});
