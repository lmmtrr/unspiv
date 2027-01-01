import { Channel, invoke } from '@tauri-apps/api/core';
import { sanitizeInputUrl } from '../../base/utils.js';
import { isWebUrl } from '../../base/url.js';
import { modelService } from '../../workbench/services/model.svelte.js';
import { configService } from '../../workbench/services/config.svelte.js';
import { showNotification } from '../../workbench/services/notifications.svelte.js';
import { t, describeError } from '../../workbench/services/i18n.svelte.js';
import { executeCommand } from '../../platform/commands/commandRegistry.js';
import { beginFolderLoad, cancelFolderLoad, setFolderLoadCanceller } from '../../workbench/services/folderLoad.svelte.js';
import { trackBackgroundLoad } from '../../workbench/services/backgroundLoad.svelte.js';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
setFolderLoadCanceller(() => invoke('drop_cancel').catch(() => {}));

const byPath = (a, b) => collator.compare(a.path, b.path);

const VERIFY_WAIT_MS = 500;
let openedCount = 0;

async function refreshIfChanged(paths, mergeSequential, opened) {
  const isStale = () => opened !== openedCount;
  if (isStale()) return;
  let load = null;
  try {
    if (!(await invoke('drop_verify', { path: paths[0] }))) return;
    while (!isStale() && modelService.processing) await new Promise((resolve) => setTimeout(resolve, VERIFY_WAIT_MS));
    if (isStale()) return;
    load = trackBackgroundLoad('loadProgressRefresh');
    const { dirFiles } = await openDropped(paths, mergeSequential, { refresh: true, onRatio: load.update });
    if (!isStale() && await modelService.refreshScenes(dirFiles)) showNotification(t('folderRefreshed'), 'info');
  } catch (error) {
    if (!isStale() && error?.code !== 'cancelled') console.error('[loader] フォルダーの変更を確認できませんでした', error);
  } finally {
    load?.end();
  }
}

async function openDropped(paths, mergeSequential, { onRatio = (_ratio) => {}, refresh = false } = {}) {
  const onProgress = new Channel();
  onProgress.onmessage = onRatio;
  const res = await invoke('drop_open', { paths, mergeSequential, preferArchives: configService.get('loader.preferArchives'), refresh, onProgress });
  const catalog = await executeCommand('catalog.scenes', res.catalog);
  const models = [...(catalog?.scenes ?? []), ...res.scenes].sort((a, b) => collator.compare(a.name, b.name));
  let rootDir = catalog?.rootDir ?? res.scenes[0]?.root ?? '';
  if (res.files.length > 0) {
    const files = fileScenes(res.files.sort(byPath), rootDir);
    rootDir ||= files.rootDir;
    models.push(...files.scenes);
  }
  if (models.length === 0 && res.remembered) return openDropped(paths, mergeSequential, { onRatio, refresh: true });
  return { dirFiles: models.length > 0 ? { [rootDir]: models } : {}, remembered: res.remembered };
}

function fileScenes(files, preferredRoot = '') {
  const normalized = files.map((f) => ({ ...f, slashed: f.path.replace(/\\/g, '/') }));
  let rootDir = preferredRoot;
  if (!rootDir || !normalized.every(({ slashed }) => slashed.startsWith(rootDir))) {
    rootDir = normalized[0].slashed.slice(0, normalized[0].slashed.lastIndexOf('/') + 1);
    for (const { slashed } of normalized) {
      while (rootDir && !slashed.startsWith(rootDir)) rootDir = rootDir.slice(0, rootDir.lastIndexOf('/', rootDir.length - 2) + 1);
    }
  }
  const scenes = normalized.map(({ path, size, media, container, textures, skinned, package: archive, packed, slashed }) => ({
    name: slashed.slice(rootDir.length),
    mainExt: '',
    atlasExt: '',
    files: [],
    isMerged: false,
    kind: media === 'model' ? 'model3d' : 'assets',
    category: media !== 'model' ? 'asset' : skinned ? 'character' : 'other',
    icon: media !== 'model' ? (media ?? 'data') : skinned ? 'character' : 'model3d',
    binaryFile: { path, size, media, container, textures, package: archive, packed },
  }));
  return { rootDir, scenes };
}

