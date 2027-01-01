import { convertFileSrc } from '@tauri-apps/api/core';
import type { Scene } from '@babylonjs/core/scene';
import type { AssetContainer } from '@babylonjs/core/assetContainer';
import type { FBXSceneData } from '@babylonjs/loaders/FBX/interpreter/fbxInterpreter';
import type { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import { LoadAssetContainerAsync } from '@babylonjs/core/Loading/sceneLoader';
import { FileToolsOptions } from '@babylonjs/core/Misc/fileTools';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { registerBuiltInLoaders } from '@babylonjs/loaders/dynamic';
import { RegisterMmdModelLoaders } from 'babylon-mmd/esm/Loader/dynamic';
import { RegisterDxBmpTextureLoader } from 'babylon-mmd/esm/Loader/registerDxBmpTextureLoader';
import 'babylon-mmd/esm/Loader/mmdModelLoader';
import 'babylon-mmd/esm/Loader/mmdOutlineRenderer';
import { fetchBytes, loadModFile } from './modFile';
import FbxWorker from './fbx.worker?worker';

const PREFIX = 'https://unspiv.file/';
const PLUGIN_EXTENSIONS: Record<string, string> = { vrm: '.glb' };
const FETCH_SHARE = 0.2;
const FBX_FETCHED_RATIO = 0.05;
const PARSED_RATIO = 0.35;
const INTERPRETED_RATIO = 0.75;
const PAINT_WAIT_MS = 16;
const BACK_FACING = new Set(['pmx', 'pmd']);

export type GltfJson = { extensions?: Record<string, unknown>; [key: string]: any };

export interface LoadedModelFile {
  container: AssetContainer;
  root: TransformNode;
  meshes: Mesh[];
  groups: AnimationGroup[];
  gltf: GltfJson | null;
  disposers: Array<() => void>;
}

let registered = false;
let linkedTextures: Record<string, string> = {};

function toAssetUrl(url: string): string {
  if (!url.startsWith(PREFIX)) return url;
  let path = url.slice(PREFIX.length).replace(/\\/g, '/');
  try {
    path = decodeURIComponent(path);
  } catch {}
  const windows = /^[A-Za-z]:/.test(path);
  const parts: string[] = [];
  for (const seg of path.split(/[\\/]/)) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  const slashed = windows ? parts.join('/') : `/${parts.join('/')}`;
  return convertFileSrc(linkedTextures[slashed.toLowerCase()] ?? (windows ? parts.join('\\') : slashed));
}

function register() {
  if (registered) return;
  registered = true;
  registerBuiltInLoaders();
  RegisterMmdModelLoaders();
  RegisterDxBmpTextureLoader();
  const previous = FileToolsOptions.PreprocessUrl;
  FileToolsOptions.PreprocessUrl = (url: string) => previous(toAssetUrl(url));
}

function sourceUrl(path: string): string {
  return PREFIX + path.split(/[\\/]/).map(encodeURIComponent).join('/');
}

function modelFileExtension(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1).toLowerCase();
}

function parseFbx(data: ArrayBuffer, onParsed: () => void): Promise<FBXSceneData | null> {
  const worker = new FbxWorker();
  return new Promise<FBXSceneData | null>((resolve, reject) => {
    worker.onmessage = ({ data: message }) => {
      if (message.parsed) onParsed();
      else resolve(message.scene);
    };
    worker.onerror = (e) => reject(new Error(e.message));
    worker.postMessage(data, [data]);
  }).finally(() => worker.terminate());
}

async function loadFbx(scene: Scene, path: string, onProgress: (ratio: number) => void): Promise<AssetContainer | null> {
  const url = sourceUrl(path);
  const data = await fetchBytes(toAssetUrl(url));
  onProgress(FBX_FETCHED_RATIO);
  const parsed = await parseFbx(data, () => onProgress(PARSED_RATIO)).catch((e) => {
    window.__UNSPIV_LOG__?.('warn', `fbx worker ${path}: ${e}`);
    return null;
  });
  if (!parsed) return null;
  onProgress(INTERPRETED_RATIO);
  const { FBXFileLoader } = await import('@babylonjs/loaders/FBX/fbxFileLoader');
  await new Promise((resolve) => setTimeout(resolve, PAINT_WAIT_MS));
  const loader = new FBXFileLoader();
  Object.assign(loader, { _parseAndInterpret: () => parsed });
  const container = await loader.loadAssetContainerAsync(scene, '', url.slice(0, url.lastIndexOf('/') + 1));
  container.populateRootNodes();
  return container;
}

export function keepDeformedVisible(meshes: AbstractMesh[]) {
  for (const mesh of meshes) {
    if (mesh.skeleton || mesh.morphTargetManager) mesh.alwaysSelectAsActiveMesh = true;
  }
}

export async function loadModelFile(scene: Scene, path: string, textures: Record<string, string>, onProgress: (ratio: number) => void): Promise<LoadedModelFile> {
  register();
  linkedTextures = textures;
  const ext = modelFileExtension(path);
  let backFacing = BACK_FACING.has(ext);
  let gltf: GltfJson | null = null;
  if (ext === 'ini') return loadModFile(scene, path, onProgress);
  const parsed = ext === 'fbx' ? await loadFbx(scene, path, onProgress) : null;
  const container = parsed ?? await LoadAssetContainerAsync(sourceUrl(path), scene, {
    pluginExtension: PLUGIN_EXTENSIONS[ext] ?? `.${ext}`,
    onProgress: (e) => {
      if (e.lengthComputable && e.total > 0) onProgress((e.loaded / e.total) * FETCH_SHARE);
    },
    pluginOptions: {
      gltf: {
        animationStartMode: 0,
        onParsed: (data: { json: GltfJson }) => {
          gltf = data.json;
          const extensions = data.json.extensions ?? {};
          if (extensions.VRM && !extensions.VRMC_vrm) backFacing = true;
        },
      },
      mmdmodel: { boundingBoxMargin: 0 },
    },
  });
  container.addAllToScene();
  const root = new TransformNode('fileRoot', scene);
  for (const node of container.rootNodes) {
    if (!node.parent) node.parent = root;
  }
  if (backFacing) root.rotation.y = Math.PI;
  for (const group of container.animationGroups) group.stop();
  keepDeformedVisible(container.meshes);
  const meshes = container.meshes.filter((m): m is Mesh => m instanceof Mesh && m.getTotalVertices() > 0);
  return { container, root, meshes, groups: container.animationGroups, gltf, disposers: [] };
}
