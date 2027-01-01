import { showNotification } from '../../workbench/services/notifications.svelte.js';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { hasTauriInvoke, isLocalAssetUrl, isRemoteUrl, withTrailingSlash } from '../../base/url.js';

const SPINE_VERSIONS = ['3.6', '3.7', '3.8', '4.0', '4.1', '4.2', '4.3'];
const spineLibs = {};
let initPromise = null;
const prefetchedMain = new Map();

function getMainFileUrl(dirName, scene) {
  const baseName = scene.isMerged && scene.files.length > 0 ? scene.files[0] : scene.name;
  return `${withTrailingSlash(dirName)}${baseName}${scene.mainExt}`;
}

function takePrefetchedMain(rawUrl) {
  const entry = prefetchedMain.get(rawUrl);
  if (!entry) return null;
  prefetchedMain.delete(rawUrl);
  return entry;
}

export function isJsonSpineData(head) {
  const firstIdx = head.findIndex(c => ![32, 9, 10, 13].includes(c));
  if (firstIdx === -1) return false;
  return head[firstIdx] === 123 &&
    !head.subarray(firstIdx + 1).some(c => c === 0 || (c < 9) || (c > 13 && c < 32));
}

export class SpineVersionManager {
  static async init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (Object.keys(spineLibs).length === SPINE_VERSIONS.length) return;
      for (const version of SPINE_VERSIONS) {
        if (spineLibs[version]) continue;
        await new Promise((resolve) => {
          const script = document.createElement('script');
          script.src = `lib/spine-webgl-${version}.js`;
          script.onload = () => {
            if (version[0] === '3' && window.spine.webgl) {
              Object.assign(window.spine, window.spine.webgl);
            }
            spineLibs[version] = window.spine;
            window.spine = undefined;
            script.remove();
            resolve(undefined);
          };
          script.onerror = () => {
            script.remove();
            resolve(undefined);
          };
          document.head.appendChild(script);
        });
      }
    })();
    return initPromise;
  }

  static getLib(version) {
    return spineLibs[version];
  }

  static prefetchMainFile(dirName, scene) {
    const rawUrl = getMainFileUrl(dirName, scene);
    if (prefetchedMain.has(rawUrl)) return;
    prefetchedMain.clear();
    prefetchedMain.set(rawUrl, fetch(convertFileSrc(rawUrl))
      .then(res => (res.ok ? res.arrayBuffer() : null))
      .then(buffer => (buffer ? new Uint8Array(buffer) : null))
      .catch(() => null));
  }

  static clearPrefetchedMainFile() {
    prefetchedMain.clear();
  }

  static async detectVersion(dirName, scene) {
    const rawUrl = getMainFileUrl(dirName, scene);
    const isRemote = isRemoteUrl(rawUrl);
    const canInvoke = hasTauriInvoke();
    try {
      let data = await takePrefetchedMain(rawUrl);
      if (!data && isRemote && canInvoke) {
        const fetched = await invoke('fetch_url_bytes', { url: rawUrl });
        data = new Uint8Array(fetched);
      } else if (!data) {
        const url = isLocalAssetUrl(rawUrl) ? rawUrl : convertFileSrc(rawUrl);
        const response = await fetch(url);
        if (!response.ok) {
          showNotification(`HTTP ${response.status}`, 'error');
          throw new Error(`HTTP ${response.status}`);
        }
        const buffer = await response.arrayBuffer();
        data = new Uint8Array(buffer);
      }
      const head = data.subarray(0, 100);
      const isJson = isJsonSpineData(head);
      if (isJson) {
        const content = new TextDecoder().decode(data).replace(/,(\s*[}\]])/g, '$1');
        const jsonData = JSON.parse(content);
        if (!jsonData.skeleton?.spine) {
          showNotification('Invalid JSON structure', 'error');
          throw new Error('Invalid JSON structure');
        }
        return { version: jsonData.skeleton.spine.substring(0, 3), isJson: true, path: rawUrl, data };
      } else {
        const versionMatch = new TextDecoder().decode(data.subarray(0, 256)).match(/\d\.\d/);
        if (!versionMatch) {
          showNotification('Valid version pattern not found in binary file', 'error');
          throw new Error('Valid version pattern not found in binary file');
        }
        return { version: versionMatch[0], isJson: false, path: rawUrl, data };
      }
    } catch (err) {
      console.error('Spine version detection failed:', err);
      throw err;
    }
  }
}

if (typeof document !== 'undefined') {
  SpineVersionManager.init();
}
