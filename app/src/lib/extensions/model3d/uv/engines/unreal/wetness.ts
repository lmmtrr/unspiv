import type { UnrealMaterialSlot, UnrealMesh, UnrealTexture } from "./types";
import { baseName, NON_CLOTH_MATERIAL, skinMaterialRole, tokenize, wordPattern, type Rgb } from "../../wet/settings";
import { computeWetCling, sampleSkinColor } from "../../wet/cling";

export { computeWetCling, sampleSkinColor };

const NON_CLOTH_MESH = wordPattern("face|head|hair|hat|helm|helmet|eye|weapon|prop|pet|mount");
const NON_CLOTH_FOLDER = /(^|\/)(weapons?|pets?|props?|mounts?)(\/|$)/i;

export const isClothWetTarget = (
  mesh: Pick<UnrealMesh, "isStatic" | "name" | "path">,
  slot: Pick<UnrealMaterialSlot, "slot_name" | "material" | "info">,
): boolean => {
  if (mesh.isStatic) return false;
  if (NON_CLOTH_MESH.test(tokenize(mesh.name)) || NON_CLOTH_MESH.test(tokenize(baseName(mesh.path))) || NON_CLOTH_FOLDER.test(mesh.path)) {
    return false;
  }
  if (skinMaterialRole(slot.slot_name, slot.material, slot.info) !== null) return false;
  const labels = [slot.slot_name, baseName(slot.material), slot.info?.name ?? "", ...(slot.info?.parents ?? [])].map(tokenize);
  return !labels.some((l) => NON_CLOTH_MATERIAL.test(l));
};

export const pickCharacterSkinColor = (
  meshes: Iterable<Pick<UnrealMesh, "materials">>,
  source: (path: string | null | undefined) => UnrealTexture | undefined,
): Rgb | null => {
  let fallback: UnrealTexture | undefined;
  for (const mesh of meshes) {
    for (const slot of mesh.materials) {
      const role = skinMaterialRole(slot.slot_name, slot.material, slot.info);
      if (!role) continue;
      const tex = source(slot.baseColor);
      if (!tex) continue;
      if (role === "skin") {
        const color = sampleSkinColor(tex.pixels);
        if (color) return color;
      } else {
        fallback ??= tex;
      }
    }
  }
  return fallback ? sampleSkinColor(fallback.pixels) : null;
};
