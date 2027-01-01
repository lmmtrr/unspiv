<script>
  import { invoke } from '@tauri-apps/api/core';
  import { spive } from '../../workbench/api.js';
  import { processPath } from './pathProcessor.js';
  import { isWebUrl } from '../../base/url.js';

  const { model, config, i18n, notifications, commands } = spive;
  const t = i18n.t;

  let { part } = $props();
  let urlInput = $state('');

  const isCurrentDirUrl = $derived(
    !model.directories.selectedDir || isWebUrl(model.directories.selectedDir)
  );

  function handleOpenDirectory() {
    commands.executeCommand('loader.openDirectory');
  }

  function handleOpenArchive() {
    commands.executeCommand('loader.openArchive');
  }

  function handleOpenCurrentDir() {
    commands.executeCommand('loader.openCurrentDirectory');
  }

  function handleLoadUrl() {
    const urls = urlInput.split(/[\s,]+/).map(u => u.trim()).filter(Boolean);
    if (urls.length > 0) processPath(urls);
  }

  async function handleClearCache() {
    try {
      await Promise.all([commands.executeCommand('sceneGrid.clearCache'), invoke('index_clear')]);
      notifications.showNotification(t('clearCacheSuccess'), 'success');
    } catch (e) {
      console.error('Failed to clear cache:', e);
      notifications.showNotification(i18n.describeError(e), 'error');
    }
  }
</script>

{#if part === 'open'}
  <div class="input-row">
    <span class="row-label">{t('generalOpen')}</span>
    <div class="row-buttons">
      <button title={t('openDirectory')} onclick={handleOpenDirectory}>{t('generalDirectory')}</button>
      <button title={t('openArchive')} onclick={handleOpenArchive}>{t('generalArchive')}</button>
      <button title={t('openCurrentDirectory')} onclick={handleOpenCurrentDir} disabled={isCurrentDirUrl}>{t('generalCurrent')}</button>
    </div>
  </div>
{:else if part === 'url'}
  <div class="input-row url-row">
    <label for="urlInput">URL:</label>
    <div class="row-buttons">
      <textarea id="urlInput" rows="3" spellcheck="false" placeholder={t('enterUrlPrompt')} bind:value={urlInput}></textarea>
      <button id="loadUrlBtn" onclick={handleLoadUrl} disabled={!urlInput.trim()}>{t('generalLoad')}</button>
    </div>
  </div>
{:else if part === 'cache'}
  <div class="input-row">
    <span class="row-label">{t('generalCache')}</span>
    <div class="row-buttons">
      <button title={t('clearCache')} onclick={handleClearCache}>{t('generalClear')}</button>
    </div>
  </div>
{/if}

<style>
  .input-row.url-row textarea {
    flex: 1;
    min-width: 0;
  }
</style>
