import type { JSONValue, MeshMeta, UnityObject } from "./types";

type Data = Record<string, JSONValue>;

const idOf = (pointer: JSONValue | undefined): string => String((pointer as Data | null | undefined)?.path_id ?? "");

export function linkUnsetMeshes(objects: UnityObject[], gameObjects: Map<string, UnityObject>, meshes: Map<string, MeshMeta[]>, holdsBones: (bones: string[], hashes: number[]) => boolean = () => false): void {
  let byName: Map<string, MeshMeta[]> | null = null;
  for (const obj of objects) {
    const renderer = obj?.SkinnedMeshRenderer as Data | undefined;
    if (!renderer || renderer.customSkin || String(renderer.mesh_path_id ?? "") !== "0") continue;
    const bones = Array.isArray(renderer.bone_path_ids) ? renderer.bone_path_ids.map((id) => String(id ?? "")) : [];
    const name = String((gameObjects.get(idOf(renderer.m_GameObject)) as Data | undefined)?.name ?? "");
    if (!bones.length || !name) continue;
    byName ??= groupByName(meshes);
    const named = byName.get(name) ?? [];
    const exact = named.filter((mesh) => mesh.m_BoneNameHashes?.length === bones.length);
    const isWithin = ({ m_BoneNameHashes: hashes }: MeshMeta) => !!hashes?.length && hashes.length < bones.length && holdsBones(bones, hashes);
    const found = exact.length ? exact : named.filter(isWithin);
    if (!found.length || found.some((mesh) => mesh.m_VertexCount !== found[0].m_VertexCount)) continue;
    renderer.mesh_path_id = String(found[0].path_id);
    renderer.linkedByName = true;
  }
}

const isUnset = (id: unknown): boolean => ["", "0"].includes(String(id ?? ""));

export function linkUnsetMaterials(objects: UnityObject[], meshIdOf: (renderer: Data) => string, materialIdOf: (pointer: Data, renderer: Data) => string): void {
  const materialsOf = (renderer: Data) => (Array.isArray(renderer.m_Materials) ? renderer.m_Materials : []) as Data[];
  const renderers = objects.map((obj) => obj?.SkinnedMeshRenderer as Data | undefined).filter((renderer): renderer is Data => !!renderer);
  const bare = new Set(renderers.filter((renderer) => renderer.linkedByName && materialsOf(renderer).every((pointer) => isUnset(idOf(pointer)))));
  if (!bare.size) return;
  const looks = new Map<string, Map<string, string[]>>();
  for (const renderer of renderers) {
    if (bare.has(renderer)) continue;
    const ids = materialsOf(renderer).map((pointer) => materialIdOf(pointer, renderer));
    if (ids.every(isUnset)) continue;
    const mesh = meshIdOf(renderer);
    looks.set(mesh, (looks.get(mesh) ?? new Map<string, string[]>()).set(ids.join(), ids));
  }
  for (const renderer of bare) {
    const found = [...(looks.get(meshIdOf(renderer))?.values() ?? [])];
    if (found.length === 1) renderer.m_Materials = found[0].map((id) => ({ file_id: 0, path_id: id || "0" }));
  }
}

export function hasNoOwnBones(renderer: Data): boolean {
  const bones = renderer.bone_path_ids;
  return Array.isArray(bones) && bones.length > 0 && bones.every(isUnset);
}

export function bonesInMeshOrder(current: string[], hashes: number[], transformOf: (hash: number) => string | undefined): string[] | null {
  const mapped = hashes.map((hash) => transformOf(hash) ?? "");
  const own = new Set(current);
  const isSameSet = mapped.length === current.length && new Set(mapped).size === own.size && mapped.every((id) => own.has(id));
  return isSameSet ? mapped : null;
}

function groupByName(meshes: Map<string, MeshMeta[]>): Map<string, MeshMeta[]> {
  const groups = new Map<string, MeshMeta[]>();
  for (const mesh of [...meshes.values()].flat()) {
    if (!mesh.name || !mesh.path_id) continue;
    const group = groups.get(mesh.name);
    if (group) group.push(mesh);
    else groups.set(mesh.name, [mesh]);
  }
  return groups;
}
