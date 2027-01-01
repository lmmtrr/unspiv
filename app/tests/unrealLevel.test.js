import { expect, test } from 'bun:test';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { copyMatrices, frameOfCopies, splitMirrored } from '../src/lib/extensions/model3d/uv/engines/unreal/level.ts';

const copy = (t, s = [1, 1, 1], r = [0, 0, 0, 1]) => [...t, ...r, ...s];
const cube = new Float32Array([-1, -1, -1, 1, 1, 1]);
const mesh = (copies) => /** @type {any} */ ({ positions: cube, copies });

test('mirrored copies end up where their matrix puts them', () => {
  const copies = [...copy([1, 2, 3]), ...copy([4, 5, 6], [-2, 1, 1], [0, Math.SQRT1_2, 0, Math.SQRT1_2])];
  const groups = splitMirrored(copyMatrices(copies));
  expect(groups.map((g) => [g.mirrored, g.matrices.length])).toEqual([[false, 16], [true, 16]]);
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const box = MeshBuilder.CreateBox('box', { size: 2 }, scene);
  box.scaling.x = -1;
  box.thinInstanceSetBuffer('matrix', groups[1].matrices, 16, true);
  box.computeWorldMatrix(true);
  const point = new Vector3(0.5, 0.25, 0.75);
  const drawn = Vector3.TransformCoordinates(point, box.thinInstanceGetWorldMatrices()[0].multiply(box.getWorldMatrix()));
  const wanted = Vector3.TransformCoordinates(point, copyMatrices(copies)[1]);
  expect(Vector3.Distance(drawn, wanted)).toBeLessThan(1e-5);
  expect(box.thinInstanceGetWorldMatrices()[0].determinant()).toBeGreaterThan(0);
  scene.dispose();
  engine.dispose();
});

test('a few copies are framed whole', () => {
  expect(frameOfCopies([mesh([...copy([0, 0, 0]), ...copy([10, 0, 0], [2, 1, 1])])])).toEqual({ min: [-1, -1, -1], max: [12, 1, 1] });
  expect(frameOfCopies([/** @type {any} */ ({ positions: cube })])).toBeNull();
});

test('far away scenery does not widen the frame of a large level', () => {
  const near = Array.from({ length: 200 }, (_, i) => copy([i % 20, 0, i % 10])).flat();
  const frame = frameOfCopies([mesh(near), mesh(copy([90000, 0, 0]))]);
  expect(frame.max[0]).toBeLessThan(20);
});
