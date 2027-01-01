import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3 } from "@babylonjs/core/Maths/math.color";

type Rgb = { r: number; g: number; b: number };
type Rgba = Rgb & { a: number };
type Pair = { x: number; y: number };
export type Tint = { name: string; hdr: boolean; neutral?: number[] };

const AMBIENT = 0.1;

export const readTint = (used: Tint[] | null | undefined, colors: Record<string, Rgba>): Tint | null | undefined =>
  used ? (used.find(({ name }) => colors[name]) ?? null) : undefined;

export const fromNeutral = <T extends Rgb>(color: T, tint: Tint | null | undefined): T => {
  const [r, g, b] = tint?.neutral ?? [1, 1, 1];
  return { ...color, r: color.r / r, g: color.g / g, b: color.b / b };
};

export const readTiling = (tiled: string[] | null | undefined, baseTexture: string, { _Tiling: scale, _Offset: offset }: Record<string, Rgba>): { scale: Pair; offset: Pair } | null =>
  tiled?.includes(baseTexture) && scale && offset ? { scale: { x: scale.r, y: scale.g }, offset: { x: offset.r, y: offset.g } } : null;

export const shownTint = ({ r, g, b }: Rgb, hdr: boolean): Rgb => {
  const show = (value: number) => (hdr ? Math.max(0, value) ** (1 / 2.2) : value);
  return { r: show(r), g: show(g), b: show(b) };
};

export const paint = (material: StandardMaterial, { r, g, b }: Rgb): void => {
  material.diffuseColor = new Color3(r, g, b);
  material.emissiveColor = new Color3(r * AMBIENT, g * AMBIENT, b * AMBIENT);
};
