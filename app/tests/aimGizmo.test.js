import { expect, test } from 'bun:test';
import { layoutAim, startAimDrag } from '../src/lib/extensions/viewer/aimGizmo.js';

const EYE = [0, 0, -3];
const FOCAL = 900;
const view = {
  eye: EYE,
  project: ([x, y, z]) => (z - EYE[2] > 0.01 ? [500 + (x * FOCAL) / (z - EYE[2]), 400 - (y * FOCAL) / (z - EYE[2])] : null),
  ray: (x, y) => {
    const dir = [(x - 500) / FOCAL, (400 - y) / FOCAL, 1];
    const size = Math.hypot(...dir);
    return { origin: EYE, dir: dir.map((v) => v / size) };
  },
  surface: () => null,
  contains: (x, y) => x > 40 && y > 40 && x < 960 && y < 760,
};
const aim = { from: [0.3, 0.5, -0.4], target: [0, 0, 0], spread: 0.18 };
const reach = ({ from, target }) => target.map((v, i) => v - from[i]);
const near = (a, b, digits = 3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));

test('a move arrow follows the cursor along its axis and keeps the target', () => {
  const { arrows, head } = layoutAim(aim, view);
  const { tip } = arrows.find((arrow) => arrow.id === 'x');
  const next = startAimDrag('move', 'x', aim, view, tip[0], tip[1])(tip[0] + 100, tip[1]);
  near(next.target, aim.target);
  near(next.from.slice(1), aim.from.slice(1));
  expect(view.project(next.from)[0] - head[0]).toBeCloseTo(100, 0);
});

test('the head follows the cursor freely and the target handle only turns the beam', () => {
  const { head, target } = layoutAim(aim, view);
  const moved = startAimDrag('free', '', aim, view, head[0], head[1])(head[0] - 40, head[1] + 60);
  near(view.project(moved.from), [head[0] - 40, head[1] + 60], 1);
  near(moved.target, aim.target);
  const turned = startAimDrag('target', '', aim, view, target[0], target[1])(target[0] + 50, target[1]);
  near(turned.from, aim.from);
  near(view.project(turned.target), [target[0] + 50, target[1]], 1);
});

test('a ring turns the beam around its axis in the direction of the drag', () => {
  for (const id of ['x', 'y', 'z']) {
    const line = layoutAim(aim, view).rings.find((ring) => ring.id === id).lines.sort((a, b) => b.length - a.length)[0];
    const at = line[Math.floor(line.length / 2)];
    const ahead = line[Math.floor(line.length / 2) + 1];
    const size = Math.hypot(ahead[0] - at[0], ahead[1] - at[1]);
    const next = startAimDrag('turn', id, aim, view, at[0], at[1])(at[0] + ((ahead[0] - at[0]) / size) * 62, at[1] + ((ahead[1] - at[1]) / size) * 62);
    near(next.from, aim.from);
    expect(Math.hypot(...reach(next))).toBeCloseTo(Math.hypot(...reach(aim)), 5);
    const k = 'xyz'.indexOf(id);
    expect(reach(next)[k]).toBeCloseTo(reach(aim)[k], 5);
    const [a, b] = [reach(aim), reach(next)].map((v) => Math.atan2(v[(k + 2) % 3], v[(k + 1) % 3]));
    expect((((b - a) % 6.2832) + 6.2832) % 6.2832).toBeCloseTo(1, 1);
  }
});

test('the handles stay reachable when the head is outside the view', () => {
  const far = { ...aim, from: [0, 3, -0.4] };
  const { head, pivot } = layoutAim(far, view);
  expect(view.contains(head[0], head[1])).toBe(true);
  expect(pivot[1]).toBeLessThan(3);
  const moved = startAimDrag('move', 'y', far, view, head[0], head[1] - 50)(head[0], head[1] - 90);
  near(moved.target, far.target);
  expect(moved.from[1]).toBeGreaterThan(3);
});

test('the grabbed handle stays under the cursor when it is dragged over the sidebar', () => {
  const { head, grip } = layoutAim(aim, view);
  const x = 10;
  const moved = { ...aim, ...startAimDrag('free', '', aim, view, head[0], head[1])(x, head[1]) };
  expect(layoutAim(moved, view).grip).not.toBe(grip);
  const held = layoutAim(moved, view, grip);
  near(held.head, [x, head[1]], 1);
  expect(held.arrows.length).toBeGreaterThan(0);
  const outside = { ...aim, from: [-3, 0.5, -0.4], target: [-3, 0, 0] };
  expect(layoutAim(outside, view).head).toBeNull();
  expect(layoutAim(outside, view, grip).head).not.toBeNull();
});

test('the guide leads from the target to the head along x, z and y with the distances', () => {
  const { guide, target } = layoutAim(aim, view);
  expect(guide.edges.map(({ id }) => id)).toEqual(['x', 'z', 'y']);
  near(guide.edges.map(({ value }) => value), [0.3, -0.4, 0.5]);
  near(guide.edges[0].main[0], target);
  near(guide.edges[0].main[1], guide.edges[1].main[0]);
  near(guide.edges[1].main[1], guide.edges[2].main[0]);
  near(guide.edges[2].main[1], view.project(aim.from));
});

test('handles shown along the beam follow the cursor while only the head moves', () => {
  const far = { ...aim, from: [0, 2, -0.4] };
  const { head, grip } = layoutAim(far, view);
  expect(grip).toBeGreaterThan(0);
  expect(grip).toBeLessThan(0.75);
  const moved = { ...far, ...startAimDrag('free', '', far, view, head[0], head[1])(head[0] + 40, head[1] + 20) };
  near(moved.target, far.target);
  near(layoutAim(moved, view, grip).head, [head[0] + 40, head[1] + 20], 1);
});
