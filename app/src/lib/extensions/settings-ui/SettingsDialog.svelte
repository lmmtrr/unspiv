<script>
  import { fromAction } from 'svelte/attachments';
  import { settingsUiState } from './state.svelte.js';
  import { checkboxDrag } from '../../base/checkboxDrag.js';
  import { executeCommand } from '../../platform/commands/commandRegistry.js';
  import { settingsTabRegistry } from '../../workbench/contrib/settingsRegistry.svelte.js';
  import { getLocale } from '../../workbench/services/i18n.svelte.js';
  import { t } from '../../workbench/services/i18n.svelte.js';

  const tabs = $derived(settingsTabRegistry.getAllReactive());

  let dialogEl;
  const locale = $derived(getLocale());

  const activeTabDef = $derived(tabs.find((tab) => tab.id === settingsUiState.tab) || tabs[0]);

  const LABEL_GAP = 8;

  function alignLabels() {
    if (!dialogEl?.open) return;
    const range = document.createRange();
    let width = 0;
    for (const label of dialogEl.querySelectorAll('.input-row:not(.checkbox-row) > :is(label, .row-label)')) {
      range.selectNodeContents(label);
      width = Math.max(width, Math.ceil(range.getBoundingClientRect().width) + LABEL_GAP);
    }
    dialogEl.style.setProperty('--label-width', `${width}px`);
  }

  $effect(() => {
    if (settingsUiState.open && dialogEl && !dialogEl.open) {
      dialogEl.showModal();
      alignLabels();
    } else if (!settingsUiState.open && dialogEl?.open) {
      dialogEl.close();
    }
  });

  $effect(() => {
    if (!dialogEl) return;
    const observer = new MutationObserver(alignLabels);
    observer.observe(dialogEl, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  });

  function onDialogClose() {
    executeCommand('settings.close');
  }
</script>

<dialog
  bind:this={dialogEl}
  {@attach fromAction(checkboxDrag)}
  onclose={onDialogClose}
  closedby="any"
  autofocus
  class={{ 'lang-ja': locale === 'ja' || locale === 'ko', wide: activeTabDef?.wide }}
>
  <div class="tab-bar">
    {#each tabs as tab (tab.id)}
      <button
        class={['tab-btn', { active: activeTabDef?.id === tab.id }]}
        onclick={() => settingsUiState.tab = tab.id}
      >
        {t(tab.titleKey)}
      </button>
    {/each}
  </div>

  {#if activeTabDef}
    {#key activeTabDef.id}
      <activeTabDef.component {...activeTabDef.props} />
    {/key}
  {/if}
</dialog>

<style>
  dialog {
    background: var(--sidebar-color);
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    border: var(--border-color);
    border-radius: 10px;
    padding: 0;
    width: 480px;
    box-shadow: 0 0 15px rgba(0, 0, 0, 0.5);
    user-select: none;
    direction: rtl;
    font-size: var(--ui-font-size);
  }

  dialog > :global(*) {
    direction: ltr;
  }

  dialog.wide {
    width: max-content;
  }

  .tab-bar {
    display: flex;
    border-bottom: 1px solid #999;
  }

  .tab-btn {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 42px;
    padding: 0 16px;
    white-space: nowrap;
    border: none;
    border-radius: 10px 10px 0 0;
    background: transparent;
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    font-size: var(--ui-font-size);
    cursor: pointer;
    opacity: 0.6;
    transition: opacity 0.15s, background-color 0.15s;
  }

  .tab-btn:hover {
    opacity: 0.85;
    background-color: #fff1;
  }

  .tab-btn.active {
    opacity: 1;
    background-color: #fff1;
    border-bottom: 2px solid var(--text-color);
  }

  dialog :global(.tab-content) {
    padding: 10px 25px;
  }

  dialog :global(.button-group) {
    display: flex;
    justify-content: center;
    overflow: visible;
    gap: 8px;
  }

  dialog :global(.button-group > button:not(.tab-btn):not(.shortcut-key-btn)) {
    flex: 0 0 auto;
    width: auto;
    min-width: 160px;
    padding: 0 8px;
  }

  dialog :global(button:not(.tab-btn):not(.shortcut-key-btn)) {
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    width: 160px;
    height: 30px;
    padding: 0 10px;
    white-space: nowrap;
    border-radius: 6px;
    outline: none;
    border: var(--border-color);
    background-color: var(--sidebar-color);
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    font-size: var(--ui-font-size);
    margin: 10px 0;
    cursor: pointer;
  }

  dialog.lang-ja :global(button:not(.tab-btn):not(.shortcut-key-btn)) {
    font-size: 12px;
  }

  dialog.lang-ja :global(input[type="text"]::placeholder) {
    font-size: var(--ui-font-size);
  }

  dialog :global(button:not(.tab-btn):not(.shortcut-key-btn):hover:not(:disabled)) {
    background-color: #555;
  }

  dialog :global(button:not(.tab-btn):not(.shortcut-key-btn):disabled) {
    opacity: 0.5;
    cursor: not-allowed;
  }

  dialog :global(hr) {
    border: 0;
    height: 1px;
    background-color: #999;
  }

  dialog :global(.input-row) {
    display: flex;
    align-items: center;
    margin-bottom: 12px;
  }

  dialog :global(.input-row label) {
    flex-basis: 140px;
    flex-shrink: 0;
  }

  dialog :global(.input-row:not(.checkbox-row) > :is(label, .row-label)) {
    flex-basis: var(--label-width, 140px);
    flex-shrink: 0;
    padding-right: 8px;
    white-space: nowrap;
  }

  dialog :global(.row-buttons) {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  dialog :global(.input-row .row-buttons > button:not(.tab-btn):not(.shortcut-key-btn)) {
    flex: 0 1 auto;
    width: auto;
    min-width: 72px;
    margin: 0;
  }

  dialog :global(.input-row.checkbox-row) {
    margin: 0;
  }

  dialog :global(.input-row.checkbox-row > label) {
    padding: 4px 0;
  }

  dialog :global(.input-row input[type="number"]),
  dialog :global(.input-row input[type="text"]) {
    text-indent: 6px;
    border-radius: 6px;
    height: 30px;
    width: 100%;
    outline: none;
    color: var(--text-color);
    border: var(--border-color);
    background-color: #0006;
    text-shadow: var(--text-shadow);
    font-size: var(--ui-font-size);
    user-select: text;
  }

  dialog :global(.input-row select) {
    height: 30px;
    width: auto;
    min-width: 200px;
    padding-right: 28px;
  }

  dialog :global(.input-row input[readonly]) {
    background-color: #0009;
    color: var(--text-color);
    border: var(--border-color);
    opacity: 0.6;
    cursor: default;
  }

  dialog :global(.input-row textarea) {
    padding: 6px;
    border-radius: 6px;
    height: 80px;
    width: 100%;
    outline: none;
    color: var(--text-color);
    border: var(--border-color);
    background-color: #0006;
    text-shadow: var(--text-shadow);
    font-size: var(--ui-font-size);
    user-select: text;
    resize: vertical;
    font-family: inherit;
  }

  dialog :global(.radio-label) {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    font-size: var(--ui-font-size);
  }

  dialog :global(.radio-label input[type="radio"]) {
    margin: 0;
  }

  dialog :global(.result-row) {
    font-weight: bold;
    color: #eef;
    justify-content: space-between;
  }

  dialog :global(.result-row .value) {
    font-family: monospace;
    font-size: var(--ui-font-size);
  }
</style>
