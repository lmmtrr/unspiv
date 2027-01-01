import { afterEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Constants } from '@babylonjs/core/Engines/constants';
import { Scene } from '@babylonjs/core/scene';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { LayeredToonPlugin } from '../src/lib/extensions/model3d/uv/layered_toon.ts';
import { addShaderStyles, asShaderStyle, setShaderStyle } from '../src/lib/extensions/model3d/uv/shader_style.ts';

const pluginOf = (material) => /** @type {any} */ (material.pluginManager?.getPlugin('ModelStyle') ?? null);

const setup = () => {
  const scene = new Scene(new NullEngine());
  const mesh = MeshBuilder.CreateBox('part', { size: 1 }, scene);
  return { scene, mesh };
};

afterEach(() => {
  state.shaderStyle = 'original';
});

test('falls back to the original look for unknown saved values', () => {
  expect(asShaderStyle('cel')).toBe('cel');
  expect(asShaderStyle('missing')).toBe('original');
  expect(asShaderStyle(undefined)).toBe('original');
});

test('adds the switch once to every lit material and leaves drawn outlines alone', () => {
  const { scene, mesh } = setup();
  const lit = new StandardMaterial('lit', scene);
  const pbr = new PBRMaterial('pbr', scene);
  const line = new StandardMaterial('line', scene);
  line.disableLighting = true;
  const multi = new MultiMaterial('multi', scene);
  multi.subMaterials = [lit, pbr, line, null];
  mesh.material = multi;
  addShaderStyles([mesh]);
  const first = pluginOf(lit);
  addShaderStyles([mesh]);
  expect(first).not.toBeNull();
  expect(pluginOf(lit)).toBe(first);
  expect(pluginOf(pbr)).not.toBeNull();
  expect(pluginOf(line)).toBeNull();
});

test('switches loaded materials but keeps overlays and native layered shading', () => {
  const { scene, mesh } = setup();
  const plain = new StandardMaterial('plain', scene);
  const overlay = new StandardMaterial('overlay', scene);
  overlay.alphaMode = Constants.ALPHA_ADD;
  const native = new StandardMaterial('native', scene);
  new LayeredToonPlugin(native);
  const multi = new MultiMaterial('multi', scene);
  multi.subMaterials = [plain, overlay, native];
  mesh.material = multi;
  addShaderStyles([mesh]);
  const styles = () => [plain, overlay, native].map((material) => pluginOf(material).style);
  setShaderStyle([scene], 'cel');
  expect(styles()).toEqual(['cel', 'original', 'original']);
  setShaderStyle([scene], 'soft');
  expect(styles()).toEqual(['soft', 'original', 'soft']);
  setShaderStyle([scene], 'original');
  expect(styles()).toEqual(['original', 'original', 'original']);
});
