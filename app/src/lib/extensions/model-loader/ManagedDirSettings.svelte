<script>
  import { invoke } from '@tauri-apps/api/core';
  import { spive } from '../../workbench/api.js';
  import { openDirectory } from '../../workbench/services/files.js';

  const { config, i18n, notifications } = spive;
  const t = i18n.t;

  let value = $state(config.get('loader.managedDir'));

  async function apply() {
    if (value === config.get('loader.managedDir')) return;
    try {
      const [modules, types] = await invoke('set_managed_dir', { dir: value });
      config.set('loader.managedDir', value);
      if (value && modules === 0) notifications.showNotification(t('managedDirEmpty'), 'error');
      else notifications.showNotification(value ? t('managedDirLoaded', { modules, types }) : t('managedDirCleared'), 'success');
    } catch (e) {
      notifications.showNotification(i18n.describeError(e), 'error');
    }
  }

  async function browse() {
    const dir = await openDirectory();
    if (!dir) return;
    value = dir;
    await apply();
  }
</script>

<div class="input-row">
  <label for="managedDirInput" title={t('managedDirHint')}>{t('managedDir')}</label>
  <input id="managedDirInput" type="text" spellcheck="false" autocomplete="off" bind:value onchange={apply}>
  <button style="width: auto; margin: 0 0 0 6px; padding: 0 10px;" onclick={browse}>…</button>
</div>
