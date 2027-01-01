import { spive } from '../../workbench/api.js';
import { sanitizeFilename } from '../../base/utils.js';
import { exportQueue } from '../../workbench/services/exportQueue.svelte.js';

let taskIdCounter = 0;

export async function exportModelFiles(sceneText, method = 'exportModel') {
  const { model } = spive;
  const t = spive.i18n.t;
  const showNotification = spive.notifications.show;
  const renderer = model.renderer;
  const { dir: selectedDir, scene } = model.currentSource();
  const provider = model.currentProvider();
  if (!renderer || !scene || !selectedDir || typeof provider?.[method] !== 'function') {
    showNotification(t('exportModelUnsupported'), 'error');
    return;
  }
  const baseFilename = sanitizeFilename(sceneText);
  const taskId = `model-${++taskIdCounter}`;
  exportQueue.add({
    id: taskId,
    type: method === 'exportBundles' ? 'Source Files' : 'Model',
    name: baseFilename,
    progress: 0,
    status: 'processing'
  });
  try {
    const { dir, name } = method === 'exportModel' && provider.exportToRoot
      ? { dir: await spive.files.getExportDirectory(), name: '' }
      : await spive.files.createTargetDir(baseFilename);
    const exported = await provider[method](selectedDir, scene, renderer, dir, (percent) => exportQueue.updateProgress(taskId, percent));
    if (!exported) {
      exportQueue.updateStatus(taskId, 'error');
      showNotification(t('exportModelError'), 'error');
      return;
    }
    exportQueue.updateStatus(taskId, 'completed');
    showNotification(name ? `${t('exportModelSuccess')}: ${name}` : t('exportModelSuccess'), 'success');
    if (typeof exported === 'object' && exported.warning) showNotification(t(exported.warning), 'info', 6000);
  } catch (err) {
    console.error('Failed to export model files:', err);
    exportQueue.updateStatus(taskId, 'error');
    showNotification(`${t('exportModelError')}: ${err?.message || err}`, 'error');
  }
}
