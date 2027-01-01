import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { createScene } from '../src/lib/extensions/model3d/uv/scene.ts';

test('keeps textures close to their own brightness from every side without clipping', () => {
  const engine = new NullEngine();
  const scene = createScene(engine);
  const lights = /** @type {import('@babylonjs/core/Lights/hemisphericLight').HemisphericLight[]} */ (scene.lights);
  const lightOn = (normal) => lights.reduce((sum, light) => sum + light.intensity * (Vector3.Dot(normal, light.direction.normalizeToNew()) * 0.5 + 0.5), 0);
  const [top, side, bottom] = [Vector3.Up(), Vector3.Right(), Vector3.Down()].map(lightOn);
  expect(top).toBeLessThanOrEqual(1);
  expect(top).toBeGreaterThan(side);
  expect(side).toBeGreaterThan(bottom);
  expect(bottom).toBeGreaterThan(0.8);
  scene.dispose();
  engine.dispose();
});
