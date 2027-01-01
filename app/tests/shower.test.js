import { afterEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Ray } from '@babylonjs/core/Culling/ray';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';
import { createDrips, Nozzle, WaterField } from '../src/lib/extensions/model3d/uv/wet/water.ts';
import { RainSimulation } from '../src/lib/extensions/model3d/uv/wet/rain.ts';
import { setShower } from '../src/lib/extensions/model3d/uv/wet/plugin.ts';
import { findShower, resetShower, WATER_KIND } from '../src/lib/extensions/model3d/uv/wet/shower.ts';
import { addUnityRain, addUnityWet } from '../src/lib/extensions/model3d/uv/wet/unity.ts';

const wall = (absorb, z = 0, top = 1) => {
  const positions = [];
  const indices = [];
  for (let i = 0; i <= 50; i++) for (let j = 0; j <= 50; j++) positions.push((j - 25) * 0.01, top - i * 0.01, z);
  for (let i = 0; i < 50; i++) for (let j = 0; j < 50; j++) indices.push(i * 51 + j, i * 51 + j + 1, i * 51 + j + 51, i * 51 + j + 51, i * 51 + j + 1, i * 51 + j + 52);
  const field = new WaterField({ positions, indices, sections: [{ first: 0, count: indices.length, absorb }] });
  field.vertexOf.forEach((v, node) => {
    field.position.set(positions.slice(v * 3, v * 3 + 3), node * 3);
    field.normal.set([0, 0, -1], node * 3);
  });
  field.updateSlopes();
  return { field, indices, positions: Float32Array.from(positions) };
};
const block = (nozzle, { field, indices }) => {
  for (let i = 0; i < indices.length; i += 3) nozzle.block(field.position, field.nodeOf[indices[i]], field.nodeOf[indices[i + 1]], field.nodeOf[indices[i + 2]]);
};
const play = (fields, seconds) => {
  let drips = new Map();
  for (let t = 0; t < seconds; t += 0.1) {
    const next = new Map();
    for (const field of fields) field.step(0.1, createDrips(drips, next));
    drips = next;
  }
};
const at = (field, list, x, y) => list[field.nodeOf[Math.round((1 - y) * 100) * 51 + Math.round(x * 100) + 25]];
const aimed = () => {
  const nozzle = new Nozzle();
  nozzle.aim({ from: [0, 0.9, -0.25], target: [0, 0.9, 0] });
  return nozzle;
};

afterEach(() => {
  state.wetness = 0;
  state.showerOn = false;
  state.wetClock = null;
  resetShower(null);
});

test('water wets the sprayed spot and what lies below it, not the rest', () => {
  const surface = wall(0);
  const nozzle = aimed();
  block(nozzle, surface);
  nozzle.hit(surface.field);
  play([surface.field], 6);
  expect(at(surface.field, surface.field.damp, 0, 0.9)).toBeGreaterThan(0.9);
  expect(at(surface.field, surface.field.damp, 0, 0.6)).toBeGreaterThan(0.5);
  expect(at(surface.field, surface.field.damp, 0.23, 0.7)).toBeLessThan(0.05);
  expect(Math.max(...surface.field.water)).toBeLessThanOrEqual(1);
});

test('cloth soaks slower, spreads sideways, and stays wet after skin has dried', () => {
  const run = (absorb, seconds, dry = 0) => {
    const surface = wall(absorb);
    const nozzle = aimed();
    block(nozzle, surface);
    nozzle.hit(surface.field);
    play([surface.field], seconds);
    surface.field.spray.fill(0);
    play([surface.field], dry);
    return surface.field;
  };
  const [skin, cloth] = [run(0, 0.5), run(1, 0.5)];
  expect(at(cloth, cloth.damp, 0, 0.9)).toBeLessThan(at(skin, skin.damp, 0, 0.9));
  const [skinLong, clothLong] = [run(0, 20), run(1, 20)];
  expect(at(clothLong, clothLong.damp, 0.12, 0.9)).toBeGreaterThan(at(skinLong, skinLong.damp, 0.12, 0.9));
  const [skinDry, clothDry] = [run(0, 5, 100), run(1, 5, 100)];
  expect(skinDry.isDry()).toBe(true);
  expect(at(clothDry, clothDry.damp, 0, 0.9)).toBeGreaterThan(0.3);
});

