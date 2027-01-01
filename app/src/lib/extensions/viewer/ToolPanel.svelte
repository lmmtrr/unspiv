<script>
  import { spive } from '../../workbench/api.js';
  import { activeTool, isToolAvailable, resetTarget, resetTool, selectTool, TOOL_ICONS, VIEW_TOOLS, viewTool } from './viewTool.svelte.js';

  const { i18n, model } = spive;
  const t = i18n.t;
  const renderer = $derived(model.initialized && model.propertiesVersion >= 0 ? model.renderer : null);
  const tools = $derived.by(() => (model.propertiesVersion, VIEW_TOOLS.filter((tool) => isToolAvailable(tool, renderer))));
  const RESET_ICON = 'M5 5v5h5M5.5 10A7 7 0 1 1 5 14';
  const current = $derived.by(() => (model.propertiesVersion, activeTool(renderer)));
  const resettable = $derived.by(() => (model.propertiesVersion, viewTool.resets, resetTarget(renderer)));
</script>

<div id="toolPanel" role="toolbar" aria-orientation="vertical" data-no-transform>
  {#each tools as tool (tool.id)}
    <button type="button" class={{ active: current === tool.id }} aria-pressed={current === tool.id}
            title={t(tool.titleKey)} aria-label={t(tool.titleKey)} onclick={() => selectTool(tool.id)}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d={TOOL_ICONS[tool.id]} />
      </svg>
    </button>
  {/each}
  {#each tools.filter((tool) => tool.id === resettable) as tool (tool.id)}
    <div class="divider"></div>
    <button type="button" title={t(tool.resetKey)} aria-label={t(tool.resetKey)} onclick={() => resetTool(renderer, tool.id)}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d={RESET_ICON} />
      </svg>
    </button>
  {/each}
</div>

<style>
  #toolPanel {
    position: absolute;
    top: 0;
    left: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    width: var(--tool-strip-width);
    padding-block: 6px;
    border-radius: 0 0 8px 0;
    background: var(--sidebar-color);
    cursor: default;
  }

  button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: var(--border-color);
    border-radius: 6px;
    background-color: var(--sidebar-color);
    color: #ccc;
    cursor: pointer;
    outline: none;
    transition: background-color 0.2s, color 0.2s;
  }

  button:hover,
  button.active {
    background-color: #555;
    color: #fff;
  }

  button.active {
    border-color: #aaa;
  }

  button:focus-visible {
    outline: 1px solid #ccc;
    outline-offset: 1px;
  }

  .divider {
    width: 24px;
    margin-block: 2px;
    border-top: var(--border-color);
  }

  svg {
    width: 20px;
    height: 20px;
  }
</style>
