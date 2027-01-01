import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { applyOutlines } from '../src/lib/extensions/model3d/uv/outline.ts';

test('the outline setting reaches outline slots and edged materials, and leaves the rest alone', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const [body, line, edge, plain] = ['body', 'line', 'edge', 'plain'].map((name) => /** @type {any} */ (new StandardMaterial(name, scene)));
  line.metadata = { isOutline: true };
  edge.renderOutline = true;
  plain.renderOutline = false;
  const multi = new MultiMaterial('multi', scene);
  multi.subMaterials = [body, line, null];
  const meshes = [multi, edge, plain, null].map((material, i) => Object.assign(new Mesh(`part${i}`, scene), { material }));
  const seen = () => [body.disableColorWrite, line.disableColorWrite, line.disableDepthWrite, edge.renderOutline, plain.renderOutline];
  applyOutlines(scene, meshes, false);
  expect(seen()).toEqual([false, true, true, false, false]);
  applyOutlines(scene, meshes, false);
  applyOutlines(scene, meshes, true);
  expect(seen()).toEqual([false, false, false, true, false]);
  scene.dispose();
  engine.dispose();
});