test('a surface in front keeps the one behind dry, and water drips from a hem onto the part below', () => {
  const skin = wall(0, 0);
  const cloth = wall(1, -0.02);
  const nozzle = aimed();
  block(nozzle, skin);
  block(nozzle, cloth);
  nozzle.hit(skin.field);
  nozzle.hit(cloth.field);
  expect(Math.max(...skin.field.spray)).toBe(0);
  expect(Math.max(...cloth.field.spray)).toBeGreaterThan(0.9);
  const upper = wall(0, 0);
  const lower = wall(0, 0, 0.5);
  nozzle.hit(upper.field);
  upper.field.spray.forEach((_, i) => (upper.field.spray[i] = 1));
  play([upper.field, lower.field], 10);
  expect(Math.max(...lower.field.damp)).toBeGreaterThan(0.3);
});

test('water that gathers at a tapered end runs dry once the spray moves away', () => {
  const positions = [];
  const indices = [];
  for (let i = 0; i <= 50; i++) for (let j = 0; j < 24; j++) positions.push(Math.cos((j / 24) * Math.PI * 2) * 0.05 * Math.sin((Math.PI * i) / 50), 0.5 - i * 0.01, Math.sin((j / 24) * Math.PI * 2) * 0.05 * Math.sin((Math.PI * i) / 50));
  for (let i = 0; i < 50; i++) for (let j = 0; j < 24; j++) indices.push(i * 24 + j, i * 24 + ((j + 1) % 24), i * 24 + j + 24, i * 24 + j + 24, i * 24 + ((j + 1) % 24), i * 24 + ((j + 1) % 24) + 24);
  for (const absorb of [0, 1]) {
    const field = new WaterField({ positions, indices, sections: [{ first: 0, count: indices.length, absorb }] });
    field.vertexOf.forEach((v, node) => field.position.set(positions.slice(v * 3, v * 3 + 3), node * 3));
    field.updateSlopes();
    field.spray.fill(1);
    play([field], 5);
    expect(Math.max(...field.water)).toBeGreaterThan(0.9);
    field.spray.fill(0);
    play([field], 15);
    expect(Math.max(...field.water)).toBe(0);
  }
});

test('running drops stop soon after the water moves away', () => {
  const { indices, positions } = wall(0);
  const rain = new RainSimulation({ positions, normals: Float32Array.from(positions, (_, i) => (i % 3 === 2 ? -1 : 0)), indices: Uint32Array.from(indices), skinIndices: null, sections: [{ first: 0, count: indices.length, weight: 1 }] });
  const run = (seconds) => {
    for (let t = 0; t < seconds; t += 1 / 30) rain.advance(1 / 30 + 1e-6, 0.7, (_, out) => out.set([0, -1, 0]));
    return rain.drops().filter((d) => d.running).length;
  };
  rain.setWater(() => 1);
  expect(run(6)).toBeGreaterThan(20);
  rain.setWater(() => 0);
  expect(run(8)).toBe(0);
  expect(rain.filmArea()).toBeLessThan(0.01);
});

test('hair in front lets part of the water through to the face', () => {
  const face = wall(0, 0);
  const hair = wall(0, -0.05);
  const open = aimed();
  block(open, face);
  open.hit(face.field);
  const direct = at(face.field, face.field.spray, 0, 0.9);
  const nozzle = aimed();
  block(nozzle, face);
  for (let i = 0; i < hair.indices.length; i += 3) nozzle.block(hair.field.position, hair.field.nodeOf[hair.indices[i]], hair.field.nodeOf[hair.indices[i + 1]], hair.field.nodeOf[hair.indices[i + 2]], true);
  nozzle.hit(face.field);
  nozzle.hit(hair.field);
  const veiled = at(face.field, face.field.spray, 0, 0.9);
  expect(veiled).toBeGreaterThan(direct * 0.4);
  expect(veiled).toBeLessThan(direct * 0.8);
  expect(at(hair.field, hair.field.spray, 0, 0.9)).toBeGreaterThan(veiled);
});

