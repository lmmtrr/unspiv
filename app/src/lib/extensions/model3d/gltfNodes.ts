import type { AssetContainer } from '@babylonjs/core/assetContainer';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';

export function nodeIndexMap({ container }: { container: Pick<AssetContainer, 'transformNodes' | 'meshes'> }): Map<number, TransformNode> {
  const map = new Map<number, TransformNode>();
  for (const node of [...container.transformNodes, ...container.meshes]) {
    const pointers: string[] = (node as unknown as { _internalMetadata?: { gltf?: { pointers?: string[] } } })._internalMetadata?.gltf?.pointers ?? [];
    for (const p of pointers) {
      const m = /^\/nodes\/(\d+)$/.exec(p);
      if (m && !map.has(Number(m[1]))) map.set(Number(m[1]), node);
    }
  }
  return map;
}
