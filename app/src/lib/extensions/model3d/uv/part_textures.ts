import { getPointerPathId, resolvePointer, type ExternalRefIndex } from "./external_refs";
import type { JSONValue, TextureMeta, UnityObject } from "./types";

type Json = Record<string, JSONValue>;
type Lookup = { externalRefs?: ExternalRefIndex; textures: Map<string, TextureMeta>; texturesByFile?: Map<string, Map<string, TextureMeta>> };

export interface PartTexture {
  texture: TextureMeta;
  scale: { x: number; y: number };
  offset: { x: number; y: number };
}

const listOf = (value: JSONValue | undefined): Json[] => (Array.isArray(value) ? (value as Json[]) : []);

export const linkPartTextures = (objects: UnityObject[], lookup: Lookup): void => {
  const scripts = objects.flatMap((obj) => (obj?.PartTexture ? [obj.PartTexture as Json] : []));
  if (scripts.length === 0) return;
  const all = new Map<string, Json>();
  const byFile = new Map<string, Map<string, Json>>();
  scripts.forEach((script) => {
    const [file, id] = [String(script.sourceFileName || ""), String(script.path_id)];
    all.set(id, script);
    byFile.set(file, (byFile.get(file) ?? new Map<string, Json>()).set(id, script));
  });
  const find = (pointer: JSONValue | undefined, owner: Json) => resolvePointer(lookup.externalRefs, pointer as Json, owner, byFile, all);
  const renderers = new Map(
    objects.flatMap((obj) => {
      const renderer = (obj?.SkinnedMeshRenderer || obj?.MeshRenderer) as Json | undefined;
      return renderer ? [[String(renderer.path_id), renderer] as const] : [];
    }),
  );
  for (const face of scripts) {
    const config = find(face.characterExpTexConfig, face);
    if (!config) continue;
    for (const pointer of listOf(face.baseParts)) {
      const part = find(pointer, face);
      const renderer = part && renderers.get(getPointerPathId(part.m_renderer as Json));
      if (!renderer) continue;
      const choices = listOf(config.infoList).filter((info) => info.part === part.m_part);
      const chosen = choices.find((info) => info.index === part.index) ?? choices[0];
      const texture = chosen && resolvePointer(lookup.externalRefs, chosen.tex as Json, config, lookup.texturesByFile, lookup.textures);
      if (!texture) continue;
      const { x = 1, y = 1, z = 0, w = 0 } = (chosen.st ?? {}) as Record<string, number>;
      renderer.partTexture = { texture, scale: { x, y }, offset: { x: z, y: w } } as never as JSONValue;
    }
  }
};
