const WEB_URL_RE = /^https?:\/\//i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const LOCAL_HOSTS = new Set(['tauri.localhost', 'asset.localhost', 'ipc.localhost']);

export function isWebUrl(value) {
  return typeof value === 'string' && WEB_URL_RE.test(value);
}

export function hasUrlScheme(value) {
  return typeof value === 'string' && SCHEME_RE.test(value);
}

export function hasUrlAuthority(value) {
  return typeof value === 'string' && AUTHORITY_RE.test(value);
}

export function isLocalAssetUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'tauri:' || url.protocol === 'asset:' || LOCAL_HOSTS.has(url.hostname);
  } catch {
    return value.startsWith('tauri://');
  }
}

export function isRemoteUrl(value) {
  return isWebUrl(value) && !isLocalAssetUrl(value);
}

export function withTrailingSlash(dir) {
  return dir.endsWith('/') ? dir : `${dir}/`;
}

export function hasTauriInvoke() {
  const g = globalThis;
  return typeof g.window !== 'undefined' &&
    (typeof g.__TAURI_INTERNALS__?.invoke === 'function' || g.__TAURI__?.core?.invoke !== undefined);
}
