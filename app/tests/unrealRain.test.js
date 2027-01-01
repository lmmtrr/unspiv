import { expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Bone } from '@babylonjs/core/Bones/bone';
import { Skeleton } from '@babylonjs/core/Bones/skeleton';
import { Matrix } from '@babylonjs/core/Maths/math.vector';
import { createRainClock, RainSimulation } from '../src/lib/extensions/model3d/uv/wet/rain.ts';
import { downReader, surfaceTriangles } from '../src/lib/extensions/model3d/uv/wet/plugin.ts';

const RADIUS = 0.05;
const tube = (weight = 1) => {
  const positions = [];
  const normals = [];
  const indices = [];
  for (let i = 0; i <= 40; i++) {
    for (let j = 0; j <= 32; j++) {
      const a = (j / 32) * Math.PI * 2;
      positions.push(Math.cos(a) * RADIUS, i * 0.01, Math.sin(a) * RADIUS);
      normals.push(Math.cos(a), 0, Math.sin(a));
    }
  }
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 32; j++) {
      const a = i * 33 + j;
      indices.push(a, a + 1, a + 33, a + 33, a + 1, a + 34);
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
    skinIndices: null,
    sections: [{ first: 0, count: indices.length, weight }],
  };
};
const down = (_, out) => out.set([0, -1, 0]);
const plate = () => ({
  positions: new Float32Array([-0.1, 0, -0.1, 0.1, 0, -0.1, 0.1, 0, 0.1, -0.1, 0, 0.1]),
  normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
  indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  skinIndices: null,
  sections: [{ first: 0, count: 6, weight: 1 }],
});
const play = (rain, seconds, wetness, gravity = down) => {
  for (let t = 0; t < seconds; t += 1 / 30) rain.advance(1 / 30 + 1e-6, wetness, gravity);
};

test('raindrops stay on the surface, grow, and some of them run off', () => {
  const rain = new RainSimulation(tube());
  play(rain, 0.1, 1);
  const early = rain.drops();
  expect(early.length).toBeGreaterThan(0);
  expect(Math.max(...early.map((d) => d.radius))).toBeLessThan(0.0015);
  let ran = false;
  for (let i = 0; i < 20; i++) {
    play(rain, 1, 1);
    ran ||= rain.drops().some((d) => d.running);
  }
  expect(ran).toBe(true);
  for (const d of rain.drops()) {
    expect(Math.abs(Math.hypot(d.x, d.z) - RADIUS)).toBeLessThan(0.0005);
    expect(d.y).toBeGreaterThan(-0.0001);
    expect(d.radius).toBeLessThanOrEqual(0.0053);
  }
  expect(rain.data.every(Number.isFinite)).toBe(true);
});

test('drops run along gravity and stay put on level ground', () => {
  const still = new RainSimulation(plate());
  play(still, 15, 1);
  expect(still.drops().length).toBeGreaterThan(0);
  expect(still.drops().some((d) => d.running)).toBe(false);
  const average = (gravity) => {
    const rain = new RainSimulation(tube());
    let sum = 0;
    let total = 0;
    for (let i = 0; i < 12; i++) {
      play(rain, 1, 1, gravity);
      const before = rain.drops().filter((d) => d.running);
      play(rain, 0.1, 1, gravity);
      const after = rain.drops().filter((d) => d.running);
      for (const a of after) {
        const b = before.find((d) => Math.hypot(d.x - a.x, d.y - a.y, d.z - a.z) < 0.012);
        if (b) {
          sum += a.y - b.y;
          total++;
        }
      }
    }
    return sum / total;
  };
  expect(average(down)).toBeLessThan(0);
  expect(average((_, out) => out.set([0, 1, 0]))).toBeGreaterThan(0);
});

test('amount follows the slider, zero clears it, and dry parts get no drops', () => {
  const rain = new RainSimulation(tube());
  play(rain, 12, 0.3);
  const few = rain.drops().length;
  play(rain, 12, 0.9);
  const many = rain.drops().length;
  expect(many).toBeGreaterThan(few * 2);
  play(rain, 0.1, 0);
  expect(rain.drops().length).toBe(0);
  const dry = new RainSimulation(tube(0));
  play(dry, 3, 1);
  expect(dry.drops().length).toBe(0);
});

test('running water leaves a film that widens with heavier rain and dries after it stops flowing', () => {
  const area = (wetness) => {
    const rain = new RainSimulation(tube());
    play(rain, 14, wetness);
    return rain.filmArea();
  };
  const light = area(0.3);
  const heavy = area(1);
  expect(heavy).toBeGreaterThan(0.01);
  expect(heavy).toBeGreaterThan(light * 4);
  const rain = new RainSimulation(tube());
  play(rain, 12, 1);
  const wet = rain.filmArea();
  play(rain, 20, 0.05);
  expect(rain.filmArea()).toBeLessThan(wet * 0.3);
});

