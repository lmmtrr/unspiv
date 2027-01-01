import { Quaternion } from "@babylonjs/core/Maths/math.vector";
import { interpolate } from "./animation_interpolator";
import type { AnimationCurveKey } from "./types";

const HALF_RADIANS = Math.PI / 360;
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 2, 0], [1, 0, 2], [2, 0, 1], [2, 1, 0]];
const DEFAULT_ORDER = 4;
const AXES = ["x", "y", "z"];
const FRAME_TOLERANCE = 1e-3;
const bakedCurves = new WeakMap<AnimationCurveKey[], boolean>();

export const eulerRotation = (degrees: number[], order: number = DEFAULT_ORDER): Quaternion => {
  const about = (axis: number): Quaternion => {
    const half = degrees[axis] * HALF_RADIANS;
    const sin = Math.sin(half);
    return new Quaternion(axis === 0 ? sin : 0, axis === 1 ? sin : 0, axis === 2 ? sin : 0, Math.cos(half));
  };
  const [first, second, third] = ORDERS[order] ?? ORDERS[DEFAULT_ORDER];
  return about(third).multiplyInPlace(about(second)).multiplyInPlace(about(first));
};

export const isBaked = (curve: AnimationCurveKey[] | undefined): boolean => {
  if (!curve) return true;
  let baked = bakedCurves.get(curve);
  if (baked === undefined) {
    baked = !("sample" in curve) && curve.every((key) => !("cubic" in key && key.cubic) && !("bezier" in key && key.bezier) && Math.abs(key.frame - Math.round(key.frame)) < FRAME_TOLERANCE);
    bakedCurves.set(curve, baked);
  }
  return baked;
};

export const betweenFrames = (frame: number): { start: number; share: number } | null => {
  const start = Math.floor(frame);
  const share = frame - start;
  return Number.isFinite(frame) && share >= FRAME_TOLERANCE && share <= 1 - FRAME_TOLERANCE ? { start, share } : null;
};

export const readEuler = (curves: Record<string, AnimationCurveKey[]>, frame: number, order?: number): Quaternion => {
  const at = (time: number) => eulerRotation(AXES.map((axis) => (curves[axis] ? interpolate(curves[axis], time) : null) ?? 0), order);
  const between = AXES.every((axis) => isBaked(curves[axis])) ? betweenFrames(frame) : null;
  return between ? Quaternion.Slerp(at(between.start), at(between.start + 1), between.share) : at(frame);
};
