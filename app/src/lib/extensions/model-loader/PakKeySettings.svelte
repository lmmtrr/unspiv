<script>
  import { invoke } from '@tauri-apps/api/core';
  import { spive } from '../../workbench/api.js';

  const { config, i18n, notifications } = spive;
  const t = i18n.t;

  let value = $state(config.get('loader.pakKey'));
  const valid = $derived(value === '' || /(^|[^0-9a-zA-Z])(0[xX])?[0-9a-fA-F]{64}($|[^0-9a-zA-Z])/.test(value));

  async function applyKey() {
    if (!valid || value === config.get('loader.pakKey')) return;
    try {
      await invoke('set_pak_key', { key: value });
      config.set('loader.pakKey', value);
      notifications.showNotification(t(value ? 'pakKeySaved' : 'pakKeyCleared'), 'success');
    } catch (e) {
      notifications.showNotification(i18n.describeError(e), 'error');
    }
  }
</script>

<div class="input-row">
  <label for="pakKeyInput">{t('pakKey')}</label>
  <textarea id="pakKeyInput" rows="3" spellcheck="false" autocomplete="off" placeholder={t('pakKeyHint')} bind:value onchange={applyKey}></textarea>
</div>
{#if !valid}
  <div class="input-row" style="color: #f88;">{t('pakKeyInvalid')}</div>
{/if}