test('drops appear only where water reaches', () => {
  const { indices, positions } = wall(0);
  const rain = new RainSimulation({ positions, normals: Float32Array.from(positions, (_, i) => (i % 3 === 2 ? -1 : 0)), indices: Uint32Array.from(indices), skinIndices: null, sections: [{ first: 0, count: indices.length, weight: 1 }] });
  const down = (_, out) => out.set([0, -1, 0]);
  const run = (seconds) => {
    for (let t = 0; t < seconds; t += 1 / 30) rain.advance(1 / 30 + 1e-6, 0.7, down);
  };
  rain.setWater(() => 0);
  run(2);
  expect(rain.drops().length).toBe(0);
  rain.setWater((v) => (positions[v * 3] < 0 ? 1 : 0));
  run(3);
  expect(rain.drops().length).toBeGreaterThan(20);
  expect(rain.drops().filter((d) => d.x > 0.05).length).toBe(0);
});

const build = () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  new FreeCamera('c', new Vector3(0, 0, -2), scene).computeWorldMatrix(true);
  const meshes = [-0.4, 0.4].map((x) => {
    const material = new StandardMaterial('m', scene);
    material.diffuseTexture = RawTexture.CreateRGBATexture(new Uint8Array([255, 220, 210, 255]), 1, 1, scene);
    addUnityWet(material, /** @type {any} */ ({ name: 'm_skin', keywords: [], floats: {}, colors: {}, layered: null, onlyGlows: false }));
    const mesh = MeshBuilder.CreateSphere('part', { diameter: 0.3, segments: 24, updatable: true }, scene);
    mesh.material = material;
    mesh.skeleton = new Skeleton('s', `s${x}`, scene);
    new Bone('root', mesh.skeleton, null, Matrix.Translation(x, 0, 0), null, Matrix.Identity());
    const count = mesh.getTotalVertices();
    mesh.setVerticesData('matricesIndices', new Float32Array(count * 4));
    mesh.setVerticesData('matricesWeights', Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 1)));
    mesh.skeleton.prepare();
    addUnityRain(mesh, scene);
    return mesh;
  });
  let clock = 0;
  const run = (seconds) => {
    for (let t = 0; t < seconds; t += 1 / 30) {
      state.wetClock = clock += 1 / 30;
      scene.onBeforeRenderObservable.notifyObservers(scene);
    }
  };
  const dampOf = (mesh) => Math.max(...(findShower(scene)?.fieldOf(mesh)?.damp ?? [0]));
  return { engine, scene, meshes, run, dampOf };
};

test('the shower follows the aim in the current pose and dries off after it is turned off', () => {
  const { engine, scene, meshes, run, dampOf } = build();
  setShower(scene, true);
  findShower(scene)?.pointAt(new Ray(new Vector3(-0.4, 0, -2), new Vector3(0, 0, 1), 10));
  run(2);
  expect(dampOf(meshes[0])).toBeGreaterThan(0.9);
  expect(dampOf(meshes[1])).toBe(0);
  expect(meshes[0].isVerticesDataPresent(WATER_KIND)).toBe(true);
  findShower(scene)?.pointAt(new Ray(new Vector3(0.4, 0, -2), new Vector3(0, 0, 1), 10));
  run(2);
  expect(dampOf(meshes[1])).toBeGreaterThan(0.9);
  setShower(scene, false);
  run(5);
  expect(dampOf(meshes[1])).toBeGreaterThan(0.5);
  run(120);
  expect(state.wetness).toBe(0);
  scene.dispose();
  engine.dispose();
});

