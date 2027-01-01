import { SpineVersionManager } from './SpineVersionManager.js';
import { extraModelName } from './SpineRendererBase.js';
import { normalizeAtlasText, toSpineAssetUrl } from './SpineCommon.js';
import { prefetchTextures, clearTexturePrefetch } from './workerTextureLoader.js';
import { withTrailingSlash } from '../../base/url.js';

function getAtlasPaths(dirName, scene) {
  const dir = withTrailingSlash(dirName);
  const names = scene.isMerged
    ? scene.files
    : [scene.name, ...scene.files.map((file) => extraModelName(scene, file)).filter(Boolean)];
  return names.map((name) => `${dir}${name}${scene.atlasExt}`);
}

async function getTextureUrls(atlasPath) {
  const res = await fetch(toSpineAssetUrl(atlasPath));
  if (!res.ok) return [];
  const text = normalizeAtlasText(await res.text());
  const parent = atlasPath.substring(0, atlasPath.lastIndexOf('/') + 1);
  return text.split('\n')
    .filter((line) => !line.includes(':') && /\.(png|jpg|jpeg|webp)$/i.test(line))
    .map((page) => toSpineAssetUrl(`${parent}${page}`));
}

export const spineThumbnailHooks = {
  shared: true,
  loadOptions: { reuseContext: true },

  afterCapture(renderer) {
    renderer._releaseScene();
  },

  prefetchNext(next, renderer, isStale) {
    const found = (async () => {
      try {
        if (await isStale()) return null;
        const urls = (await Promise.all(getAtlasPaths(next.dirName, next.scene).map(getTextureUrls))).flat();
        return { urls };
      } catch {
        return null;
      }
    })();
    return () => {
      const premultiply = renderer.getEffectiveAlphaMode() === 'unpack';
      found.then(async (f) => {
        if (!f || (await isStale())) return;
        SpineVersionManager.prefetchMainFile(next.dirName, next.scene);
        if (f.urls.length > 0) prefetchTextures(f.urls, premultiply);
      });
    };
  },

  cancelPrefetch() {
    SpineVersionManager.clearPrefetchedMainFile();
    clearTexturePrefetch();
  },
};
