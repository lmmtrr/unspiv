const ARROW_PX = 92;
const RING_PX = 62;
const HEAD_PX = 13;
const ARROW_MIN_PX = 16;
const RING_STEPS = 72;
const MIN_REACH = 0.05;
const MIN_LEVER = 0.25;
const BEAM_STEPS = 24;
const TAU = Math.PI * 2;

export const AXES = [
  { id: 'x', dir: [1, 0, 0] },
  { id: 'y', dir: [0, 1, 0] },
  { id: 'z', dir: [0, 0, 1] },
];

const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const sub = (a, b) => add(a, b, -1);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => add([0, 0, 0], a, 1 / (length(a) || 1));
const lerp = (a, b, t) => add(a, sub(b, a), t);

const rotate = (v, axis, angle) => {
  const c = Math.cos(angle);
  return add(add(add([0, 0, 0], v, c), cross(axis, v), Math.sin(angle)), axis, dot(axis, v) * (1 - c));
};

const sideOf = (axis) => unit(cross(axis, Math.abs(axis[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));

const circlePoint = (center, axis, side, radius, angle) => add(center, rotate(side, axis, angle), radius);

function pixelsPerUnit(view, point, reach) {
  const at = view.project(point);
  const step = reach * 0.01;
  let sum = 0;
  for (const { dir } of AXES) {
    const end = view.project(add(point, dir, step));
    if (!at || !end) return 0;
    sum += (end[0] - at[0]) ** 2 + (end[1] - at[1]) ** 2;
  }
  return Math.sqrt(sum / 2) / step;
}

function findGrip(aim, view, held) {
  if (held !== null && view.project(lerp(aim.from, aim.target, held))) return held;
  for (let i = 0; i <= BEAM_STEPS; i++) {
    const at = view.project(lerp(aim.from, aim.target, i / BEAM_STEPS));
    if (at && view.contains(at[0], at[1])) return i / BEAM_STEPS;
  }
  return null;
}

function outline(center, axis, radius, view, accepts = null) {
  const side = sideOf(axis);
  const lines = [];
  let line = null;
  for (let i = 0; i <= RING_STEPS; i++) {
    const world = circlePoint(center, axis, side, radius, (i / RING_STEPS) * TAU);
    const at = !accepts || accepts(world) ? view.project(world) : null;
    if (!at) line = null;
    else if (line) line.push(at);
    else lines.push((line = [at]));
  }
  return lines.filter((points) => points.length > 1);
}

function layoutGuide({ from, target }, view) {
  const [dx, dy, dz] = sub(from, target);
  const besideX = add(target, [dx, 0, 0]);
  const besideZ = add(target, [0, 0, dz]);
  const below = add(besideX, [0, 0, dz]);
  const at = (points) => {
    const shown = points.map(view.project);
    return shown.every(Boolean) ? shown : null;
  };
  const edges = [
    { id: 'x', value: dx, main: at([target, besideX]), twin: at([besideZ, below]) },
    { id: 'z', value: dz, main: at([besideX, below]), twin: at([target, besideZ]) },
    { id: 'y', value: dy, main: at([below, from]), twin: null },
  ];
  return { floor: at([target, besideX, below, besideZ]), edges: edges.filter(({ main }) => main) };
}

export function layoutAim(aim, view, held = null) {
  const reach = sub(aim.target, aim.from);
  const axis = unit(reach);
  const grip = findGrip(aim, view, held);
  const pivot = grip === null ? null : lerp(aim.from, aim.target, grip);
  const scale = pivot ? pixelsPerUnit(view, pivot, length(reach)) : 0;
  const radius = length(reach) * aim.spread;
  const side = sideOf(axis);
  const line = (a, b) => {
    const [p, q] = [view.project(a), view.project(b)];
    return p && q ? [p, q] : null;
  };
  const beam = {
    center: line(aim.from, aim.target),
    circle: outline(aim.target, axis, radius, view),
    edges: [0, 1, 2, 3].map((k) => line(aim.from, circlePoint(aim.target, axis, side, radius, (k * TAU) / 4))).filter(Boolean),
  };
  const target = view.project(aim.target);
  const guide = layoutGuide(aim, view);
  if (!scale) return { grip: null, pivot: null, scale: 0, head: null, disc: [], arrows: [], rings: [], beam, target, guide };
  const head = view.project(pivot);
  const toEye = unit(sub(view.eye, pivot));
  const arrows = AXES.flatMap(({ id, dir }) => {
    const tip = view.project(add(pivot, dir, ARROW_PX / scale));
    return tip && Math.hypot(tip[0] - head[0], tip[1] - head[1]) >= ARROW_MIN_PX ? [{ id, tip }] : [];
  });
  const ringRadius = RING_PX / scale;
  const rings = AXES.map(({ id, dir }) => ({
    id,
    lines: outline(pivot, dir, ringRadius, view, (point) => dot(sub(point, pivot), toEye) >= -0.08 * ringRadius),
  }));
  return { grip, pivot, scale, head, disc: outline(pivot, axis, HEAD_PX / scale, view), arrows, rings, beam, target, guide };
}

function onPlane(ray, point, normal) {
  const slope = dot(ray.dir, normal);
  if (Math.abs(slope) < 1e-6) return null;
  const t = dot(sub(point, ray.origin), normal) / slope;
  return t > 0 ? add(ray.origin, ray.dir, t) : null;
}

function alongAxis(ray, origin, dir) {
  const between = sub(origin, ray.origin);
  const b = dot(dir, ray.dir);
  const spread = 1 - b * b;
  return spread < 1e-4 ? null : (b * dot(ray.dir, between) - dot(dir, between)) / spread;
}

function ringTangent(pivot, axis, radius, view, x, y) {
  const side = sideOf(axis);
  const toEye = sub(view.eye, pivot);
  let best = null;
  for (let i = 0; i < RING_STEPS; i++) {
    const angle = (i / RING_STEPS) * TAU;
    const world = circlePoint(pivot, axis, side, radius, angle);
    const at = view.project(world);
    const next = view.project(circlePoint(pivot, axis, side, radius, angle + 0.01));
    if (!at || !next || dot(sub(world, pivot), toEye) < -0.1 * radius * length(toEye)) continue;
    const distance = Math.hypot(at[0] - x, at[1] - y);
    const run = Math.hypot(next[0] - at[0], next[1] - at[1]);
    if (run > 1e-6 && (!best || distance < best.distance)) best = { distance, x: (next[0] - at[0]) / run, y: (next[1] - at[1]) / run };
  }
  return best;
}

export function startAimDrag(kind, id, aim, view, x, y) {
  const { pivot, scale, grip } = layoutAim(aim, view);
  const shifted = (delta) => {
    const from = add(aim.from, delta, 1 / Math.max(MIN_LEVER, 1 - grip));
    return length(sub(aim.target, from)) > MIN_REACH ? { from, target: aim.target } : null;
  };
  const reach = sub(aim.target, aim.from);
  if (kind === 'target') {
    const at = view.project(aim.target);
    if (!at) return null;
    const normal = view.ray(at[0], at[1]).dir;
    return (px, py) => {
      const cx = at[0] + px - x;
      const cy = at[1] + py - y;
      const target = view.surface(cx, cy) ?? onPlane(view.ray(cx, cy), aim.target, normal);
      return target && length(sub(target, aim.from)) > MIN_REACH ? { from: aim.from, target } : null;
    };
  }
  if (!pivot) return null;
  if (kind === 'free') {
    const head = view.project(pivot);
    const normal = view.ray(head[0], head[1]).dir;
    const start = onPlane(view.ray(x, y), pivot, normal);
    return (px, py) => {
      const now = onPlane(view.ray(px, py), pivot, normal);
      return start && now ? shifted(sub(now, start)) : null;
    };
  }
  const axis = AXES.find((item) => item.id === id).dir;
  if (kind === 'move') {
    const start = alongAxis(view.ray(x, y), pivot, axis);
    return (px, py) => {
      const now = alongAxis(view.ray(px, py), pivot, axis);
      return start === null || now === null ? null : shifted(add([0, 0, 0], axis, now - start));
    };
  }
  const tangent = ringTangent(pivot, axis, RING_PX / scale, view, x, y);
  return (px, py) => {
    if (!tangent) return null;
    const angle = ((px - x) * tangent.x + (py - y) * tangent.y) / RING_PX;
    return { from: aim.from, target: add(aim.from, rotate(reach, axis, angle)) };
  };
}
