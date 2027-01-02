import { SCENE_KINDS, sceneKind } from './sceneIcons.js';
import { isWebUrl } from './url.js';

export function getSortableKey(str, padLength = 16) {
  const s = String(str || '');
  return s.replace(/\d+/g, (match) => match.padStart(padLength, '0'));
}

export function formatFrames(seconds, duration, fps) {
  const currentFrame = Math.floor(seconds * fps);
  const totalFrames = Math.floor(duration * fps);
  return `${currentFrame} / ${totalFrames}`;
}

export function createSorter(keyExtractor) {
  return (a, b) => {
    const keyA = getSortableKey(keyExtractor(a));
    const keyB = getSortableKey(keyExtractor(b));
    if (keyA < keyB) return -1;
    if (keyA > keyB) return 1;
    return 0;
  };
}

export function lastPathName(path) {
  return String(path ?? '').replace(/^.*\S\/(?=\S)/, '');
}

const lowerNames = new WeakMap();

function lowerNamesOf(scenes) {
  let names = lowerNames.get(scenes);
  if (!names || names.length !== scenes.length) {
    names = scenes.map((scene) => scene.name.toLowerCase());
    lowerNames.set(scenes, names);
  }
  return names;
}

export const UNCHANGED_CATEGORY = 'unchanged';

export function initialHiddenCategories(scenes) {
  const present = new Set(scenes.map(sceneKind));
  return SCENE_KINDS.filter((kind) => present.has(kind)).slice(1);
}

export function filterSceneIndices(scenes, filterText, hiddenCategories = []) {
  const query = String(filterText || '').trim().toLowerCase();
  const names = query ? lowerNamesOf(scenes) : null;
  const hidden = hiddenCategories.length > 0 ? new Set(hiddenCategories) : null;
  const onlyChanged = hidden?.has(UNCHANGED_CATEGORY) ?? false;
  const indices = [];
  for (let i = 0; i < scenes.length; i++) {
    if (hidden && hidden.has(sceneKind(scenes[i]))) continue;
    if (onlyChanged && !scenes[i]?.diffStatus) continue;
    if (!names || names[i].includes(query)) indices.push(i);
  }
  return indices;
}

export function relaxedSceneFilter(scenes, filterText, hiddenCategories) {
  const allStates = hiddenCategories.filter((c) => c !== UNCHANGED_CATEGORY);
  const candidates = [[filterText, hiddenCategories], ['', hiddenCategories], [filterText, allStates], ['', allStates]];
  const [text, hidden] = candidates.find(([t, h]) => filterSceneIndices(scenes, t, h).length > 0) ?? candidates[0];
  return { filterText: text, hiddenCategories: hidden };
}

export function findIdleAnimation(animations) {
  const byValue = animations.find(a => {
    const val = a.value || '';
    return val.startsWith('Idle,') || val.startsWith('idle,');
  });
  if (byValue) return byValue;
  const tests = [
    base => base === 'idle' || base === 'wait',
    base => base.startsWith('idle') || base.startsWith('wait'),
    base => base.endsWith('_idle') || base.endsWith('_wait')
  ];
  for (const test of tests) {
    const found = animations.find(a => test((a.name || '').split('.')[0].toLowerCase()));
    if (found) return found;
  }
  return null;
}

export function parseBackgroundImageUrl(style) {
  if (!style || !style.startsWith('url')) return null;
  const match = style.match(/^url\(["']?(.+?)["']?\)$/);
  return match ? match[1] : null;
}

export function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image from ${url}`));
    img.src = url;
  });
}

const MAX_FILENAME_CHARS = 80;

export function sanitizeFilename(name) {
  const chars = Array.from(String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_'));
  if (chars.length <= MAX_FILENAME_CHARS) return chars.join('');
  const dot = chars.lastIndexOf('.');
  const ext = dot > 0 && chars.length - dot <= 8 ? chars.slice(dot) : [];
  const stem = chars.slice(0, MAX_FILENAME_CHARS - ext.length).join('').replace(/[ .,]+$/, '');
  return stem + ext.join('');
}

export function sanitizeInputUrl(urlStr) {
  if (!isWebUrl(urlStr)) return urlStr;
  const url = new URL(urlStr);
  if (url.hostname === 'github.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length >= 4 && (parts[2] === 'blob' || parts[2] === 'raw')) {
      const owner = parts[0];
      const repo = parts[1];
      let refAndPath = parts.slice(3);
      if (refAndPath[0] === 'refs' && refAndPath[1] === 'heads') {
        refAndPath = refAndPath.slice(2);
      }
      url.hostname = 'raw.githubusercontent.com';
      url.pathname = `/${owner}/${repo}/${refAndPath.join('/')}`;
      return url.toString();
    }
  } else if (url.hostname === 'raw.githubusercontent.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length >= 4 && parts[2] === 'refs' && parts[3] === 'heads') {
      const owner = parts[0];
      const repo = parts[1];
      const refAndPath = parts.slice(4);
      url.pathname = `/${owner}/${repo}/${refAndPath.join('/')}`;
      return url.toString();
    }
  }
  return urlStr;
}
