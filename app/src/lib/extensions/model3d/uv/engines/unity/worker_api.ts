import { Channel, invoke } from '@tauri-apps/api/core';
import { invokePacket, invokeShared, toBuffer } from '../../../../../platform/sharedBuffer';
import type { MachineInfo } from '../../state_machine';
import type { TimelineInfo } from '../../timeline';
import type { AssetInfo, MeshResponse, PathId, UnityObject } from '../../types';

export interface UnityLoadResult {
  fileIndex: number;
  name: string;
  path?: string;
  objects: UnityObject[];
  hash: Record<string, string>;
  assetInfo: AssetInfo | null;
  lazyClips?: Array<{ pathId: string; name: string; stored?: string }>;
  part?: boolean;
  referenced?: string[];
  modelFileObjects?: string[];
  bundleObjects?: string[];
}

type PacketFile = UnityLoadResult & { blobs?: Array<[number, number]> };

export type FolderClip = { path: string; name: string; fits?: boolean; shared?: boolean; clip?: string };

export type ClipSearch = { shared: boolean; ratio: number | null };

export class LateClips {
  private search: ClipSearch | null = null;
  private watcher: ((search: ClipSearch) => void) | null = null;
  private early: FolderClip[] = [];
  private listener: ((clips: FolderClip[]) => void) | null = null;
  private finish: () => void = () => {};
  readonly done = new Promise<void>((resolve) => (this.finish = resolve));

  listen(listener: (clips: FolderClip[]) => void) {
    this.listener = listener;
    if (this.early.length > 0) listener(this.early.splice(0));
  }

  watch(watcher: (search: ClipSearch) => void) {
    this.watcher = watcher;
    if (this.search) watcher(this.search);
  }

  report(search: ClipSearch) {
    this.search = search;
    this.watcher?.(search);
  }

  receive(clips: FolderClip[], done: boolean) {
    if (clips.length > 0) {
      if (this.listener) this.listener(clips);
      else this.early.push(...clips);
    }
    if (done) this.finish();
  }
}

export const unopenedClips = (clips: FolderClip[], files: Array<Pick<UnityLoadResult, 'path'>>, deferred: Array<{ path: string }>): FolderClip[] => {
  const opened = new Set([...files, ...deferred].map((f) => f.path));
  return clips.filter((c) => !opened.has(c.path));
};

type SourceClip = { path: string; pathId?: string; shared?: boolean; companions?: string[] };

export const sourceClipPaths = (clips: SourceClip[], withShared: boolean): string[] =>
  clips
    .filter((c) => c.pathId === undefined && c.path && (withShared || !c.shared))
    .flatMap((c) => [c.path, ...(c.companions ?? [])]);

export interface UnityOpenResult {
  files: UnityLoadResult[];
  missing: string[];
  errors: string[];
  clips: FolderClip[];
  lateClips: LateClips;
  deferredClips: Array<{ path: string; name: string }>;
  foreignClips: Record<string, string[]>;
  textures: Array<[number, string]>;
  timelines: TimelineInfo[];
  machines: MachineInfo[];
}

const TEXTURE_PREFETCH_CONCURRENCY = 4;

const texturePrefetch = new Map<string, PrefetchEntry>();
type PrefetchEntry = { start: () => Promise<ArrayBuffer>; promise?: Promise<ArrayBuffer>; used: () => void };
export type TextureProgress = (arrived: number, used: number, total: number) => void;

const forgetPrefetch = (fileIndices: number[]) => {
  for (const key of [...texturePrefetch.keys()]) {
    if (fileIndices.includes(Number(key.split('|')[0]))) texturePrefetch.delete(key);
  }
};

const fetchTextureIpc = async (fileIndex: number, pathId: string, sourceFileName: string | null): Promise<ArrayBuffer> => {
  const packed = toBuffer(await invoke('model3d_texture', { fileIndex, pathId, sourceFileName }));
  if (packed.byteLength === 0) return packed;
  return new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
};

