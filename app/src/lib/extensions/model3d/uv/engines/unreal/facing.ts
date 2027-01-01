type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

export type FacingBone = { name: string; parent?: number; rotation: Quat; translation: Vec3 };

const SIDE_TOKEN = /(^|[-_. :])(l|r|left|right)(?=$|[-_. :])/i;
const SIDE_WORD = /left|right/i;

const rotate = (q: Quat, v: Vec3): Vec3 => {
  const [x, y, z, w] = q;
  const t: Vec3 = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
  return [
    v[0] + w * t[0] + (y * t[2] - z * t[1]),
    v[1] + w * t[1] + (z * t[0] - x * t[2]),
    v[2] + w * t[2] + (x * t[1] - y * t[0]),
  ];
};

const multiply = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

const globalPositions = (bones: FacingBone[]): Vec3[] => {
  const positions: Vec3[] = [];
  const rotations: Quat[] = [];
  bones.forEach((b) => {
    const p = b.parent ?? -1;
    if (p < 0 || p >= positions.length) {
      positions.push(b.translation);
      rotations.push(b.rotation);
      return;
    }
    const r = rotate(rotations[p], b.translation);
    positions.push([positions[p][0] + r[0], positions[p][1] + r[1], positions[p][2] + r[2]]);
    rotations.push(multiply(rotations[p], b.rotation));
  });
  return positions;
};

const sideOf = (name: string): { key: string; left: boolean } | null => {
  const token = SIDE_TOKEN.exec(name);
  if (token) {
    const side = token[2].toLowerCase();
    return { key: name.slice(0, token.index) + token[1] + "#" + name.slice(token.index + token[0].length), left: side[0] === "l" };
  }
  const word = SIDE_WORD.exec(name);
  if (!word) return null;
  return { key: name.slice(0, word.index) + "#" + name.slice(word.index + word[0].length), left: word[0][0].toLowerCase() === "l" };
};

export const lateralPairs = (bones: FacingBone[]): { count: number; x: number; z: number } => {
  const positions = globalPositions(bones);
  const sides = new Map<string, { left?: Vec3; right?: Vec3 }>();
  bones.forEach((b, i) => {
    const side = sideOf(b.name);
    if (!side) return;
    const entry = sides.get(side.key.toLowerCase()) ?? {};
    entry[side.left ? "left" : "right"] = positions[i];
    sides.set(side.key.toLowerCase(), entry);
  });
  let count = 0;
  let x = 0;
  let z = 0;
  sides.forEach(({ left, right }) => {
    if (!left || !right) return;
    count++;
    x += left[0] - right[0];
    z += left[2] - right[2];
  });
  return { count, x, z };
};

export const facingYaw = ({ count, x, z }: { count: number; x: number; z: number }): number => {
  if (count === 0 || Math.hypot(x, z) < 1e-6) return 0;
  const quarter = Math.round(Math.atan2(z, -x) / (Math.PI / 2));
  return (((quarter % 4) + 4) % 4) * (Math.PI / 2);
};

export const sceneFacingYaw = (skeletons: FacingBone[][]): number => {
  const votes = new Map<number, number>();
  skeletons.forEach((bones) => {
    const pairs = lateralPairs(bones);
    if (pairs.count === 0) return;
    const yaw = facingYaw(pairs);
    votes.set(yaw, (votes.get(yaw) ?? 0) + pairs.count);
  });
  let best = 0;
  votes.forEach((weight, yaw) => {
    const current = votes.get(best) ?? 0;
    if (weight > current || (weight === current && best !== 0 && yaw < best)) best = yaw;
  });
  return best;
};