export async function processPath(paths) {
  if (modelService.processing || paths.length === 0) return;
  paths = paths.map(sanitizeInputUrl);
  const opened = ++openedCount;
  const wasInitialized = modelService.initialized;
  const isUrl = isWebUrl(paths[0]);
  const job = isUrl ? null : beginFolderLoad();
  if (isUrl) {
    cancelFolderLoad();
    modelService.initialized = false;
  }
  const mergeSequential = configService.get('loader.mergeSequential');
  try {
    const inputPath = paths[0];
    let dirFiles = {};
    let remembered = false;
    if (isUrl) {
      let unityRes = null;
      let shouldInvokeBackend = false;
      try {
        modelService.processing = true;
        executeCommand('settings.close');
        let hasArchive = false;
        for (const p of paths) {
          try {
            const url = new URL(p, window.location.origin);
            const pathname = url.pathname.toLowerCase();
            if (/\.(zip|7z|unitypackage)$/.test(pathname)) {
              hasArchive = true;
              break;
            }
          } catch {}
        }
        const isUnity = !hasArchive && await invoke('probe_unity_url', { url: inputPath });
        shouldInvokeBackend = isUnity || hasArchive;
        if (shouldInvokeBackend) {
          unityRes = await invoke('handle_urls', { urls: paths, mergeSequential });
        }
      } catch (e) {
        console.error(e);
        showNotification(describeError(e), 'error');
        modelService.initialized = wasInitialized;
        return;
      } finally {
        modelService.processing = false;
      }
      if (shouldInvokeBackend) {
        if (unityRes && Object.keys(unityRes).length > 0) {
          dirFiles = unityRes;
        } else {
          showNotification(t('noFilesFound'));
          modelService.initialized = wasInitialized;
          return;
        }
      } else {
        const urlScenes = [];
        for (const path of paths) {
          let url;
          try {
            url = new URL(path, window.location.origin);
          } catch {
            continue;
          }
          const urlString = `${url.protocol}//${url.host}${url.pathname}`;
          const lastSlashIndex = urlString.lastIndexOf('/');
          const dirName = urlString.substring(0, lastSlashIndex + 1);
          const fileNameWithExt = urlString.substring(lastSlashIndex + 1);
          let baseName = fileNameWithExt;
          let ext1 = '';
          let ext2 = '';
          if (fileNameWithExt.endsWith('.model3.json')) {
            baseName = fileNameWithExt.substring(0, fileNameWithExt.length - '.model3.json'.length);
            ext1 = '.model3.json';
            ext2 = '.moc3';
          } else if (fileNameWithExt === 'model3.json') {
            baseName = 'model3';
            ext1 = '.model3.json';
            ext2 = '';
          } else if (fileNameWithExt.endsWith('.model.json') || fileNameWithExt === 'model.json') {
            baseName = fileNameWithExt === 'model.json' ? 'model' : fileNameWithExt.substring(0, fileNameWithExt.length - '.model.json'.length);
            ext1 = '.model.json';
            ext2 = '';
          } else if (fileNameWithExt.endsWith('.meta.json')) {
            baseName = fileNameWithExt.substring(0, fileNameWithExt.length - '.meta.json'.length);
            ext1 = '.meta.json';
            ext2 = '';
          } else if (fileNameWithExt.endsWith('.skel')) {
            baseName = fileNameWithExt.substring(0, fileNameWithExt.length - '.skel'.length);
            ext1 = '.skel';
            ext2 = '.atlas';
          } else if (fileNameWithExt.endsWith('.json')) {
            baseName = fileNameWithExt.substring(0, fileNameWithExt.length - '.json'.length);
            ext1 = '.json';
            ext2 = '.atlas';
          } else if (fileNameWithExt.endsWith('.asset')) {
            baseName = fileNameWithExt.substring(0, fileNameWithExt.length - '.asset'.length);
            ext1 = '.asset';
            ext2 = '.atlas';
          } else {
            continue;
          }
          urlScenes.push({ dirName, scene: { name: baseName, mainExt: ext1, atlasExt: ext2, files: [], isMerged: false } });
        }
        if (urlScenes.length === 0) {
          modelService.initialized = wasInitialized;
          showNotification(t('invalidUrl'));
          return;
        }
        let rootDir = urlScenes[0].dirName;
        for (const { dirName } of urlScenes) {
          while (!dirName.startsWith(rootDir)) {
            rootDir = rootDir.substring(0, rootDir.lastIndexOf('/', rootDir.length - 2) + 1);
          }
        }
        const scenes = [];
        for (const { dirName, scene } of urlScenes) {
          scene.name = dirName.substring(rootDir.length) + scene.name;
          if (!scenes.some(item => item.name === scene.name)) scenes.push(scene);
        }
        dirFiles = { [rootDir]: scenes };
      }
    } else {
      executeCommand('settings.close');
      ({ dirFiles, remembered } = await openDropped(paths, mergeSequential, { onRatio: job.update }));
      job.end();
    }
    if (!(await modelService.openScenes(dirFiles))) {
      modelService.initialized = wasInitialized;
      showNotification(t('noFilesFound'));
      return;
    }
    if (isUrl) executeCommand('settings.close');
    if (remembered) refreshIfChanged(paths, mergeSequential, opened);
  } catch (error) {
    if (job && !job.current) return;
    console.error('Error handling dropped path:', error);
    modelService.initialized = wasInitialized;
    const errMsg = typeof error === 'string' ? error : (error?.message || String(error));
    const code = typeof error === 'object' ? error?.code : undefined;
    if (code && code !== 'internal') {
      showNotification(describeError(error));
    } else if (errMsg.startsWith('HTTP ')) {
      showNotification(t('resourceNotFound'));
    } else {
      if (isUrl) {
        showNotification(t('invalidUrl'));
      } else {
        showNotification(errMsg);
      }
    }
    if (isUrl) modelService.processing = false;
  } finally {
    job?.end();
  }
}