const fetchTexture = (fileIndex: number, pathId: string, sourceFileName: string | null): Promise<ArrayBuffer> =>
  invokeShared('model3d_texture_shared', { fileIndex, pathId, sourceFileName }, () =>
    fetchTextureIpc(fileIndex, pathId, sourceFileName),
  );

const MESH_FIELDS = [
  'vertices', 'normals', 'uv0', 'uv1', 'indices', 'skinIndices', 'skinWeights', 'shapeVertices', 'colors', 'tangents',
] as const;
const UINT_FIELDS = new Set(['indices', 'skinIndices']);

const BLOB_TYPES = { f32: Float32Array, u32: Uint32Array, i32: Int32Array } as const;

function decodePacket<T>(res: unknown, filesOf: (json: T) => PacketFile[]): T {
  const buf = toBuffer(res);
  const len = new DataView(buf).getUint32(0, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len))) as T;
  const base = 4 + len;
  for (const file of filesOf(json)) {
    const spans = file.blobs ?? [];
    delete file.blobs;
    if (spans.length === 0) continue;
    const blob = (o: Record<string, unknown>) => {
      const [offset, length] = spans[o.$blob as number];
      const Kind = o.t === 'b' ? Uint32Array : BLOB_TYPES[o.t as keyof typeof BLOB_TYPES];
      return new Kind(buf, base + offset, length / 4);
    };
    const column = (c: Record<string, unknown>): ((i: number) => unknown) => {
      if (c.t === 'p') {
        const files = blob(c.f as Record<string, unknown>);
        const paths = c.p as string[];
        return (i) => ({ file_id: files[i], m_FileID: files[i], m_PathID: paths[i], path_id: paths[i] });
      }
      if (c.t === 'j') {
        const rows = resolve(c.v) as unknown[];
        return (i) => rows[i];
      }
      const values = blob(c);
      return c.t === 'b' ? (i) => values[i] !== 0 : (i) => values[i];
    };
    const table = (n: number, cols: Record<string, Record<string, unknown>>) => {
      const getters = Object.entries(cols).map(([k, c]) => [k, column(c)] as const);
      const rows: Record<string, unknown>[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const row: Record<string, unknown> = {};
        for (const [k, get] of getters) row[k] = get(i);
        rows[i] = row;
      }
      return rows;
    };
    const resolve = (v: unknown): unknown => {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) v[i] = resolve(v[i]);
        return v;
      }
      if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.$blob === 'number' && typeof o.t === 'string') return blob(o);
        if (typeof o.$table === 'number') return table(o.$table, o.cols as Record<string, Record<string, unknown>>);
        for (const k in o) o[k] = resolve(o[k]);
      }
      return v;
    };
    for (const obj of file.objects) {
      const o = obj as Record<string, Record<string, unknown> | undefined>;
      if (o.AnimationClip || o.SkinnedMeshRenderer?.customSkin) resolve(obj);
    }
  }
  return json;
}

function decodeMesh(buf: ArrayBuffer): MeshResponse {
  const view = new DataView(buf);
  const out: Record<string, Float32Array | Uint32Array> = {};
  let offset = MESH_FIELDS.length * 4;
  MESH_FIELDS.forEach((field, i) => {
    const count = view.getInt32(i * 4, true);
    if (count < 0) return;
    out[field] = UINT_FIELDS.has(field) ? new Uint32Array(buf, offset, count) : new Float32Array(buf, offset, count);
    offset += count * 4;
  });
  return out as MeshResponse;
}

