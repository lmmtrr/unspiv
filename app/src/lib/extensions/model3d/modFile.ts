import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { Scene } from '@babylonjs/core/scene';
import { AssetContainer } from '@babylonjs/core/assetContainer';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import type { Texture } from '@babylonjs/core/Materials/Textures/texture';
import type { LoadedModelFile } from './fileModel';
import { modPartNames, modVertexData, type ModPart } from './modGeometry';
import { decodeTexture } from './unityProject';

const BUFFERS_RATIO = 0.4;

export async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.arrayBuffer();
}

export async function loadModFile(scene: Scene, path: string, onProgress: (ratio: number) => void): Promise<LoadedModelFile> {
  const parts = await invoke<ModPart[]>('mod_parts', { path });
  const paths = [...new Set(parts.flatMap((part) => [part.vertices.path, part.indices, ...(part.uvs ? [part.uvs.path] : [])]))];
  const buffers = new Map(await Promise.all(paths.map(async (p) => [p, await fetchBytes(convertFileSrc(p))] as const)));
  onProgress(BUFFERS_RATIO);
  const textures = new Map<string, Texture | null>();
  const images = [...new Set(parts.flatMap((part) => (part.texture ? [part.texture] : [])))];
  await Promise.all(images.map(async (image) => {
    textures.set(image, await decodeTexture(scene, image, 0));
    onProgress(BUFFERS_RATIO + (1 - BUFFERS_RATIO) * (textures.size / images.length));
  }));
  const container = new AssetContainer(scene);
  const root = new TransformNode('fileRoot', scene);
  const meshes: Mesh[] = [];
  if (scene.isDisposed) {
    for (const tex of textures.values()) tex?.dispose();
    return { container, root, meshes, groups: [], gltf: null, disposers: [] };
  }
  const names = modPartNames(parts);
  parts.forEach((part, i) => {
    const data = modVertexData(part, buffers);
    if (!data) return;
    const mesh = new Mesh(names[i], scene);
    data.applyToMesh(mesh);
    const material = new StandardMaterial(names[i], scene);
    material.specularColor = Color3.Black();
    material.backFaceCulling = false;
    material.diffuseTexture = (part.texture && textures.get(part.texture)) || null;
    mesh.material = material;
    mesh.parent = root;
    meshes.push(mesh);
    container.materials.push(material);
  });
  for (const tex of textures.values()) {
    if (tex) container.textures.push(tex);
  }
  container.meshes.push(...meshes);
  return { container, root, meshes, groups: [], gltf: null, disposers: [] };
}
