import { tokenize, wordPattern, type Rgb } from "./settings";

export interface WetBone {
  name: string;
  parent?: number | null;
  rotation: [number, number, number, number];
  translation: [number, number, number];
  scale: [number, number, number];
}

export const sampleSkinColor = (pixels: Uint8Array, accept?: (pixelIndex: number) => boolean): Rgb | null => {
  const texels = Math.floor(pixels.length / 4);
  if (texels === 0) return null;
  const budget = accept ? 16384 : 4096;
  const step = Math.max(1, Math.floor(texels / budget)) * 4;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let i = 0; i + 3 < pixels.length; i += step) {
    if (accept && !accept(i >> 2)) continue;
    if (pixels[i + 3] < 200) continue;
    const r = pixels[i] / 255;
    const g = pixels[i + 1] / 255;
    const b = pixels[i + 2] / 255;
    if (r > 0.35 && g > 0.2 && r > g && g >= b * 0.85 && r - b > 0.04) {
      rs.push(r);
      gs.push(g);
      bs.push(b);
    }
  }
  if (rs.length < 8) return null;
  const median = (values: number[]): number => {
    values.sort((a, b) => a - b);
    return values[values.length >> 1];
  };
  return [median(rs) ** 2.2, median(gs) ** 2.2, median(bs) ** 2.2];
};

const EXCLUDED_BONE = wordPattern(
  "dyn|phy|sec|skirt|shawl|cape|cloak|coat|dress|hem|frill|ribbon|strap|belt|scarf|tassel|chain|cloth|sleeve|cuff|flap|apron|robe|veil|pendulum|dangle|hair|curl|bang|ponytail|braid|ahoge|hat|cap|helm|helmet|crown|visor|wp|weapon|prop|equip|pistol|sword|rifle|gun|shield|hammer|axe|knife|saw|whip|lantern|bag|pouch|holster|sheath|scabbard|umbrella|wheel|hand|thumb|index|middle|ring|pinky|finger|wrist|palm|foot|toe|ball|heel|ankle|head|face|eye|eyeball|eyebrow|eyelid|upeyelid|loweyelid|pupil|iris|jaw|tongue|teeth|tooth|lip|lipup|lipdown|brow|cheek|nose|chin|ear|eardrop|horn|antler|tail|wing|feather|fur",
);
const INCLUDED_BONE = wordPattern(
  "pelvis|hip|spine|chest|chestup|breast|bust|torso|clavicle|collar|scapula|shoulder|neck|upperarm|lowerarm|forearm|arm|bicep|tricep|thigh|upleg|calf|shin|lowerleg|knee|kneeback|leg|butt",
);
const END_JOINT_BONE = wordPattern("hand|wrist|foot|ankle|head");

const boneWorldPositions = (bones: WetBone[]): Float32Array => {
  const out = new Float32Array(bones.length * 3);
  for (let i = 0; i < bones.length; i++) {
    let x = 0;
    let y = 0;
    let z = 0;
    for (let cur = i, steps = 0; cur >= 0 && cur < bones.length && steps < bones.length; cur = bones[cur].parent ?? -1, steps++) {
      const { scale: s, rotation: q, translation: t } = bones[cur];
      const sx = x * s[0];
      const sy = y * s[1];
      const sz = z * s[2];
      const tx = 2 * (q[1] * sz - q[2] * sy);
      const ty = 2 * (q[2] * sx - q[0] * sz);
      const tz = 2 * (q[0] * sy - q[1] * sx);
      x = sx + q[3] * tx + (q[1] * tz - q[2] * ty) + t[0];
      y = sy + q[3] * ty + (q[2] * tx - q[0] * tz) + t[1];
      z = sz + q[3] * tz + (q[0] * ty - q[1] * tx) + t[2];
    }
    out[i * 3] = x;
    out[i * 3 + 1] = y;
    out[i * 3 + 2] = z;
  }
  return out;
};