test('placing the shower turns the visible water at once', () => {
  const { engine, scene, run } = build();
  setShower(scene, true);
  run(0.5);
  const shower = findShower(scene);
  const middle = (axis) => {
    const list = scene.getMeshByName('__shower')?.getVerticesData('position') ?? [];
    let sum = 0;
    for (let i = axis; i < list.length; i += 3) sum += list[i];
    return sum / (list.length / 3);
  };
  shower?.place({ from: [-0.4, 0, -1], target: [-0.4, 0, -0.5] });
  run(0.03);
  expect(middle(0)).toBeCloseTo(-0.4, 1);
  expect(middle(2)).toBeGreaterThan(-0.9);
  shower?.place({ from: [-0.4, 0, -1], target: [-0.4, 1, -1] });
  run(0.03);
  expect(middle(1)).toBeGreaterThan(0.3);
  expect(shower?.aim()?.target).toEqual([-0.4, 1, -1]);
  scene.dispose();
  engine.dispose();
});

test('clicking keeps the chosen direction unless it comes from behind', () => {
  const { engine, scene } = build();
  setShower(scene, true);
  const shower = findShower(scene);
  const ray = new Ray(new Vector3(0.4, 0, -2), new Vector3(0, 0, 1), 10);
  shower?.place({ from: [-0.4, 0, -1], target: [-0.4, 0, -0.15] });
  shower?.pointAt(ray);
  expect(shower?.aim()?.from[0]).toBeCloseTo(0.4, 2);
  expect(shower?.aim()?.from[1]).toBeCloseTo(0, 2);
  shower?.place({ from: [-0.4, 0, 1], target: [-0.4, 0, 0.15] });
  shower?.pointAt(ray);
  expect(shower?.aim()?.from[2]).toBeLessThan(-0.15);
  scene.dispose();
  engine.dispose();
});

test('a placed shower keeps its aim for the next model, and a reset puts it back in front', () => {
  const placed = { from: [-0.4, 0, -1], target: [-0.4, 0, -0.15] };
  const first = build();
  setShower(first.scene, true);
  const start = findShower(first.scene)?.aim();
  findShower(first.scene)?.place(/** @type {any} */ (placed));
  first.scene.dispose();
  first.engine.dispose();
  const { engine, scene, meshes, run, dampOf } = build();
  setShower(scene, true);
  expect(findShower(scene)?.aim()).toEqual(/** @type {any} */ (placed));
  run(2);
  expect(dampOf(meshes[0])).toBeGreaterThan(0.9);
  expect(dampOf(meshes[1])).toBe(0);
  resetShower(scene);
  expect(findShower(scene)?.aim()).toEqual(/** @type {any} */ (start));
  scene.dispose();
  engine.dispose();
});

test('an untouched shower turns with the view, a placed one stays, and a reset puts it back in front of the view', () => {
  const { engine, scene, run } = build();
  setShower(scene, true);
  const shower = findShower(scene);
  const camera = /** @type {FreeCamera} */ (scene.activeCamera);
  const turn = (x, z, angle) => {
    camera.position.set(x, 0, z);
    camera.rotation.y = angle;
    camera.computeWorldMatrix(true);
  };
  const offset = () => {
    const { from, target } = /** @type {any} */ (shower?.aim());
    return from.map((v, k) => v - target[k]);
  };
  run(0.5);
  const start = shower?.aim();
  const [, lift, back] = offset();
  expect(back).toBeLessThan(-0.3);
  turn(2, 0, -Math.PI / 2);
  run(0.03);
  expect(shower?.aim()?.target).toEqual(/** @type {any} */ (start?.target));
  expect(offset()[0]).toBeCloseTo(-back, 5);
  expect(offset()[1]).toBeCloseTo(lift, 5);
  const placed = { from: [1, 0, 0], target: [0.4, 0, 0] };
  shower?.place(/** @type {any} */ (placed));
  turn(0, 2, Math.PI);
  run(0.5);
  expect(shower?.aim()).toEqual(/** @type {any} */ (placed));
  resetShower(scene);
  expect(offset()[2]).toBeCloseTo(-back, 5);
  scene.dispose();
  engine.dispose();
});
