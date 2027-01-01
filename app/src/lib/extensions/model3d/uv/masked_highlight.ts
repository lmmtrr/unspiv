type Rgb = [number, number, number];
type Color = { r: number; g: number; b: number };

export interface MaskedHighlight {
  base: Rgb;
  tint: Rgb;
  shift: [number, number];
  center: [number, number];
  turn: number;
  flip: "mirrored" | "plain" | null;
}

const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const toSrgb = (value: number): number => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055);
const linearOf = ({ r, g, b }: Color): Rgb => [toLinear(r), toLinear(g), toLinear(b)];
const BYTES = Float32Array.from({ length: 256 }, (_, i) => toLinear(i / 255));

export const readMaskedHighlight = ({ colors, floats }: { colors: Record<string, Color>; floats: Record<string, number> }): MaskedHighlight | null => {
  const { _ActualSpecialHighlightTint: tint, _BaseColor: base, _SpecialHighlightTrans: shift, _UvCenterExtend: center } = colors;
  if (!tint) return null;
  return {
    base: base ? linearOf(base) : [1, 1, 1],
    tint: linearOf(tint),
    shift: [shift?.r ?? 0, shift?.g ?? 0],
    center: [center?.r ?? 0.5, center?.g ?? 0.5],
    turn: (floats._SpecialHighlightRot ?? 0) * Math.PI * 2,
    flip: !floats._Flip ? null : floats._InvertFlip ? "mirrored" : "plain",
  };
};

export const bakeMaskedHighlight = (rgba: Uint8Array, width: number, height: number, { base, tint, shift, center, turn, flip }: MaskedHighlight): Uint8Array => {
  const [sin, cos] = [Math.sin(turn), Math.cos(turn)];
  const at = (value: number, size: number) => Math.min(size - 1, Math.max(0, Math.floor(value * size)));
  const sides = flip ? [1, -1] : [1];
  const span = width * sides.length;
  const out = new Uint8Array(span * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height + shift[1] - center[1];
    for (let x = 0; x < span; x++) {
      const column = x % width;
      const from = (y * width + column) * 4;
      const to = (y * span + x) * 4;
      const u = ((column + 0.5) / width - center[0]) * sides[Math.floor(x / width)] + shift[0];
      const covered = rgba[(at(v * cos - u * sin + center[1], height) * width + at(u * cos + v * sin + center[0], width)) * 4 + 3];
      out[to + 3] = 255;
      if (!(covered | rgba[from] | rgba[from + 1] | rgba[from + 2])) continue;
      for (let c = 0; c < 3; c++) {
        const light = BYTES[rgba[from + c]] * base[c] + (covered / 255) * tint[c];
        out[to + c] = light > 0 ? Math.round(Math.min(1, toSrgb(light)) * 255) : 0;
      }
    }
  }
  return out;
};

export const splitHighlightSides = (uvs: ArrayLike<number>, indices: ArrayLike<number>, ranges: Array<{ indexStart: number; indexCount: number }>, flip: "mirrored" | "plain"): Float32Array | null => {
  const own = new Set<number>();
  for (const { indexStart, indexCount } of ranges) for (let i = indexStart; i < indexStart + indexCount; i++) own.add(indices[i]);
  const isInside = (i: number) => ranges.some(({ indexStart, indexCount }) => i >= indexStart && i < indexStart + indexCount);
  for (let i = 0; i < indices.length; i++) if (own.has(indices[i]) && !isInside(i)) return null;
  const out = Float32Array.from(uvs);
  own.forEach((vertex) => (out[vertex * 2] = Math.min(1, Math.max(0, uvs[vertex * 2])) / 2));
  const flipped = new Set<number>();
  for (const { indexStart, indexCount } of ranges) {
    for (let i = indexStart; i + 2 < indexStart + indexCount; i += 3) {
      const [a, b, c] = [indices[i] * 2, indices[i + 1] * 2, indices[i + 2] * 2];
      const area = (uvs[b] - uvs[a]) * (uvs[c + 1] - uvs[a + 1]) - (uvs[b + 1] - uvs[a + 1]) * (uvs[c] - uvs[a]);
      if (flip === "mirrored" ? area > 0 : area < 0) [a, b, c].forEach((at) => flipped.add(at));
    }
  }
  flipped.forEach((at) => (out[at] += 0.5));
  return out;
};
