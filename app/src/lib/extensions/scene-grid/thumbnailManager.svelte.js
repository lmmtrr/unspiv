import { sceneKey } from '../../workbench/services/sceneKey.js';
import { invoke } from '@tauri-apps/api/core';
import { spive } from '../../workbench/api.js';
import { findIdleAnimation } from '../../base/utils.js';
import { thumbnailCache } from './thumbnailCache.js';
import { hasUrlAuthority, withTrailingSlash } from '../../base/url.js';

const THUMBNAIL_SIZE = 256;
const SCORE_SIZE = 48;
const SAMPLE_PROGRESS = [0.33, 0.66];
const CACHE_VERSION = 2;

let scoreCtx = null;
let sharedRenderers = {};
let thumbnails = $state({});
let queue = [];
let queued = new Set();
let encoding = new Set();
let prefetchDir = null;
let prefetchList = [];
let lastBundle = null;
let processing = false;
let generation = 0;
let prefetchToken = 0;

function getKey(dirName, scene) {
  return `${dirName}::${sceneKey(scene)}`;
}

function isRemoteDir(dirName) {
  return hasUrlAuthority(dirName);
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => {
    canvas.toBlob(resolve, 'image/webp', 0.9);
  });
}

async function getCacheKey(dirName, scene) {
  if (isRemoteDir(dirName)) return null;
  if (scene.catalogEntry) return catalogCacheKey(dirName, scene);
  const baseName = scene.isMerged ? scene.files[0] : scene.name;
  if (!baseName) return null;
  const dir = withTrailingSlash(dirName);
  const path = `${dir}${baseName}${scene.mainExt}`;
  try {
    const stamp = await invoke('get_file_stamp', { path });
    if (!stamp) return null;
    const files = scene.isMerged ? scene.files.join(',') : '';
    const { config } = spive;
    return [CACHE_VERSION, config.get('model.alphaMode'), config.get('viewer.textureFilter'), path, stamp, files].join('|');
  } catch {
    return null;
  }
}

async function catalogCacheKey(dirName, scene) {
  const dir = withTrailingSlash(dirName);
  const { id, kind } = scene.catalogEntry;
  const path = `${dir}${id.split('#')[0]}`;
  try {
    const stamp = await invoke('get_file_stamp', { path });
    if (!stamp) return null;
    const { config } = spive;
    return [CACHE_VERSION, config.get('model.alphaMode'), config.get('viewer.textureFilter'), `${dir}${id}`, stamp, kind].join('|');
  } catch {
    return null;
  }
}

function hooksOf(provider) {
  return provider?.thumbnail ?? null;
}

function releaseSharedRenderer(id) {
  sharedRenderers[id]?.dispose();
  delete sharedRenderers[id];
}

function releaseSharedRenderers() {
  for (const id of Object.keys(sharedRenderers)) releaseSharedRenderer(id);
}

async function captureThumbnail(dirName, scene, provider) {
  const hooks = hooksOf(provider);
  let renderer = hooks.shared ? sharedRenderers[provider.id] : null;
  const shared = !!hooks.shared;
  if (!renderer) {
    renderer = spive.model.createRenderer(scene, 'thumbnail');
    if (shared) sharedRenderers[provider.id] = renderer;
  } else {
    renderer.setAlphaMode?.(spive.config.get('model.alphaMode'));
    renderer.setTextureFilter?.(spive.config.get('viewer.textureFilter'));
  }
  try {
    const token = ++prefetchToken;
    const next = peekItem();
    const nextProvider = next && !next.scene.catalogEntry ? spive.model.resolveProvider(next.scene) : null;
    let onAssetsReady;
    if (next && nextProvider === provider && !isRemoteDir(next.dirName) && hooks.prefetchNext) {
      onAssetsReady = hooks.prefetchNext(next, renderer, async () => {
        if (token !== prefetchToken) return true;
        const cacheKey = await getCacheKey(next.dirName, next.scene);
        return !!(cacheKey && (await thumbnailCache.get(cacheKey)));
      });
    }
    await renderer.load(dirName, scene, {
      isPreload: true,
      thumbnail: true,
      canvasSize: THUMBNAIL_SIZE,
      ...hooks.loadOptions,
      onAssetsReady: typeof onAssetsReady === 'function' ? onAssetsReady : undefined,
    });
    return await captureFrame(renderer);
  } catch (err) {
    if (shared) releaseSharedRenderer(provider.id);
    throw err;
  } finally {
    if (!shared) renderer.dispose();
    else if (sharedRenderers[provider.id]) hooks.afterCapture?.(renderer);
  }
}

