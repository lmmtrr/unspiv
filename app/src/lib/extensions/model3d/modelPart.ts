import type { Scene } from '@babylonjs/core/scene';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import type { Vector3 } from '@babylonjs/core/Maths/math.vector';

export const PART_STRIDE = 1024;

export interface Part {
  name: string;
  meshes: Mesh[];
  subNames: string[];
  visible: Set<number>;
  initial: Set<number>;
}

export interface ModelView {
  readonly scene: Scene | null;
  readonly canvas: HTMLCanvasElement;
  readonly parts: Part[];
  readonly width: number;
  readonly height: number;
  readonly baseCamera: { target: Vector3; radius: number; alpha: number; beta: number } | null;
}

export const originalSubMeshes = (mesh: Mesh): SubMesh[] => {
  mesh.metadata ??= {};
  mesh.metadata.originalSubMeshes ??= [...mesh.subMeshes];
  return mesh.metadata.originalSubMeshes;
};
