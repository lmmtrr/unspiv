<script>
  import { fromAction } from 'svelte/attachments';
  import { scrollAssist, BAR_WIDTH } from '../../base/scrollAssist.js';
  import { commandRegistry } from '../../platform/commands/commandRegistry.js';
  import { keybindingRegistry } from '../../platform/keybinding/keybindingRegistry.svelte.js';
  import { MODIFIER_ACTIONS, getModifier, setModifier, resetModifiers, modifierFromKey, displayModifier } from '../../platform/keybinding/modifierBindings.svelte.js';
  import { isInContextMenu, setInContextMenu, resetContextMenuItems } from '../../platform/keybinding/contextMenuItems.svelte.js';
  import { t, getLocale } from '../../workbench/services/i18n.svelte.js';

  let editingKey = $state(null);
  let editingModifier = $state(null);
  const MODIFIER_TITLE_KEYS = { pick: 'modifierPick', move: 'modifierMove', rotate: 'modifierRotate', zoom: 'modifierZoom' };
  let version = $state(0);
  let query = $state('');

  const normalizedQuery = $derived(query.trim().toLowerCase());

  function matchesQuery(label, keyText) {
    if (!normalizedQuery) return true;
    return label.toLowerCase().includes(normalizedQuery) || keyText.toLowerCase().includes(normalizedQuery);
  }

  const byTitle = (a, b) => a.localeCompare(b, getLocale());

  const configurableCommands = $derived.by(() => {
    void version;
    const commands = commandRegistry.getCommands()
      .filter((c) => c.configurable)
      .filter((c) => matchesQuery(t(c.titleKey), displayKey(keybindingRegistry.getEffectiveKey(c.id))))
      .sort((a, b) => byTitle(t(a.titleKey), t(b.titleKey)));
    const bound = commands.filter((c) => keybindingRegistry.getEffectiveKey(c.id));
    const unbound = commands.filter((c) => !keybindingRegistry.getEffectiveKey(c.id));
    return [...bound, ...unbound];
  });

  const modifierActions = $derived.by(() => {
    const actions = MODIFIER_ACTIONS
      .filter((a) => matchesQuery(t(MODIFIER_TITLE_KEYS[a]), displayModifier(getModifier(a))))
      .sort((a, b) => byTitle(t(MODIFIER_TITLE_KEYS[a]), t(MODIFIER_TITLE_KEYS[b])));
    return [...actions.filter((a) => getModifier(a)), ...actions.filter((a) => !getModifier(a))];
  });

  function effectiveKey(commandId) {
    void version;
    return keybindingRegistry.getEffectiveKey(commandId);
  }

  function startEditingModifier(e, action) {
    e.stopPropagation();
    editingKey = null;
    if (editingModifier === action) {
      setModifier(action, '');
      editingModifier = null;
    } else {
      editingModifier = action;
    }
  }

  function startEditingKey(e, commandId) {
    e.stopPropagation();
    editingModifier = null;
    if (editingKey === commandId) {
      keybindingRegistry.setUserKey(commandId, '');
      version++;
      editingKey = null;
    } else {
      if (editingKey) {
        keybindingRegistry.setUserKey(editingKey, '');
        version++;
      }
      editingKey = commandId;
    }
  }

  function handleShortcutKeyDown(e) {
    if (editingModifier) {
      e.preventDefault();
      e.stopPropagation();
      const mod = modifierFromKey(e.key);
      if (e.key === 'Escape') editingModifier = null;
      if (!mod) return;
      setModifier(editingModifier, mod);
      editingModifier = null;
      return;
    }
    if (!editingKey) return;
    e.preventDefault();
    e.stopPropagation();
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === 'Escape') {
      editingKey = null;
      return;
    }
    if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') return;
    keybindingRegistry.setUserKey(editingKey, key);
    version++;
    editingKey = null;
  }

  function handleResetShortcuts() {
    keybindingRegistry.resetAllUserKeys();
    resetModifiers();
    resetContextMenuItems();
    version++;
    editingKey = null;
    editingModifier = null;
  }

  function handleWindowClick() {
    editingModifier = null;
    if (editingKey) {
      keybindingRegistry.setUserKey(editingKey, '');
      version++;
      editingKey = null;
    }
  }

  $effect(() => {
    window.addEventListener('click', handleWindowClick);
    return () => window.removeEventListener('click', handleWindowClick);
  });

  function displayKey(key) {
    if (!key) return '—';
    if (key === ' ') return 'Space';
    if (key === 'ArrowUp') return '↑';
    if (key === 'ArrowDown') return '↓';
    if (key === 'ArrowLeft') return '←';
    if (key === 'ArrowRight') return '→';
    return key.length === 1 ? key.toUpperCase() : key;
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="tab-content shortcut-tab" role="application" tabindex="-1" onkeydown={handleShortcutKeyDown}>
  <div class="search-wrapper">
    <input type="text" class="shortcut-search" placeholder={t('shortcutSearch')} bind:value={query} spellcheck="false">
    {#if query}
      <button class="search-clear-btn" onclick={() => query = ''} aria-label="clear">×</button>
    {/if}
  </div>
  <div class="shortcut-list" style:--scroll-bar-width="{BAR_WIDTH}px" {@attach fromAction(scrollAssist)}>
    {#each configurableCommands as command (command.id)}
      <div class="shortcut-row">
        <label class="menu-toggle" title={t('shortcutShowInContextMenu')}>
          <input
            type="checkbox"
            checked={isInContextMenu(command)}
            onchange={(e) => setInContextMenu(command, e.currentTarget.checked)}
          >
          <span class="shortcut-label">{t(command.titleKey)}</span>
        </label>
        <button
          class={['shortcut-key-btn', { editing: editingKey === command.id }]}
          onclick={(e) => startEditingKey(e, command.id)}
        >
          <span class="shortcut-key">{editingKey === command.id ? t('pressKey') : displayKey(effectiveKey(command.id))}</span>
        </button>
      </div>
    {/each}
    {#if modifierActions.length}
      <hr>
    {/if}
    {#each modifierActions as action (action)}
      <div class="shortcut-row">
        <span class="shortcut-label">{t(MODIFIER_TITLE_KEYS[action])}</span>
        <button
          class={['shortcut-key-btn', { editing: editingModifier === action }]}
          onclick={(e) => startEditingModifier(e, action)}
        >
          <span class="shortcut-key">{editingModifier === action ? t('pressModifier') : displayModifier(getModifier(action))}</span>
        </button>
      </div>
    {/each}
  </div>
  <hr>
  <div class="button-group">
    <button onclick={handleResetShortcuts}>{t('shortcutResetDefaults')}</button>
  </div>
</div>

<style>
  .shortcut-tab {
    display: flex;
    flex-direction: column;
    height: min(640px, calc(100vh - 120px));
  }

  .shortcut-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-left: calc(var(--scroll-bar-width) + 8px);
    display: grid;
    grid-template-columns: minmax(0, 1fr) 130px;
    align-content: start;
    align-items: center;
  }

  .shortcut-list hr {
    grid-column: 1 / -1;
    width: 100%;
  }

  .search-wrapper {
    position: relative;
    margin-bottom: 10px;
  }

  .shortcut-search {
    text-indent: 6px;
    border-radius: 6px;
    height: 30px;
    width: 100%;
    outline: none;
    color: var(--text-color);
    border: var(--border-color);
    font-size: var(--ui-font-size);
    background-color: #0006;
    text-shadow: var(--text-shadow);
    padding-right: 30px;
    user-select: text;
  }

  .tab-content.shortcut-tab .search-clear-btn {
    position: absolute;
    top: 0;
    right: 0;
    width: 30px;
    height: 30px;
    margin: 0;
    padding: 0;
    border: none;
    background: transparent;
    font-size: 18px;
  }

  .tab-content.shortcut-tab .search-clear-btn:hover:not(:disabled) {
    background: transparent;
  }

  .shortcut-row {
    display: contents;
  }

  .shortcut-label {
    flex: 1;
    margin-right: 12px;
    padding: 2px 6px;
    border-radius: 4px;
    font-size: var(--ui-font-size);
    transition: background-color 0.15s;
  }

  .shortcut-row:has(.shortcut-key-btn:hover) .shortcut-label,
  .shortcut-row:has(.shortcut-key-btn.editing) .shortcut-label {
    background-color: #fff1;
  }

  .menu-toggle {
    display: flex;
    flex: 1;
    align-self: stretch;
    align-items: center;
    gap: 6px;
    cursor: pointer;
  }

  .menu-toggle input {
    width: 14px;
    height: 14px;
    margin: 0;
  }

  .shortcut-row > .shortcut-label {
    margin-left: 20px;
  }

  .shortcut-key-btn {
    align-self: stretch;
    display: flex;
    align-items: center;
    min-width: 100px;
    margin: 0;
    padding: 2px 0;
    border: none;
    background: none;
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    font-size: var(--ui-font-size);
    font-family: monospace;
    cursor: pointer;
  }

  .shortcut-key {
    flex: 1;
    height: 26px;
    line-height: 24px;
    padding: 0 12px;
    box-sizing: border-box;
    border-radius: 6px;
    border: var(--border-color);
    background-color: #0006;
    text-align: center;
    transition: background-color 0.15s, border-color 0.15s;
  }

  .shortcut-key-btn:hover .shortcut-key {
    background-color: #fff1;
  }

  .shortcut-key-btn.editing .shortcut-key {
    background-color: #fff2;
    border-color: #aaf;
    animation: pulse-border 1s ease-in-out infinite;
  }

  @keyframes pulse-border {
    0%, 100% { border-color: #aaf; }
    50% { border-color: #66f; }
  }
</style>
