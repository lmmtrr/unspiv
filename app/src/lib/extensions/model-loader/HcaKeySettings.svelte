<script>
  import { invoke } from '@tauri-apps/api/core';
  import { spive } from '../../workbench/api.js';

  const { config, i18n, notifications } = spive;
  const t = i18n.t;

  let value = $state(config.get('loader.hcaKey'));
  const valid = $derived(value.split(/[\s,]+/).every((key) => /^(0[xX][0-9a-fA-F]{1,16}|[0-9a-fA-F]{1,20})?$/.test(key)));

  async function applyKey() {
    if (!valid || value === config.get('loader.hcaKey')) return;
    try {
      await invoke('set_hca_key', { key: value });
      config.set('loader.hcaKey', value);
      notifications.showNotification(t(value ? 'hcaKeySaved' : 'hcaKeyCleared'), 'success');
    } catch (e) {
      notifications.showNotification(i18n.describeError(e), 'error');
    }
  }
</script>

<div class="input-row">
  <label for="hcaKeyInput">{t('hcaKey')}</label>
  <textarea id="hcaKeyInput" rows="2" spellcheck="false" autocomplete="off" placeholder={t('hcaKeyHint')} bind:value onchange={applyKey}></textarea>
</div>
{#if !valid}
  <div class="input-row" style="color: #f88;">{t('hcaKeyInvalid')}</div>
{/if}
