import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { GPUPicker } from '@babylonjs/core/Collisions/gpuPicker';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { Scene } from '@babylonjs/core/scene';
import { MeshProjector } from '../src/lib/extensions/model3d/meshProjector';
import { ModelAim } from '../src/lib/extensions/model3d/modelAim';
import { PartPicker } from '../src/lib/extensions/model3d/partPicker';

const SIZE = 200;
const engines = [];
let gpuPick;

beforeEach(() => {
  gpuPick = spyOn(GPUPicker.prototype, 'pickAsync').mockResolvedValue(null);
});

afterEach(() => {
  gpuPick.mockRestore();
  engines.splice(0).forEach((engine) => engine.dispose());
});

function setup() {
  const engine = new NullEngine({ renderWidth: SIZE, renderHeight: SIZE, textureSize: 16 });
  engines.push(engine);
  const scene = new Scene(engine);
  const camera = new ArcRotateCamera('camera', -Math.PI / 2, Math.PI / 2, 10, Vector3.Zero(), scene);
  const box = (name, x, z) => {
    const mesh = CreateBox(name, { size: 2 }, scene);
    mesh.position.set(x, 0, z);
    mesh.computeWorldMatrix(true);
    return { name, meshes: [mesh], subNames: [name], visible: new Set([0]), initial: new Set([0]) };
  };
  const parts = [box('back', 0, 3), box('front', 0, 0), box('side', 3, 0)];
  camera.getViewMatrix(true);
  scene.updateTransformMatrix(true);
  const view = { scene, canvas: { width: SIZE }, parts, width: SIZE, height: SIZE, baseCamera: null };
  const projector = new MeshProjector(view);
  return { view, scene, parts, picker: new PartPicker(view, projector), aim: new ModelAim(view, projector) };
}

test('parts under the pointer are listed from the front', async () => {
  const { picker } = setup();
  const names = async (x, y) => (await picker.pick(x, y)).map((hit) => hit.name);
  expect(await names(SIZE / 2, SIZE / 2)).toEqual(['front', 'back']);
  expect(await names(1, 1)).toEqual([]);
});

test('the part found by the GPU comes first', async () => {
  const { picker, parts } = setup();
  gpuPick.mockResolvedValue({ mesh: parts[0].meshes[0] });
  expect((await picker.pick(SIZE / 2, SIZE / 2)).map((hit) => hit.name)).toEqual(['back', 'front']);
});

test('a part hidden by the user can still be picked', async () => {
  const { picker, parts } = setup();
  parts[1].visible.clear();
  parts[1].meshes[0].setEnabled(false);
  const hits = await picker.pick(SIZE / 2, SIZE / 2);
  expect(Object.fromEntries(hits.map((hit) => [hit.name, hit.hidden]))).toEqual({ front: true, back: false });
});

test('the highlight follows the picked part and is removed with the picker', async () => {
  const { picker, scene } = setup();
  const [hit] = await picker.pick(SIZE / 2, SIZE / 2);
  const highlights = () => scene.meshes.filter((mesh) => mesh.metadata?.isPickHighlight).length;
  picker.setHighlight(hit);
  picker.setHighlight(hit);
  expect(highlights()).toBe(1);
  picker.setHighlight(null);
  expect(highlights()).toBe(0);
  picker.setHighlight(hit);
  picker.dispose();
  expect(highlights()).toBe(0);
});

test('the aimed point lies on the nearest surface', () => {
  const { aim } = setup();
  const [x, y, z] = aim.surfaceAt(SIZE / 2, SIZE / 2);
  expect([x, y, z].map((v) => Math.round(v * 1000) / 1000 + 0)).toEqual([0, 0, -1]);
  expect(aim.surfaceAt(1, 1)).toBeNull();
});