const segmentDistanceSq = (
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): number => {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / lenSq)) : 0;
  const dx = px - (ax + abx * t);
  const dy = py - (ay + aby * t);
  const dz = pz - (az + abz * t);
  return dx * dx + dy * dy + dz * dz;
};

export const computeWetClingFromPositions = (
  boneNames: string[],
  boneParents: number[],
  bonePos: Float32Array,
  positions: ArrayLike<number>,
  skinIndices: ArrayLike<number>,
  skinWeights: ArrayLike<number>,
): Float32Array | null => {
  const boneCount = boneNames.length;
  const vertexCount = Math.floor(positions.length / 3);
  if (vertexCount === 0 || boneCount === 0 || bonePos.length < boneCount * 3 || skinIndices.length < vertexCount * 4 || skinWeights.length < vertexCount * 4) {
    return null;
  }
  const boneTokens = boneNames.map((name) => tokenize(name));
  const cling = boneTokens.map((token, index) => {
    if (!INCLUDED_BONE.test(token)) return false;
    for (let cur = index, steps = 0; cur >= 0 && cur < boneCount && steps < boneCount; cur = boneParents[cur] ?? -1, steps++) {
      if (EXCLUDED_BONE.test(boneTokens[cur])) return false;
    }
    return true;
  });
  if (!cling.some(Boolean)) return null;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertexCount * 3; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
  if (!(span > 0)) return null;
  const inner = span * 0.12;
  const outer = span * 0.22;
  const innerSq = inner * inner;
  const outerSq = outer * outer;

  const targets: number[][] = Array.from({ length: boneCount }, () => []);
  for (let child = 0; child < boneCount; child++) {
    const parent = boneParents[child] ?? -1;
    if (parent >= 0 && parent < boneCount && cling[parent] && (cling[child] || END_JOINT_BONE.test(boneTokens[child]))) {
      targets[parent].push(child);
    }
  }
  for (let index = 0; index < boneCount; index++) {
    if (cling[index] && targets[index].length === 0) {
      const parent = boneParents[index] ?? -1;
      targets[index].push(parent >= 0 && parent < boneCount && cling[parent] ? parent : index);
    }
  }

  const out = new Float32Array(vertexCount);
  let hasPositive = false;
  for (let v = 0; v < vertexCount; v++) {
    const px = positions[v * 3];
    const py = positions[v * 3 + 1];
    const pz = positions[v * 3 + 2];
    let sum = 0;
    const base = v * 4;
    for (let k = 0; k < 4; k++) {
      const w = skinWeights[base + k];
      if (!(w > 0)) continue;
      const bi = skinIndices[base + k];
      if (bi >= boneCount || !cling[bi]) continue;
      const ax = bonePos[bi * 3];
      const ay = bonePos[bi * 3 + 1];
      const az = bonePos[bi * 3 + 2];
      let minDistSq = Infinity;
      for (const end of targets[bi]) {
        const dSq = segmentDistanceSq(px, py, pz, ax, ay, az, bonePos[end * 3], bonePos[end * 3 + 1], bonePos[end * 3 + 2]);
        if (dSq < minDistSq) minDistSq = dSq;
      }
      if (minDistSq >= outerSq) continue;
      if (minDistSq <= innerSq) {
        sum += w;
      } else {
        const t = (Math.sqrt(minDistSq) - inner) / (outer - inner);
        sum += w * (1 - t * t * (3 - 2 * t));
      }
    }
    const clamped = sum > 1 ? 1 : sum;
    out[v] = clamped;
    if (clamped > 0.001) hasPositive = true;
  }
  return hasPositive ? out : null;
};

export const computeWetCling = (
  bones: WetBone[],
  positions: Float32Array,
  skinIndices: Uint32Array,
  skinWeights: Float32Array,
): Float32Array | null => {
  if (bones.length === 0) return null;
  return computeWetClingFromPositions(
    bones.map((b) => b.name),
    bones.map((b) => b.parent ?? -1),
    boneWorldPositions(bones),
    positions,
    skinIndices,
    skinWeights,
  );
};
