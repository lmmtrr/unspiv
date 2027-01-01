import type { UnrealMesh } from "./types";

const SAMPLES = 500;
const MIN_SHARED = 0.5;

export const coversSurface = ({ sections, indices, positions }: Pick<UnrealMesh, "sections" | "indices" | "positions">, slot: number): boolean => {
  const vertices = (isOwn: boolean) =>
    sections.filter((s) => (s.material_index === slot) === isOwn).map((s) => indices.subarray(s.first_index, s.first_index + s.index_count));
  const own = vertices(true);
  const step = Math.max(1, Math.floor(own.reduce((sum, part) => sum + part.length, 0) / SAMPLES));
  const keyOf = (v: number) => `${positions[v * 3]},${positions[v * 3 + 1]},${positions[v * 3 + 2]}`;
  const sampled = new Set<string>();
  const columns = new Set<number>();
  for (const part of own) {
    for (let i = 0; i < part.length; i += step) {
      sampled.add(keyOf(part[i]));
      columns.add(positions[part[i] * 3]);
    }
  }
  const shared = new Set<string>();
  for (const part of vertices(false)) {
    for (const v of part) {
      if (!columns.has(positions[v * 3])) continue;
      const key = keyOf(v);
      if (sampled.has(key)) shared.add(key);
    }
  }
  return sampled.size > 0 && shared.size / sampled.size >= MIN_SHARED;
};
