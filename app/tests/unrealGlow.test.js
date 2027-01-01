import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { buildUnrealMeshes } from '../src/lib/extensions/model3d/uv/engines/unreal/scene.ts';
import { unrealLoadedFile } from '../src/lib/extensions/model3d/uv/engines/unreal/loader.ts';
import { addShaderStyles } from '../src/lib/extensions/model3d/uv/shader_style.ts';
import { pickGlowLayers } from '../src/lib/extensions/model3d/uv/engines/unreal/materials.ts';

const material = (over = {}) => /** @type {any} */ ({
  textures: [{ name: 'BaseColorMap', texture: 'base' }, { name: '00_GlowTexture', texture: 'spot' }, { name: '01_GlowTexture', texture: 'dome' }],
  scalars: [{ name: '00_Glow_mult', value: 2 }, { name: '00_Glow_pow', value: 3 }, { name: '01_Glow_mult', value: 0 }],
  vectors: [
    { name: '00_Glow Color', value: [0.5, 0.25, 1, 1] },
    { name: '00_texcoord tiling and offset', value: [1, 2, 0.1, -0.1] },
    { name: '01_Glow Color', value: [1, 1, 1, 1] },
    { name: '01_texcoord tiling and offset', value: [1, 1, 0, 0] },
  ],
  ...over,
});

test('numbered glow parameters become layers and zero strength is dropped', () => {
  expect(pickGlowLayers(material())).toEqual([{ texture: 'spot', tiling: [1, 2, 0.1, -0.1], color: [1, 0.5, 2], power: 3 }]);
});

test('a glow without its own placement is ignored', () => {
  expect(pickGlowLayers(material({ vectors: [{ name: '01_texcoord tiling and offset', value: [1, 1, 0, 0] }] }))).toEqual([]);
  expect(pickGlowLayers(material({ textures: [{ name: 'GlowTexture', texture: 'spot' }] }))).toEqual([]);
});

test('the glow is added after the display style has repainted the surface', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  new FreeCamera('c', new Vector3(0, 0, -5), scene);
  new HemisphericLight('l', Vector3.Up(), scene);
  const tex = (path) => ({ path, width: 1, height: 1, format: 'RGBA8', pixels: new Uint8Array([255, 255, 255, 255]) });
  const info = { name: 'e', parents: [], textures: [{ name: 'BaseColorMap', texture: 'b' }, { name: '00_GlowTexture', texture: 'g' }], scalars: [{ name: '00_Glow_mult', value: 2 }], vectors: [], blend_mode: 'BLEND_Opaque', two_sided: null, shading_model: 'MSM_Subsurface', opacity_mask_clip_value: null };
  const mesh = /** @type {any} */ ({ id: 'ue:e', isStatic: false, name: 'e', path: 'e', version: '', skeleton: null, sockets: [], physicsBones: [], bones: [{ name: 'r', parent: -1, rotation: [0, 0, 0, 1], translation: [0, 0, 0], scale: [1, 1, 1] }],
    materials: [{ slot_name: 'eye', material: 'e', info, baseColor: 'b', glows: [{ texture: 'g', tiling: [1, 1, 0, 0], color: [1, 1, 1], power: 2 }] }], sections: [{ material_index: 0, first_index: 0, index_count: 3 }],
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1]), uvs: new Float32Array(6), uvs2: new Float32Array(6), indices: new Uint32Array([0, 1, 2]), skinIndices: new Uint32Array(12), skinWeights: new Float32Array(12).fill(0.25), morphNames: [], morphCounts: [], morphData: new Float32Array() });
  const file = unrealLoadedFile({ envId: 1, meshes: [mesh], sockets: [], textures: [tex('b'), tex('g')], animations: [], errors: [], needsMappings: false }, 'n', 'unreal');
  const [m] = buildUnrealMeshes(scene, [file]);
  addShaderStyles([m]);
  const manager = /** @type {any} */ (/** @type {any} */ (m.material).subMaterials[0].pluginManager);
  const names = manager._plugins.map((/** @type {any} */ plugin) => plugin.getClassName());
  expect(names.indexOf('UnrealGlowPlugin')).toBeGreaterThan(names.indexOf('ShaderStylePlugin'));
  expect(names).toContain('ShaderStylePlugin');
  engine.dispose();
});
