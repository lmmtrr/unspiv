export type Box = { min: number[]; max: number[] };

const FAR = 10;
const AXES = [0, 1, 2];

const extentOf = ({ min, max }: Box): number => Math.max(...AXES.map((k) => max[k] - min[k]));
const gapBetween = (a: Box, b: Box): number => Math.max(...AXES.map((k) => Math.max(a.min[k] - b.max[k], b.min[k] - a.max[k], 0)));
const union = (a: Box, b: Box): Box => ({ min: AXES.map((k) => Math.min(a.min[k], b.min[k])), max: AXES.map((k) => Math.max(a.max[k], b.max[k])) });
const centerOf = (box: Box, axis: number): number => (box.min[axis] + box.max[axis]) / 2;

export function frameOf(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  const middle = AXES.map((k) => boxes.map((box) => centerOf(box, k)).sort((a, b) => a - b)[boxes.length >> 1]);
  const distance = (box: Box) => Math.max(...AXES.map((k) => Math.abs(centerOf(box, k) - middle[k])));
  const sorted = [...boxes].sort((a, b) => distance(a) - distance(b));
  const near = sorted.slice(0, (boxes.length >> 1) + 1).reduce(union);
  const reach = extentOf(near) * FAR;
  return reach > 0 ? sorted.filter((box) => gapBetween(near, box) <= reach).reduce(union) : sorted.reduce(union);
}
