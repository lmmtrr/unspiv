import { convertFileSrc } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { open as tauriOpen } from '@tauri-apps/plugin-dialog';
import { mkdir, exists } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { configService } from './config.svelte.js';
import { sceneFolder } from '../../base/sceneFolder.js';
import { isWebUrl } from '../../base/url.js';

const exportDir = () => configService.get('export.dir') || null;

export async function openDirectory() {
  return await tauriOpen({ multiple: false, directory: true }) || null;
}

export async function openArchiveFile() {
  return await tauriOpen({
    multiple: false,
  }) || null;
}

export async function openCurrentDirectory(dirPath, scene) {
  if (!dirPath || isWebUrl(dirPath)) return;
  await invoke('open_nearest_dir', { path: sceneFolder(dirPath, scene) });
}

export async function getExportDirectory() {
  return await invoke('get_export_dir', { customDir: exportDir() });
}

export async function createTargetDir(baseName) {
  const exportRoot = await getExportDirectory();
  let name = baseName;
  let dir = await join(exportRoot, name);
  let counter = 2;
  while (await exists(dir)) {
    name = `${baseName} (${counter})`;
    dir = await join(exportRoot, name);
    counter++;
  }
  await mkdir(dir, { recursive: true });
  return { dir, name };
}

export async function openExportDirectory() {
  await invoke('open_export_dir', { customDir: exportDir() });
}

export async function selectExportDirectory() {
  return await tauriOpen({ multiple: false, directory: true, defaultPath: await getExportDirectory() }) || null;
}

export async function openImageFile() {
  return await tauriOpen({
    multiple: false,
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }],
  }) || null;
}

export function getAssetUrl(filePath) {
  return convertFileSrc(filePath);
}
