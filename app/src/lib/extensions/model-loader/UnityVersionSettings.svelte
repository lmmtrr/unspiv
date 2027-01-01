<script>
  import { invoke } from '@tauri-apps/api/core';
  import { spive } from '../../workbench/api.js';

  const { config, i18n, notifications } = spive;
  const t = i18n.t;

  let value = $state(config.get('loader.unityVersion'));
  const valid = $derived(value === '' || /^\d+\.\d+\.\d+([a-z]\d+)?$/.test(value));

  async function apply() {
    value = value.trim();
    if (!valid || value === config.get('loader.unityVersion')) return;
    try {
      await invoke('set_unity_version', { version: value });
      config.set('loader.unityVersion', value);
      notifications.showNotification(t(value ? 'unityVersionSaved' : 'unityVersionCleared'), 'success');
    } catch (e) {
      notifications.showNotification(i18n.describeError(e), 'error');
    }
  }
</script>

<div class="input-row">
  <label for="unityVersionInput" title={t('unityVersionHint')}>{t('unityVersion')}</label>
  <input id="unityVersionInput" type="text" spellcheck="false" autocomplete="off" placeholder={t('unityVersionAuto')} title={t('unityVersionHint')} bind:value onchange={apply}>
</div>
{#if !valid}
  <div class="input-row" style="color: #f88;">{t('unityVersionInvalid')}</div>
{/if}
