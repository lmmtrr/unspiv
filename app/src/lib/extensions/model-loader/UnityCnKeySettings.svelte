<script>
  import { invoke } from '@tauri-apps/api/core';
  import { spive } from '../../workbench/api.js';

  const { config, i18n, notifications } = spive;
  const t = i18n.t;

  let value = $state(config.get('loader.unityCnKey'));
  const valid = $derived(value === '' || new TextEncoder().encode(value).length === 16);

  async function applyKey() {
    if (!valid || value === config.get('loader.unityCnKey')) return;
    try {
      await invoke('set_unitycn_key', { key: value });
      config.set('loader.unityCnKey', value);
      notifications.showNotification(t(value ? 'unityCnKeySaved' : 'unityCnKeyCleared'), 'success');
    } catch (e) {
      notifications.showNotification(i18n.describeError(e), 'error');
    }
  }
</script>

<div class="input-row">
  <label for="unityCnKeyInput">{t('unityCnKey')}</label>
  <input id="unityCnKeyInput" type="text" spellcheck="false" autocomplete="off" bind:value onchange={applyKey}>
</div>
{#if !valid}
  <div class="input-row" style="color: #f88;">{t('unityCnKeyInvalid')}</div>
{/if}
