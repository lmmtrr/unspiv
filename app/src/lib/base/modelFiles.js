import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { writeFile, mkdir } from '@tauri-apps/plugin-fs';
import { sanitizeFilename } from './utils.js';
import { isWebUrl, withTrailingSlash } from './url.js';

export const IMAGE_EXTENSIONS = /\.(png|jpg|jpeg|webp)$/i;

export function normalizeDir(dirName) {
  return withTrailingSlash(dirName);
}

export function isWebDir(dirName) {
  return isWebUrl(dirName);
}

export function dirPartOf(relPath) {
  return relPath.slice(0, relPath.lastIndexOf('/') + 1);
}

export function commonDirPrefix(relPaths) {
  const dirs = relPaths.map(dirPartOf);
  if (dirs.length === 0) return '';
  return dirs.every(dir => dir === dirs[0]) ? dirs[0] : '';
}

export function stripPrefix(relPath, prefix) {
  return prefix && relPath.startsWith(prefix) ? relPath.slice(prefix.length) : relPath;
}

export function safeRelPath(relPath) {
  const parts = String(relPath).replace(/\\/g, '/').split('/');
  const stack = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

export async function readSourceFile(dirName, relPath) {
  const safePath = safeRelPath(relPath);
  if (safePath === null) return null;
  const rawUrl = `${normalizeDir(dirName)}${safePath}`;
  const web = isWebDir(dirName);
  try {
    const res = await fetch(web ? rawUrl : convertFileSrc(rawUrl));
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
  } catch { }
  if (web) {
    try {
      return new Uint8Array(await invoke('fetch_url_bytes', { url: rawUrl }));
    } catch { }
  }
  return null;
}

export function toSegments(relPath) {
  return String(relPath)
    .replace(/\\/g, '/')
    .split('?')[0]
    .split('/')
    .filter(segment => segment && segment !== '.' && segment !== '..')
    .map(sanitizeFilename);
}

export async function writeExportFile(targetDir, relPath, bytes) {
  const segments = toSegments(relPath);
  if (segments.length === 0) return false;
  if (segments.length > 1) {
    await mkdir(await join(targetDir, ...segments.slice(0, -1)), { recursive: true });
  }
  await writeFile(await join(targetDir, ...segments), bytes);
  return true;
}

export function writeExportJson(targetDir, relPath, value) {
  return writeExportFile(targetDir, relPath, new TextEncoder().encode(JSON.stringify(value)));
}

export async function copySourceFiles(dirName, targetDir, relPaths, prefix = '') {
  const copied = new Set();
  for (const relPath of relPaths) {
    if (!relPath || copied.has(relPath)) continue;
    const bytes = await readSourceFile(dirName, relPath);
    if (!bytes || bytes.length === 0) continue;
    if (await writeExportFile(targetDir, stripPrefix(relPath, prefix), bytes)) copied.add(relPath);
  }
  return copied;
}

export async function listDirFiles(dirName, prefix = '') {
  if (isWebDir(dirName)) return [];
  try {
    const dirPath = `${normalizeDir(dirName)}${prefix}`.replace(/\/+$/, '');
    const listed = await invoke('list_dir_files', { dirPath });
    return Array.isArray(listed) ? listed.map(name => `${prefix}${name}`) : [];
  } catch {
    return [];
  }
}

export function filterImages(relPaths, baseNames) {
  const images = relPaths.filter(relPath => IMAGE_EXTENSIONS.test(relPath));
  if (!baseNames || baseNames.length === 0) return images;
  const prefixes = baseNames.map(name => name.toLowerCase());
  return images.filter((relPath) => {
    const stem = relPath.replace(IMAGE_EXTENSIONS, '').toLowerCase();
    return prefixes.some(prefix => stem.startsWith(prefix) || prefix.startsWith(stem));
  });
}

export function parseAtlasImageNames(atlasText) {
  return atlasText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => IMAGE_EXTENSIONS.test(line));
}

export async function collectAtlasImages(dirName, atlasFiles) {
  const names = [];
  for (const atlasFile of atlasFiles) {
    const bytes = await readSourceFile(dirName, atlasFile);
    if (!bytes) continue;
    const dir = dirPartOf(atlasFile);
    for (const name of parseAtlasImageNames(new TextDecoder().decode(bytes))) {
      names.push(`${dir}${name}`);
    }
  }
  return names;
}