async function captureFrame(renderer) {
  const animations = renderer.getAnimations() ?? [];
  const animation = findIdleAnimation(animations) || animations[0];
  if (!animation) return renderer.captureFrame(THUMBNAIL_SIZE, THUMBNAIL_SIZE);
  await renderer.setAnimation(animation.value);
  let best = null;
  let bestScore = -1;
  for (const progress of SAMPLE_PROGRESS) {
    renderer.seekAnimation(progress);
    const canvas = renderer.captureFrame(THUMBNAIL_SIZE, THUMBNAIL_SIZE);
    if (!canvas) continue;
    const score = scoreFrame(canvas);
    if (score > bestScore) {
      best = canvas;
      bestScore = score;
    }
  }
  return best;
}

function scoreFrame(canvas) {
  if (!scoreCtx) {
    const scoreCanvas = document.createElement('canvas');
    scoreCanvas.width = SCORE_SIZE;
    scoreCanvas.height = SCORE_SIZE;
    scoreCtx = scoreCanvas.getContext('2d', { willReadFrequently: true });
  }
  scoreCtx.clearRect(0, 0, SCORE_SIZE, SCORE_SIZE);
  scoreCtx.drawImage(canvas, 0, 0, SCORE_SIZE, SCORE_SIZE);
  const { data } = scoreCtx.getImageData(0, 0, SCORE_SIZE, SCORE_SIZE);
  const gray = 127.5 * 255;
  let sum = 0;
  let sumSq = 0;
  let transparent = 0;
  const count = data.length >> 2;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 0) {
      transparent++;
      continue;
    }
    const v = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) * a + 127.5 * (255 - a);
    sum += v;
    sumSq += v * v;
  }
  sum += transparent * gray;
  sumSq += transparent * gray * gray;
  const mean = sum / count;
  return Math.sqrt(Math.max(0, sumSq / count - mean * mean)) / (255 * 255);
}

function cancelPrefetch() {
  prefetchToken++;
  for (const provider of spive.renderers.getProviders()) {
    hooksOf(provider)?.cancelPrefetch?.();
  }
}

function storeThumbnail(key, canvas, cacheKey, currentGeneration) {
  if (!canvas) {
    thumbnails[key] = null;
    return;
  }
  encoding.add(key);
  canvasToBlob(canvas).then((blob) => {
    if (blob && cacheKey) thumbnailCache.put(cacheKey, blob);
    if (currentGeneration !== generation) return;
    encoding.delete(key);
    thumbnails[key] = blob ? URL.createObjectURL(blob) : null;
  });
}

function isPending(key) {
  return key in thumbnails || queued.has(key) || encoding.has(key);
}

function bundleOf(scene) {
  const entry = scene?.catalogEntry;
  return entry?.subAsset ? entry.id.split('#')[0] : null;
}

function groupByBundle(scenes) {
  const groups = new Map();
  for (const scene of scenes) {
    const bundle = bundleOf(scene) ?? scene;
    const group = groups.get(bundle);
    if (group) group.push(scene);
    else groups.set(bundle, [scene]);
  }
  return [...groups.values()].flat();
}

