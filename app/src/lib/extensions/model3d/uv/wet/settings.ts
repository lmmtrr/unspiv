type Vec4 = [number, number, number, number];
export type Rgb = [number, number, number];
export type WetMaterialNames = { name?: string; parents?: string[] };
export type SkinRole = "skin" | "face";

export interface WetSettings {
  dropTiling: Vec4;
  dropShape: Vec4;
  trailShape: Vec4;
  ink: Vec4;
  film: Vec4;
}

export const baseName = (path: string | null | undefined): string => path?.split(/[./]/).pop() ?? "";
export const tokenize = (name: string): string => name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
export const wordPattern = (words: string): RegExp => new RegExp(`(^|[^a-z])(${words})s?($|[^a-z])`);

export const wetSettings = (noStain = false, pattern = noStain ? 1.0 : 0, beads = 0): WetSettings => ({
  dropTiling: [150, 0, 0, 0],
  dropShape: [0.05, 0.12, 0.6, 0],
  trailShape: [0, 0, pattern, beads],
  ink: noStain ? [0, 0, 0, 0] : [0.14, 0.05, 1, 0.42],
  film: [0.35, 0.03, 0.92, noStain ? 1.0 : 1.24],
});

export const wetPattern = (role: SkinRole | null, hair: boolean): number => (hair ? 0 : role === "skin" ? 1 : role === "face" ? 0.4 : 0);

const SKIN_WORD = wordPattern("skin");
const FACE_WORD = wordPattern("face|head");
export const CLOTH_HINT = wordPattern("cloth|body|torso|shirt|blouse|dress|skirt|coat|jacket|pants|trouser|vest|sweater|towel|uniform|outfit|costume");
const HAIR_WORD = wordPattern("hair|bang|ahoge|curl|braid|ponytail|fur");
export const NON_CLOTH_MATERIAL = wordPattern(
  "eye|eyeball|eyebrow|eyelid|pupil|iris|cornea|lash|brow|hair|fur|feather|wing|hat|helm|helmet|shoe|boot|glove|weapon|sword|blade|knife|bow|quiver|shield|hammer|axe|gun|rifle|pistol|wheel",
);

export const skinMaterialRole = (
  slotName: string,
  materialPath: string | null | undefined,
  info: WetMaterialNames | null | undefined,
): SkinRole | null => {
  const parents = (info?.parents ?? []).map(tokenize);
  const labels = [slotName, baseName(materialPath), info?.name ?? ""].map(tokenize);
  if (labels.some((l) => NON_CLOTH_MATERIAL.test(l)) || parents.some((p) => NON_CLOTH_MATERIAL.test(p))) return null;
  if (parents.some((p) => SKIN_WORD.test(p))) return "skin";
  if (parents.some((p) => FACE_WORD.test(p))) return "face";
  if (parents.some((p) => CLOTH_HINT.test(p))) return null;
  if (labels.some((l) => SKIN_WORD.test(l))) return "skin";
  if (labels.some((l) => FACE_WORD.test(l))) return "face";
  return null;
};

export const isHairMaterial = (
  slotName: string,
  materialPath: string | null | undefined,
  info: WetMaterialNames | null | undefined,
): boolean => {
  const labels = [slotName, baseName(materialPath), info?.name ?? "", ...(info?.parents ?? [])].map(tokenize);
  return labels.some((l) => HAIR_WORD.test(l));
};
