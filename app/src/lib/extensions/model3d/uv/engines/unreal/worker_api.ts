import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  UnrealAnimationEntry,
  UnrealAnimationSamples,
  UnrealFog,
  UnrealLight,
  UnrealLoadResult,
  UnrealMaterialInfo,
  UnrealMesh,
  UnrealSocket,
  UnrealTexture,
} from './types';
import { pickBaseColorTexture, pickCutoutTexture, pickGlowLayers, pickLineColorTexture, pickSurfaceMap } from './materials';
import { errorMessage } from '../../utils';

interface OpenJson {
  envId: number;
  meshes: Array<Omit<UnrealMesh, 'id' | 'positions' | 'normals' | 'uvs' | 'uvs2' | 'indices' | 'skinIndices' | 'skinWeights' | 'morphNames' | 'morphCounts' | 'morphData'> & {
    morphs: Array<[string, number]>;
    source: string;
  }>;
  sockets: UnrealSocket[];
  lights: UnrealLight[];
  fog: UnrealFog | null;
  animations: UnrealAnimationEntry[];
  errors: string[];
  needsMappings: boolean;
  missing: string[];
  clips: UnrealClipCandidate[];
  sizes: Record<string, number>;
}

export interface UnrealOpenResult extends UnrealLoadResult {
  missing: string[];
  clips: UnrealClipCandidate[];
}

export interface UnrealClipCandidate {
  path: string;
  name: string;
  companions?: string[];
}

const FETCH_MESH_SHARE = 0.15;

const toBuffer = (res: unknown): ArrayBuffer =>
  res instanceof ArrayBuffer ? res : new Uint8Array(res as number[]).buffer;

const decodeJson = <T>(res: unknown): T => JSON.parse(new TextDecoder().decode(toBuffer(res)));

async function meshData(envId: number, path: string) {
  const buf = toBuffer(await invoke('unreal_mesh', { envId, path }));
  const view = new DataView(buf);
  let offset = 8 * 4;
  const take = <A extends Float32Array | Uint32Array>(i: number, Kind: new (b: ArrayBuffer) => A): A => {
    const count = view.getUint32(i * 4, true);
    const arr = new Kind(buf.slice(offset, offset + count * 4));
    offset += count * 4;
    return arr;
  };
  return {
    positions: take(0, Float32Array),
    normals: take(1, Float32Array),
    uvs: take(2, Float32Array),
    uvs2: take(3, Float32Array),
    indices: take(4, Uint32Array),
    skinIndices: take(5, Uint32Array),
    skinWeights: take(6, Float32Array),
    morphData: take(7, Float32Array),
  };
}

async function texture(envId: number, path: string): Promise<UnrealTexture> {
  const buf = toBuffer(await invoke('unreal_texture', { envId, path }));
  const view = new DataView(buf);
  return { path, width: view.getUint32(0, true), height: view.getUint32(4, true), format: 'RGBA8', pixels: new Uint8Array(buf, 8) };
}

