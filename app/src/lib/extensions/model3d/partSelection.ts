export function triangleRuns(submesh: number, triangles: readonly number[]): Array<[number, number, number]> {
  const runs: Array<[number, number, number]> = [];
  for (const t of triangles) {
    const last = runs[runs.length - 1];
    if (last && last[1] + last[2] === t) last[2]++;
    else runs.push([submesh, t, 1]);
  }
  return runs;
}