test('export frames advance the rain by export time only', () => {
  const elapsed = createRainClock();
  expect(elapsed(10, null)).toBe(0);
  expect(elapsed(10.02, null)).toBeCloseTo(0.02, 6);
  expect(elapsed(10.1, 3)).toBe(0);
  expect(elapsed(10.2, null)).toBe(0);
  expect(elapsed(10.4, 3.04)).toBeCloseTo(0.04, 6);
  expect(elapsed(10.5, null)).toBe(0);
  expect(elapsed(10.8, 3.08)).toBeCloseTo(0.04, 6);
  expect(elapsed(12.9, null)).toBe(0);
  expect(elapsed(12.92, null)).toBeCloseTo(0.02, 6);
});

test('gravity is read in the current pose of the bone and the mesh', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const mesh = new Mesh('body', scene);
  const out = new Float32Array(3);
  mesh.rotation.z = Math.PI / 2;
  mesh.computeWorldMatrix(true);
  downReader(mesh)(0, out);
  expect(out[0]).toBeCloseTo(-1, 5);
  expect(out[1]).toBeCloseTo(0, 5);
  mesh.rotation.z = 0;
  mesh.computeWorldMatrix(true);
  const skeleton = new Skeleton('s', 's', scene);
  const bone = new Bone('b', skeleton, null, Matrix.Identity());
  mesh.skeleton = skeleton;
  bone.getLocalMatrix().copyFrom(Matrix.RotationZ(Math.PI / 2));
  bone.markAsDirty();
  skeleton.prepare();
  downReader(mesh)(0, out);
  expect(out[0]).toBeCloseTo(-1, 5);
  expect(out[1]).toBeCloseTo(0, 5);
  scene.dispose();
  engine.dispose();
});

test('keeps raindrops on the metal part of a mixed material', () => {
  const surface = tube();
  const uvs = new Float32Array(surface.positions.length / 3 * 2);
  for (let i = 0; i < uvs.length / 2; i++) uvs[i * 2 + 1] = surface.positions[i * 3 + 1] / 0.4;
  surface.sections[0].keep = surfaceTriangles(uvs, (_, v) => (v > 0.5 ? 1 : 0.2));
  const rain = new RainSimulation(surface);
  play(rain, 8, 1);
  const drops = rain.drops();
  expect(drops.length).toBeGreaterThan(0);
  expect(Math.min(...drops.map((d) => d.y))).toBeGreaterThan(0.18);
});

test('makes no raindrops when a material has no metal texels', () => {
  const surface = tube();
  surface.sections[0].keep = surfaceTriangles(new Float32Array(surface.positions.length / 3 * 2), () => 0.2);
  const rain = new RainSimulation(surface);
  play(rain, 2, 1);
  expect(rain.drops().length).toBe(0);
});

test('raindrops follow a groove down instead of bouncing between its sides', () => {
  const positions = new Float32Array([-0.05, 0, 0.05, 0, 0, 0, 0.05, 0, 0.05, -0.05, 0.4, 0.05, 0, 0.4, 0, 0.05, 0.4, 0.05].map((v, i) => (i % 3 === 2 && i >= 9 ? v - 0.2 : v)));
  const s = Math.SQRT1_2;
  const rain = new RainSimulation({
    positions,
    normals: new Float32Array([s, 0, s, 0, 0, 1, -s, 0, s, s, 0, s, 0, 0, 1, -s, 0, s]),
    indices: new Uint32Array([0, 1, 3, 1, 4, 3, 1, 2, 4, 2, 5, 4]),
    skinIndices: null,
    sections: [{ first: 0, count: 12, weight: 1, beads: true }],
  });
  const slanted = (_, out) => out.set([0, -Math.SQRT1_2, -Math.SQRT1_2]);
  const inner = /** @type {any} */ (rain);
  let turns = 0;
  let frames = 0;
  play(rain, 10, 1, slanted);
  const last = new Map();
  for (let k = 0; k < 300; k++) {
    const before = Array.from({ length: rain.count }, (_, i) => [inner.x[i], inner.mode[i]]);
    play(rain, 0.03, 1, slanted);
    for (let i = 0; i < Math.min(before.length, rain.count); i++) {
      const step = inner.x[i] - before[i][0];
      if (inner.mode[i] !== 1 || before[i][1] !== 1 || Math.abs(step) > 0.01) {
        last.delete(i);
        continue;
      }
      frames++;
      if (Math.abs(step) < 5e-5) continue;
      if ((last.get(i) ?? 0) * step < 0) turns++;
      last.set(i, step);
    }
  }
  expect(frames).toBeGreaterThan(100);
  expect(turns / (frames / 30)).toBeLessThan(1.5);
});
