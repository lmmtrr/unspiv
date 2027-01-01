import { Channel, invoke } from '@tauri-apps/api/core';
import { spive } from '../../workbench/api.js';
import { filterSceneIndices, sanitizeFilename } from '../../base/utils.js';
import { createTargetDir, getExportDirectory } from '../../workbench/services/files.js';
import { catalogState } from './state.svelte';
import type { CatalogScene } from './types';

let running = false;
let taskCounter = 0;

function visibleEntries(): Array<{ index: number; scene: CatalogScene }> {
  const { files, selectedDir, sceneFilter, hiddenCategories } = spive.model.directories;
  const scenes: CatalogScene[] = files?.[selectedDir] ?? [];
  return filterSceneIndices(scenes, sceneFilter, hiddenCategories)
    .map((index: number) => ({ index, scene: scenes[index] }))
    .filter(({ scene }) => !!scene?.catalogEntry?.id);
}

export async function exportVisibleEntries() {
  const { notifications, i18n, config, exportQueue } = spive;
  const t = i18n.t;
  if (running) return;
  const entries = visibleEntries();
  if (entries.length === 0) {
    notifications.show(t('catalogExportNothing'), 'info');
    return;
  }
  const models = entries.filter(({ scene }) => scene.kind === 'model3d');
  const fileIds = entries.filter(({ scene }) => scene.kind !== 'model3d').map(({ scene }) => scene.catalogEntry.id);
  running = true;
  let cancelled = false;
  const taskId = `catalog-export-${++taskCounter}`;
  exportQueue.add({ id: taskId, type: 'Files', name: t('catalogExportName', { count: entries.length }), progress: 0, status: 'processing' });
  exportQueue.updateCancelHandler(taskId, () => {
    cancelled = true;
    invoke('catalog_export_cancel', { job: taskId });
  });
  const report = (done: number) => exportQueue.updateProgress(taskId, Math.floor((done / entries.length) * 100));
  let written = 0;
  let failed = 0;
  try {
    const dest = await getExportDirectory();
    if (fileIds.length > 0) {
      const onProgress = new Channel<{ done: number; total: number }>();
      onProgress.onmessage = ({ done, total }) => report(total ? (done / total) * fileIds.length : 0);
      written += await invoke<number>('catalog_export_entries', {
        ids: fileIds,
        dest,
        hdr: config.get('export.textureHdr') === true,
        job: taskId,
        onProgress,
      });
    }
    if (models.length > 0 && !cancelled) {
      const onProgress = new Channel<{ done: number; total: number }>();
      onProgress.onmessage = ({ done }) => report(fileIds.length + done);
      const res = await invoke<{ written: number; failed: string[] }>('catalog_export_glb', {
        items: models.map(({ scene }) => ({ id: scene.catalogEntry.id, name: sanitizeFilename(scene.name) })),
        dest,
        maps: config.get('export.glbMaps') === true,
        job: taskId,
        onProgress,
      });
      written += res.written;
      failed += res.failed.length;
      if (res.failed.length > 0) console.warn('[catalog] GLB export failed:', res.failed);
    }
    if (cancelled || exportQueue.items.find((i) => i.id === taskId)?.status !== 'processing') return;
    exportQueue.updateStatus(taskId, failed > 0 && written === 0 ? 'error' : 'completed');
    notifications.show(t('catalogExportDone', { count: entries.length - failed, files: written }), failed > 0 ? 'info' : 'success');
  } catch (err) {
    console.error('catalog export failed:', err);
    exportQueue.updateStatus(taskId, 'error');
    notifications.show(`${t('exportModelError')}: ${(err as Error)?.message || err}`, 'error');
  } finally {
    running = false;
  }
}

export async function exportVisibleSources() {
  const { notifications, i18n, config, exportQueue } = spive;
  const t = i18n.t;
  if (running) return;
  const entries = visibleEntries();
  if (entries.length === 0) {
    notifications.show(t('catalogExportNothing'), 'info');
    return;
  }
  running = true;
  let cancelled = false;
  const taskId = `catalog-export-${++taskCounter}`;
  exportQueue.add({ id: taskId, type: 'Source Files', name: t('catalogExportName', { count: entries.length }), progress: 0, status: 'processing' });
  exportQueue.updateCancelHandler(taskId, () => {
    cancelled = true;
    invoke('catalog_export_cancel', { job: taskId });
  });
  try {
    const folder = catalogState.root.split(/[\\/]/).filter(Boolean).pop() ?? '';
    const { dir, name } = await createTargetDir(`${sanitizeFilename(folder) || 'export'}_source`);
    const onProgress = new Channel<{ done: number; total: number }>();
    onProgress.onmessage = ({ done, total }) => exportQueue.updateProgress(taskId, Math.floor((done / Math.max(total, 1)) * 100));
    const { written, failed } = await invoke<{ written: number; failed: number }>('catalog_export_sources', {
      ids: entries.map(({ scene }) => scene.catalogEntry.id),
      dest: dir,
      sharedClips: config.get('export.sharedClips') !== false,
      share: config.get('export.shareFiles') !== false,
      job: taskId,
      onProgress,
    });
    if (cancelled || exportQueue.items.find((i) => i.id === taskId)?.status !== 'processing') return;
    exportQueue.updateStatus(taskId, written === 0 ? 'error' : 'completed');
    if (failed > 0) notifications.show(t('catalogExportSourcesFailed', { files: written, failed, name }), 'error', 8000);
    else notifications.show(`${t('catalogExportDone', { count: entries.length, files: written })}: ${name}`, 'success');
  } catch (err) {
    console.error('catalog source export failed:', err);
    exportQueue.updateStatus(taskId, 'error');
    notifications.show(`${t('exportModelError')}: ${i18n.describeError(err)}`, 'error');
  } finally {
    running = false;
  }
}
