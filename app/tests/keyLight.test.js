import { afterEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { bindKeyLight, computeToonLightDir, defaultKeyLight, KEY_LIGHT_SPREAD, keyLightOf, placeKeyLight } from '../src/lib/extensions/model3d/uv/key_light.ts';
import { cameraAxes, carryAim } from '../src/lib/extensions/model3d/uv/carry_aim.ts';
import { addShaderStyles, setKeyLight } from '../src/lib/extensions/model3d/uv/shader_style.ts';
import { STYLE_PLUGIN } from '../src/lib/extensions/model3d/uv/unity_toon.ts';

const stage = () => {
  const scene = new Scene(new NullEngine());
  const camera = new FreeCamera('camera', new Vector3(0, 1, -4), scene);
  scene.activeCamera = camera;
  camera.setTarget(new Vector3(0, 1, 0));
  camera.computeWorldMatrix(true);
  return { scene, camera };
};
const near = (actual, expected) => expected.forEach((value, i) => expect(actual[i]).toBeCloseTo(value, 5));

afterEach(() => {
  placeKeyLight(null);
});

test('a placed light stays where it is when another model is opened, until it is reset', () => {
  setKeyLight(stage().scene, { from: new Vector3(2, 1, 0), target: new Vector3(0, 1, 0) });
  const { scene, camera } = stage();
  near(keyLightOf(scene).from.asArray(), [2, 1, 0]);
  near(computeToonLightDir(camera, new Vector3()).asArray(), [1, 0, 0]);
  setKeyLight(scene, null);
  expect(keyLightOf(stage().scene)).toBeNull();
});

test('the light follows the camera until it is placed and again after a reset', () => {
  const { scene, camera } = stage();
  const untouched = computeToonLightDir(camera, new Vector3()).asArray();
  const start = defaultKeyLight(camera, new Vector3(0, 1, 0), 1);
  near(start.from.subtract(start.target).normalize().asArray(), untouched);
  setKeyLight(scene, { from: new Vector3(0, 1, 3), target: new Vector3(0, 1, 0) });
  near(computeToonLightDir(camera, new Vector3()).asArray(), [0, 0, 1]);
  camera.position.set(4, 1, 0);
  camera.setTarget(new Vector3(0, 1, 0));
  camera.computeWorldMatrix(true);
  near(computeToonLightDir(camera, new Vector3()).asArray(), [0, 0, 1]);
  setKeyLight(scene, null);
  expect(keyLightOf(scene)).toBeNull();
  expect(computeToonLightDir(camera, new Vector3()).x).toBeGreaterThan(0.5);
});

test('a placed light is bound with its position and an untouched one only with its direction', () => {
  const { scene, camera } = stage();
  const bound = {};
  const buffer = { updateFloat4: (name, ...values) => (bound[name] = values) };
  bindKeyLight(buffer, camera, 'at', 'axis');
  expect(bound.axis[3]).toBe(0);
  near(bound.at, computeToonLightDir(camera, new Vector3()).asArray());
  setKeyLight(scene, { from: new Vector3(2, 1, 0), target: new Vector3(0, 1, 0) });
  bindKeyLight(buffer, camera, 'at', 'axis');
  near(bound.at, [2, 1, 0]);
  near(bound.axis, [-1, 0, 0, KEY_LIGHT_SPREAD]);
});

test('a material without lighting of its own reacts only while a light is placed', () => {
  const { scene } = stage();
  const mesh = MeshBuilder.CreateBox('box', {}, scene);
  mesh.material = new StandardMaterial('plain', scene);
  addShaderStyles([mesh]);
  const plugin = mesh.material.pluginManager.getPlugin(STYLE_PLUGIN);
  expect(plugin.lightsOnly).toBe(false);
  setKeyLight(scene, { from: new Vector3(2, 1, 0), target: new Vector3(0, 1, 0) });
  expect(plugin.lightsOnly).toBe(true);
  setKeyLight(scene, null);
  expect(plugin.lightsOnly).toBe(false);
});

test('an aim carried by a turn of the view keeps its target and its direction as seen from the camera', () => {
  const { camera } = stage();
  const aim = /** @type {any} */ ({ from: [0.5, 2, -1], target: [0, 1.4, 0.2] });
  const seen = ({ from, target }) => cameraAxes(camera).map((axis) => Vector3.Dot(Vector3.FromArray(from).subtract(Vector3.FromArray(target)), axis));
  const before = cameraAxes(camera);
  const start = seen(aim);
  for (const [x, y, z] of [[4, 1, 0], [0, 4.9, -0.5], [-2, -1, 3]]) {
    camera.position.set(x, y, z);
    camera.setTarget(new Vector3(0, 1, 0));
    camera.computeWorldMatrix(true);
    const next = carryAim(aim, before, cameraAxes(camera));
    expect(next.target).toEqual(aim.target);
    near(seen(next), start);
  }
});
