import type { UnrealRetarget } from "./types";

type Vec3 = { x: number; y: number; z: number };
export type RestTransform = { position: Vec3; rotation: Vec3 & { w: number }; scaling: Vec3 };
export type Channels = [boolean, boolean, boolean];

const FROM_MESH = 1;
const SCALED = 2;
const RELATIVE = 3;
const ORIENT_AND_SCALE = 4;
const SHORTEST = 1e-6;

export const mulQuat = (
  ax: number, ay: number, az: number, aw: number,
  bx: number, by: number, bz: number, bw: number,
  out: Float32Array | Float64Array, o: number,
): void => {
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
};

const turnBetween = (a: number[], b: number[]): number[] => {
  const w = 1 + a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (w < 1e-6) {
    const side = Math.abs(a[0]) < 0.9 ? [0, -a[2], a[1]] : [a[2], 0, -a[0]];
    const length = Math.hypot(...side);
    return [...side.map((v) => v / length), 0];
  }
  const q = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0], w];
  const length = Math.hypot(...q);
  return q.map((v) => v / length);
};

const movePositions = (out: Float32Array, move: (x: number, y: number, z: number) => [number, number, number]) => {
  for (let o = 0; o < out.length; o += 10) out.set(move(out[o], out[o + 1], out[o + 2]), o);
};

export const retargetTrack = (
  samples: Float32Array, base: number, frames: number, channels: Channels, { mode, source }: UnrealRetarget, rest: RestTransform, additive: boolean,
): Float32Array => {
  const out = samples.slice(base, base + frames * 10);
  const { position: p, rotation: r, scaling: s } = rest;
  if (mode === FROM_MESH) {
    movePositions(out, () => (additive ? [0, 0, 0] : [p.x, p.y, p.z]));
  } else if (mode === SCALED || mode === ORIENT_AND_SCALE) {
    const from = Math.hypot(source[0], source[1], source[2]);
    const to = Math.hypot(p.x, p.y, p.z);
    const scale = to / from;
    if (from <= SHORTEST || (mode === ORIENT_AND_SCALE && to <= SHORTEST)) return out;
    if (mode === SCALED) {
      movePositions(out, (x, y, z) => [x * scale, y * scale, z * scale]);
    } else {
      const [qx, qy, qz, qw] = turnBetween([source[0] / from, source[1] / from, source[2] / from], [p.x / to, p.y / to, p.z / to]);
      movePositions(out, (x, y, z) => {
        const tx = 2 * (qy * z - qz * y);
        const ty = 2 * (qz * x - qx * z);
        const tz = 2 * (qx * y - qy * x);
        return [(x + qw * tx + qy * tz - qz * ty) * scale, (y + qw * ty + qz * tx - qx * tz) * scale, (z + qw * tz + qx * ty - qy * tx) * scale];
      });
    }
  } else if (mode === RELATIVE && !additive) {
    movePositions(out, (x, y, z) => [x + p.x - source[0], y + p.y - source[1], z + p.z - source[2]]);
    const turn = new Float64Array(4);
    mulQuat(-source[3], -source[4], -source[5], source[6], r.x, r.y, r.z, r.w, turn, 0);
    const ratio = [s.x, s.y, s.z].map((v, i) => (Math.abs(source[7 + i]) > SHORTEST ? v / source[7 + i] : 0));
    for (let o = 0; o < out.length; o += 10) {
      if (channels[1]) mulQuat(out[o + 3], out[o + 4], out[o + 5], out[o + 6], turn[0], turn[1], turn[2], turn[3], out, o + 3);
      if (channels[2]) ratio.forEach((v, i) => (out[o + 7 + i] *= v));
    }
  }
  return out;
};
