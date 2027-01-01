<script>
  import { spive } from '../../workbench/api.js';
  import { isInContextMenu } from '../../platform/keybinding/contextMenuItems.svelte.js';

  const { commands, contextKeys, keybindings, model, i18n } = spive;
  const t = i18n.t;

  let menu = $state(null);
  let menuEl = $state(null);

  function displayKey(key) {
    if (!key) return '';
    if (key === ' ') return 'Space';
    return key.length === 1 ? key.toUpperCase() : key;
  }

  function availableItems() {
    const bindings = keybindings.resolveAll();
    return commands.getCommands()
      .filter((c) => c.configurable && isInContextMenu(c))
      .map((c) => ({ command: c, binding: bindings.find((b) => b.command === c.id) }))
      .filter(({ binding }) => !binding || contextKeys.match(binding.whenExpr))
      .map(({ command }) => ({ id: command.id, title: t(command.titleKey), key: displayKey(keybindings.getEffectiveKey(command.id)) }));
  }

  function handleContextMenu(e) {
    e.preventDefault();
    if (contextKeys.get('settingsDialogOpen') || contextKeys.get('sceneGridOpen')) return;
    if (!model.initialized || model.processing) return;
    if (e.target?.closest?.('input, textarea')) return;
    const items = availableItems();
    if (items.length === 0) return;
    menu = { x: e.clientX, y: e.clientY, items };
  }

  $effect(() => {
    if (!menu || !menuEl) return;
    const rect = menuEl.getBoundingClientRect();
    const x = Math.max(0, Math.min(menu.x, window.innerWidth - rect.width - 4));
    const y = Math.max(0, Math.min(menu.y, window.innerHeight - rect.height - 4));
    if (x !== menu.x || y !== menu.y) menu = { ...menu, x, y };
  });

  function handlePointerDown(e) {
    if (!menu || menuEl?.contains(e.target)) return;
    menu = null;
    e.stopImmediatePropagation();
    e.preventDefault();
  }

  function handleKeyDown(e) {
    if (menu && e.key === 'Escape') {
      menu = null;
      e.stopImmediatePropagation();
    }
  }

  function close() {
    menu = null;
  }

  function run(id) {
    menu = null;
    commands.executeCommand(id);
  }

  $effect(() => {
    window.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('mousedown', handlePointerDown, { capture: true });
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('mousedown', handlePointerDown, { capture: true });
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  });
</script>

{#if menu}
  <div class="export-context-menu" role="menu" bind:this={menuEl} style:left="{menu.x}px" style:top="{menu.y}px" data-no-transform>
    {#each menu.items as item (item.id)}
      <button role="menuitem" onclick={() => run(item.id)}>
        <span class="title">{item.title}</span>
        <span class="key">{item.key}</span>
      </button>
    {/each}
  </div>
{/if}

<style>
  .export-context-menu {
    position: fixed;
    z-index: 2000;
    min-width: 200px;
    padding: 4px 0;
    background-color: var(--sidebar-color);
    color: var(--text-color);
    border: var(--border-color);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
    font-size: 13px;
  }

  button {
    display: flex;
    justify-content: space-between;
    gap: 24px;
    width: 100%;
    height: auto;
    margin: 0;
    padding: 6px 12px;
    background: none;
    border: none;
    border-radius: 0;
    color: inherit;
    font-size: inherit;
    text-align: left;
    cursor: pointer;
  }

  button:hover {
    background-color: #555;
    color: #fff;
  }

  .key {
    opacity: 0.6;
    font-variant-numeric: tabular-nums;
  }
</style>
