import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Material } from '@babylonjs/core/Materials/material';
import { Scene } from '@babylonjs/core/scene';
import { buildUnrealMeshes } from '../src/lib/extensions/model3d/uv/engines/unreal/scene.ts';

const base = { path: 'eye', width: 2, height: 1, pixels: new Uint8Array([200, 200, 200, 0, 50, 60, 70, 255]) };

function build(params) {
  const scene = new Scene(new NullEngine());
  const info = { blend_mode: 'BLEND_Translucent', shading_model: 'MSM_LimitedLit', parents: [], scalars: [], vectors: [], textures: params.map((name) => ({ name, texture: name })) };
  const slot = (name) => ({ slot_name: name, material: name, info, baseColor: 'eye' });
  const mesh = {
    id: 'm', path: 'm', name: 'm', isStatic: true, bones: [], sockets: [], physicsBones: [],
    materials: [slot('shine'), slot('cover')],
    sections: [{ material_index: 0, first_index: 0, index_count: 3 }, { material_index: 1, first_index: 3, index_count: 3 }],
    positions: new Float32Array(18), normals: new Float32Array(18), uvs: new Float32Array([0.2, 0.5, 0.2, 0.5, 0.2, 0.5, 0.8, 0.5, 0.8, 0.5, 0.8, 0.5]),
    indices: new Uint32Array([0, 1, 2, 3, 4, 5]), skinIndices: new Uint32Array(24), skinWeights: new Float32Array(24),
    morphNames: [], morphCounts: [], morphData: new Float32Array(),
  };
  const files = [{ objects: [{ SkinnedMeshRenderer: { path_id: 'm' } }], engineData: { sockets: [], animations: [], meshes: [mesh], textures: [base] } }];
  return buildUnrealMeshes(scene, files)[0].material.subMaterials;
}

test('the invisible part of a lens is drawn as a highlight over the lens', () => {
  const [shine, cover] = build(['BaseMap', 'MatcapMap']);
  expect(shine.useAlphaFromDiffuseTexture).toBe(false);
  expect(shine.disableLighting).toBe(true);
  expect(cover.transparencyMode).toBe(Material.MATERIAL_OPAQUE);
  expect(cover.disableDepthWrite).toBe(true);
});

test('other translucent materials keep their alpha', () => {
  const [clear, solid] = build(['BaseMap']);
  expect(clear.useAlphaFromDiffuseTexture).toBe(true);
  expect(solid.disableDepthWrite).toBe(false);
});
