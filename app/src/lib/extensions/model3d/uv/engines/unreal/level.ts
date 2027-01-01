import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import "@babylonjs/core/Meshes/thinInstanceMesh";
import type { UnrealMesh } from "./types";

const COPY_SIZE = 10;
const TRIM_MIN_COPIES = 100;
const TRIM_SHARE = 0.05;
const MIRROR = Matrix.Scaling(-1, 1, 1);

export interface Frame {
  min: number[];
  max: number[];
}

export const isLevel = (meshes: UnrealMesh[]): boolean => meshes.some((m) => m.copies);

export const copyMatrices = (copies: number[]): Matrix[] =>
  Array.from({ length: Math.floor(copies.length / COPY_SIZE) }, (_, i) => {
    const at = i * COPY_SIZE;
    return Matrix.Compose(
      Vector3.FromArray(copies, at + 7),
      Quaternion.FromArray(copies, at + 3),
      Vector3.FromArray(copies, at),
    );
  });

export const splitMirrored = (matrices: Matrix[]): Array<{ matrices: Float32Array; mirrored: boolean }> =>
  [false, true].flatMap((mirrored) => {
    const group = matrices.filter((m) => m.determinant() < 0 === mirrored);
    if (group.length === 0) return [];
    const out = new Float32Array(group.length * 16);
    group.forEach((m, i) => (mirrored ? m.multiply(MIRROR) : m).copyToArray(out, i * 16));
    return [{ matrices: out, mirrored }];
  });

const extentOf = (positions: Float32Array): [Vector3, Vector3] => {
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  for (let i = 0; i < positions.length; i += 3) {
    min.minimizeInPlaceFromFloats(positions[i], positions[i + 1], positions[i + 2]);
    max.maximizeInPlaceFromFloats(positions[i], positions[i + 1], positions[i + 2]);
  }
  return [min, max];
};

export const frameOfCopies = (meshes: UnrealMesh[]): Frame | null => {
  const centers: number[][] = [[], [], []];
  const all: Frame = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const { positions, copies } of meshes) {
    if (!copies || positions.length === 0) continue;
    const [low, high] = extentOf(positions);
    const center = low.add(high).scale(0.5);
    const half = high.subtract(low).scale(0.5).asArray();
    for (const matrix of copyMatrices(copies)) {
      const at = Vector3.TransformCoordinates(center, matrix).asArray();
      for (let k = 0; k < 3; k++) {
        const reach = Math.abs(matrix.m[k]) * half[0] + Math.abs(matrix.m[4 + k]) * half[1] + Math.abs(matrix.m[8 + k]) * half[2];
        centers[k].push(at[k]);
        all.min[k] = Math.min(all.min[k], at[k] - reach);
        all.max[k] = Math.max(all.max[k], at[k] + reach);
      }
    }
  }
  const count = centers[0].length;
  if (count === 0) return null;
  if (count < TRIM_MIN_COPIES) return all;
  const sorted = centers.map((values) => values.sort((a, b) => a - b));
  const pick = (share: number) => sorted.map((values) => values[Math.round((count - 1) * share)]);
  return { min: pick(TRIM_SHARE), max: pick(1 - TRIM_SHARE) };
};
