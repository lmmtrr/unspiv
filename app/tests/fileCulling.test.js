import { expect, mock, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { Scene } from '@babylonjs/core/scene';
mock.module('../src/lib/extensions/model3d/fbx.worker?worker', () => ({ default: class {} }));
const { keepDeformedVisible } = await import('../src/lib/extensions/model3d/fileModel.ts');

test('a mesh moved by bones is drawn even when its rest position is out of view', () => {
  const scene = new Scene(new NullEngine());
  new FreeCamera('camera', new Vector3(0, 0, -5), scene).setTarget(Vector3.Zero());
  const [skinned, still] = ['skinned', 'still'].map((name) => {
    const mesh = CreateBox(name, {}, scene);
    mesh.position.x = 100;
    return mesh;
  });
  skinned.skeleton = new Skeleton('skeleton', 'skeleton', scene);
  const drawn = () => {
    scene.render();
    const active = scene.getActiveMeshes();
    return active.data.slice(0, active.length).map((mesh) => mesh.name);
  };
  expect(drawn()).toEqual([]);
  keepDeformedVisible([skinned, still]);
  expect(drawn()).toEqual(['skinned']);
});