export const unrealWorker = {
  openEntry: async (
    id: string,
    onProgress?: (done: number, total: number) => void,
    onFetch?: (done: number, total: number) => void,
  ): Promise<UnrealOpenResult> => {
    const channel = new Channel<{ done: number; total: number }>();
    channel.onmessage = ({ done, total }) => onProgress?.(done, total);
    const res = decodeJson<OpenJson>(await invoke('unreal_open', { id, onProgress: channel }));
    const { envId } = res;
    const errors = [...res.errors];
    const textures = new Map<string, Promise<UnrealTexture | null>>();
    const texturePaths = new Set<string>();
    for (const info of res.meshes) {
      for (const slot of info.materials) {
        const material = (slot.info ?? null) as UnrealMaterialInfo | null;
        if (!material) continue;
        for (const path of [pickBaseColorTexture(material), pickLineColorTexture(material), pickSurfaceMap(material)?.texture, pickCutoutTexture(material), ...pickGlowLayers(material).map((glow) => glow.texture)]) if (path) texturePaths.add(path);
      }
    }
    const textureBytes = [...texturePaths].reduce((sum, path) => sum + (res.sizes[path] ?? 0), 0);
    const meshWeight =
      textureBytes > 0 ? (textureBytes * FETCH_MESH_SHARE) / (1 - FETCH_MESH_SHARE) / Math.max(1, res.meshes.length) : 1;
    const weight = (path: string) => res.sizes[path] ?? meshWeight;
    let fetched = 0;
    let remaining = res.meshes.length + texturePaths.size;
    const total = textureBytes + meshWeight * res.meshes.length;
    const reportFetched = (path: string) => () => {
      fetched += weight(path);
      onFetch?.(--remaining <= 1 ? total : fetched, total);
    };
    const loadTexture = (path: string | null | undefined): Promise<string | null> => {
      if (!path) return Promise.resolve(null);
      if (!textures.has(path)) {
        textures.set(
          path,
          texture(envId, path)
            .catch((err) => {
              const message = errorMessage(err);
              if (!message.endsWith('is not loaded')) errors.push(message);
              return null;
            })
            .finally(reportFetched(path)),
        );
      }
      return textures.get(path)!.then((t) => (t ? path : null));
    };
    const meshes: UnrealMesh[] = [];
    const geometry = new Map<string, ReturnType<typeof meshData>>();
    const loadGeometry = (path: string) => {
      if (!geometry.has(path)) geometry.set(path, meshData(envId, path));
      return geometry.get(path)!;
    };
    for (const info of res.meshes) {
      try {
        const data = await loadGeometry(info.source).finally(reportFetched(info.path));
        const materials = await Promise.all(
          info.materials.map(async (slot) => {
            const material = (slot.info ?? null) as UnrealMaterialInfo | null;
            const glows = data.uvs2.length > 0 && material ? pickGlowLayers(material) : [];
            const lit = await Promise.all(glows.map((glow) => loadTexture(glow.texture)));
            return {
              ...slot,
              info: material,
              baseColor: material ? await loadTexture(pickBaseColorTexture(material)) : null,
              lineColor: material ? await loadTexture(pickLineColorTexture(material)) : null,
              surface: material ? await loadTexture(pickSurfaceMap(material)?.texture) : null,
              cutout: material ? await loadTexture(pickCutoutTexture(material)) : null,
              glows: glows.filter((_, i) => lit[i]),
            };
          }),
        );
        meshes.push({
          id: `ue:${info.path}`,
          isStatic: info.isStatic,
          name: info.name,
          path: info.path,
          placement: info.placement ?? null,
          copies: info.copies,
          channels: info.channels,
          version: info.version,
          skeleton: info.skeleton ?? null,
          sockets: info.sockets ?? [],
          physicsBones: info.physicsBones ?? [],
          bones: info.bones,
          materials,
          sections: info.sections,
          ...data,
          morphNames: info.morphs.map(([name]) => name),
          morphCounts: info.morphs.map(([, count]) => count),
        });
      } catch (err) {
        errors.push(`${info.path}: ${errorMessage(err)}`);
      }
    }
    const loaded = await Promise.all(textures.values());
    return {
      envId,
      meshes,
      sockets: res.sockets,
      lights: res.lights,
      fog: res.fog,
      textures: loaded.filter((t): t is UnrealTexture => !!t),
      animations: res.animations,
      errors,
      needsMappings: res.needsMappings,
      missing: res.missing,
      clips: res.clips,
    };
  },

  addClip: async (
    envId: number,
    entryId: string,
    path: string,
  ): Promise<{ main: UnrealAnimationEntry[]; companions: UnrealAnimationEntry[] }> =>
    decodeJson(await invoke('unreal_add_clip', { envId, entryId, path })),

  freeEnvironment: (envId: number): Promise<void> => invoke('unreal_free', { envId }),

  loadAnimation: async (envId: number, path: string, at: number[] = []): Promise<UnrealAnimationSamples> => {
    const buf = toBuffer(await invoke('unreal_animation', { envId, path, at }));
    const len = new DataView(buf).getUint32(0, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len)));
    return { ...meta, samples: new Float32Array(buf.slice(4 + len)) };
  },
};