function queueIndex() {
  if (lastBundle === null) return 0;
  const i = queue.findIndex((item) => bundleOf(item.scene) === lastBundle);
  return i < 0 ? 0 : i;
}

function nextItem() {
  if (queue.length > 0) {
    const [item] = queue.splice(queueIndex(), 1);
    queued.delete(item.key);
    lastBundle = bundleOf(item.scene);
    return item;
  }
  while (prefetchList.length > 0) {
    const scene = prefetchList.shift();
    const key = getKey(prefetchDir, scene);
    if (!isPending(key)) {
      lastBundle = bundleOf(scene);
      return { key, dirName: prefetchDir, scene };
    }
  }
  return null;
}

function peekItem() {
  if (queue.length > 0) return queue[queueIndex()];
  const scene = prefetchList.find((s) => !isPending(getKey(prefetchDir, s)));
  return scene ? { key: getKey(prefetchDir, scene), dirName: prefetchDir, scene } : null;
}

function hasWork() {
  return queue.length > 0 || prefetchList.length > 0;
}

async function processQueue() {
  if (processing) return;
  processing = true;
  const currentGeneration = generation;
  try {
    while (currentGeneration === generation) {
      const item = nextItem();
      if (!item) break;
      const { key, dirName, scene } = item;
      if (key in thumbnails || encoding.has(key)) continue;
      if (!scene.catalogEntry && !hooksOf(spive.model.resolveProvider(scene))) {
        thumbnails[key] = null;
        continue;
      }
      const cacheKey = await getCacheKey(dirName, scene);
      const cached = cacheKey ? await thumbnailCache.get(cacheKey) : null;
      if (currentGeneration !== generation) break;
      if (cached) {
        thumbnails[key] = URL.createObjectURL(cached);
        continue;
      }
      let source = null;
      try {
        source = await spive.model.resolveSource(dirName, scene);
      } catch (err) {
        console.warn('[thumbnails] 項目を用意できませんでした:', err);
      }
      if (currentGeneration !== generation) break;
      const provider = source ? spive.model.resolveProvider(source.scene) : null;
      const hooks = hooksOf(provider);
      if (!hooks || hooks.accepts?.(source.scene) === false) {
        thumbnails[key] = null;
        continue;
      }
      let canvas = null;
      try {
        canvas = await captureThumbnail(source.dir, source.scene, provider);
      } catch (err) {
        console.warn('[thumbnails] 生成失敗:', err);
      }
      if (currentGeneration !== generation) break;
      storeThumbnail(key, canvas, cacheKey, currentGeneration);
    }
  } finally {
    cancelPrefetch();
    releaseSharedRenderers();
    processing = false;
  }
  if (currentGeneration !== generation && hasWork()) processQueue();
}

export const thumbnailManager = {
  getThumbnail(dirName, scene) {
    return thumbnails[getKey(dirName, scene)];
  },

  hasThumbnail(dirName, scene) {
    return getKey(dirName, scene) in thumbnails;
  },

  request(dirName, scene) {
    const key = getKey(dirName, scene);
    if (isPending(key)) return;
    queued.add(key);
    queue.push({ key, dirName, scene });
    processQueue();
  },

  cancel(dirName, scene) {
    const key = getKey(dirName, scene);
    if (!queued.delete(key)) return;
    queue = queue.filter((item) => item.key !== key);
  },

  prefetch(dirName, scenes) {
    prefetchDir = dirName;
    prefetchList = groupByBundle(scenes);
    if (prefetchList.length > 0) processQueue();
  },

  cancelAll() {
    queue = [];
    queued.clear();
    prefetchList = [];
  },

  clear() {
    generation++;
    cancelPrefetch();
    this.cancelAll();
    encoding.clear();
    for (const url of Object.values(thumbnails)) {
      if (url) URL.revokeObjectURL(url);
    }
    thumbnails = {};
  },

  async clearCache() {
    this.clear();
    await thumbnailCache.clear();
  },
};