export const unityWorker = {
  openEntry: async (
    id: string,
    onProgress?: (done: number, total: number) => void,
    onTexture?: TextureProgress,
  ): Promise<UnityOpenResult> => {
    let prefetching = false;
    const lateClips = new LateClips();
    const channel = new Channel<{ done: number; total: number; textures?: Array<[number, string]>; clips?: FolderClip[]; clipsDone?: boolean; clipSearch?: ClipSearch }>();
    channel.onmessage = ({ done, total, textures, clips, clipsDone, clipSearch }) => {
      if (clipSearch) {
        lateClips.report(clipSearch);
        return;
      }
      if (clips) {
        lateClips.receive(clips, clipsDone === true);
        return;
      }
      onProgress?.(done, total);
      if (textures && !prefetching) {
        prefetching = true;
        unityWorker.prefetchTextures(textures, onTexture);
      }
    };
    const res = decodePacket<UnityOpenResult>(await invokePacket('model3d_open', { id, onProgress: channel }), (r) => r.files);
    res.lateClips = lateClips;
    if (!prefetching) {
      prefetching = true;
      unityWorker.prefetchTextures(res.textures, onTexture);
    }
    return res;
  },

  openFile: async (entryId: string, path: string): Promise<UnityLoadResult> =>
    decodePacket<UnityLoadResult>(await invokePacket('model3d_open_file', { entryId, path }), (f) => [f]),

  openClipFile: async (entryId: string, path: string): Promise<UnityLoadResult> =>
    decodePacket<UnityLoadResult>(await invokePacket('model3d_open_file', { entryId, path, lazy: true }), (f) => [f]),

  openClip: async (fileIndex: number, pathId: string): Promise<UnityLoadResult> =>
    decodePacket<UnityLoadResult>(await invokePacket('model3d_clip', { fileIndex, pathId }), (f) => [f]),

  getMeshData: async (
    fileIndex: number,
    pathId: PathId,
    sourceFileName: string,
    matrix: Float32Array | number[] | null = null,
    normalMatrix: Float32Array | number[] | null = null,
  ): Promise<MeshResponse> => {
    const args = {
      fileIndex,
      pathId: String(pathId),
      sourceFileName,
      matrix: matrix ? Array.from(matrix) : null,
      normalMatrix: normalMatrix ? Array.from(normalMatrix) : null,
    };
    return decodeMesh(
      await invokeShared('model3d_mesh_shared', args, async () => toBuffer(await invoke('model3d_mesh', args))),
    );
  },

  freeFile: (fileIndex: number): Promise<void> => unityWorker.freeFiles([fileIndex]),

  freeFiles: (fileIndices: number[]): Promise<void> => {
    forgetPrefetch(fileIndices);
    return invoke('model3d_free', { fileIndices });
  },

  dropPrefetch: (fileIndices: number[]): Promise<void> => {
    forgetPrefetch(fileIndices);
    return invoke('model3d_drop_prefetch', { fileIndices });
  },

  prefetchTextures: (textures: Array<[number, string]>, onProgress?: TextureProgress) => {
    let arrived = 0;
    let used = 0;
    const settled = () => onProgress?.(++arrived, used, textures.length);
    const queue = textures.map(([fileIndex, pathId]) => {
      const key = `${fileIndex}|${pathId}`;
      const entry: PrefetchEntry = {
        used: () => onProgress?.(arrived, ++used, textures.length),
        start: () => {
          if (!entry.promise) {
            entry.promise = fetchTexture(fileIndex, pathId, null);
            entry.promise.then(settled, settled);
          }
          return entry.promise;
        },
      };
      texturePrefetch.set(key, entry);
      return { key, entry };
    });
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        if (item.entry.promise || texturePrefetch.get(item.key) !== item.entry) continue;
        await item.entry.start().catch(() => {});
      }
    };
    for (let i = 0; i < TEXTURE_PREFETCH_CONCURRENCY; i++) void worker();
  },

  getLightmap: async (fileIndex: number, pathId: PathId, sourceFileName: string): Promise<Uint16Array | null> => {
    const packed = toBuffer(await invoke('model3d_lightmap', { fileIndex, pathId: String(pathId), sourceFileName }));
    return packed.byteLength > 0 ? new Uint16Array(packed) : null;
  },

  getTextureData: async (
    fileIndex: number,
    pathId: PathId,
    sourceFileName: string,
  ): Promise<{ raw: Uint8Array | null }> => {
    const key = `${fileIndex}|${pathId}`;
    const prefetched = texturePrefetch.get(key);
    texturePrefetch.delete(key);
    const raw = new Uint8Array(await (prefetched ? prefetched.start() : fetchTexture(fileIndex, String(pathId), sourceFileName)));
    prefetched?.used();
    return { raw: raw.length > 0 ? raw : null };
  },
};
