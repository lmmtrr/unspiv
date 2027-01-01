import type { LoadedFile, UnityObject } from "../../types";
import type { UnrealFileData, UnrealLoadResult, UnrealMesh } from "./types";
import { hasSoftParts } from "./physics";

const SAME_SIZE = 0.01;

const boundsOf = (positions: ArrayLike<number>): number[] => {
  const out = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const axis = i % 3;
    out[axis] = Math.min(out[axis], positions[i]);
    out[axis + 3] = Math.max(out[axis + 3], positions[i]);
  }
  return out;
};

type Part = Pick<UnrealMesh, "id" | "path" | "isStatic" | "placement" | "materials" | "positions">;

const fileName = (path: string): string => path.split("/").pop()!.toLowerCase();

const sharedPrefix = (a: string, b: string): number => {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
};

export const overlappingParts = (meshes: Part[]): Set<string> => {
  const hidden = new Set<string>();
  const kept: Array<{ mesh: Part; seat: string; materials: string; bounds: number[] }> = [];
  const affinity = (mesh: Part) => sharedPrefix(fileName(mesh.path), fileName(mesh.placement?.host ?? ""));
  for (const mesh of meshes) {
    if (mesh.isStatic || !mesh.placement?.bone) continue;
    const { host, bone, translation, rotation, scale } = mesh.placement;
    const seat = JSON.stringify([host, bone, translation, rotation, scale]);
    const materials = JSON.stringify([...new Set(mesh.materials.map((m) => m.material ?? ""))].sort());
    const bounds = boundsOf(mesh.positions);
    const size = Math.max(bounds[3] - bounds[0], bounds[4] - bounds[1], bounds[5] - bounds[2]);
    const twin = kept.find(
      (o) =>
        o.seat === seat &&
        (o.materials === materials || o.mesh.positions.length === mesh.positions.length) &&
        o.bounds.every((v, i) => Math.abs(v - bounds[i]) <= size * SAME_SIZE),
    );
    if (!twin) kept.push({ mesh, seat, materials, bounds });
    else if (affinity(mesh) > affinity(twin.mesh)) {
      hidden.add(twin.mesh.id);
      Object.assign(twin, { mesh, materials, bounds });
    } else hidden.add(mesh.id);
  }
  return hidden;
};

export const unrealLoadedFile = (result: UnrealLoadResult, name: string, engine: string): LoadedFile | null => {
  const { envId, meshes, lights, fog, sockets, textures, animations } = result;
  if (meshes.length === 0 && sockets.length === 0 && animations.length === 0) return null;
  const overlapping = overlappingParts(meshes);
  const objects: UnityObject[] = meshes.map((m) => ({
    [m.isStatic ? "MeshRenderer" : "SkinnedMeshRenderer"]: {
      path_id: m.id,
      name: m.name,
      m_Enabled: !overlapping.has(m.id),
      texture_path_ids: [],
    },
  }));
  if (meshes.some((m) => hasSoftParts(m.bones, m.physicsBones))) {
    objects.push({ SpringBone: { path_id: `ue:physics:${envId}`, m_Enabled: true, label: "Physics" } });
  }
  const engineData: UnrealFileData = { envId, meshes, lights, fog, sockets, textures, animations };
  return { name, engine, engineData, objects, idSuffix: "", isExpanded: true };
};
