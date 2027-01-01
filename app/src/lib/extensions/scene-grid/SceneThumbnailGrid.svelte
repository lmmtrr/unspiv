<script>
  import { fromAction } from 'svelte/attachments';
  import { scrollAssist } from '../../base/scrollAssist.js';
  import { tick } from 'svelte';
  import { spive } from '../../workbench/api.js';
  import { thumbnailManager } from './thumbnailManager.svelte.js';
  import { filterSceneIndices } from '../../base/utils.js';
  import { deferredFilter } from '../../base/deferredFilter.svelte.js';
  import { sceneIconPath } from '../../base/sceneIcons.js';
  import { sceneKey } from '../../workbench/services/sceneKey.js';
  import { viewRegistry } from '../../workbench/contrib/viewRegistry.svelte.js';

  const { model } = spive;
  const t = spive.i18n.t;

  let { open = $bindable(false), onSelect = (i) => model.selectScene(i) } = $props();
  let dialogEl;
  let gridEl = $state();
  let dirName = $derived(model.directories.selectedDir);
  let scenes = $derived(model.directories.files?.[dirName] || []);
  let sceneIndices = $derived(filterSceneIndices(scenes, model.directories.sceneFilter, model.directories.hiddenCategories));
  const sceneFilter = deferredFilter(() => model.directories.sceneFilter, (v) => (model.directories.sceneFilter = v), () => scenes.length);
  const sceneFilterViews = $derived(viewRegistry.getViews('sceneFilter.extra'));
  let visibleScenes = new Set();
  let prefetchScheduled = false;
  let stageLimit = -1;

  const MIN_ITEM_WIDTH = 150;
  const GAP = 10;
  const PAD = 10;
  const PAD_LEFT = 12;
  const MARGIN = 200;
  const ITEM_CHROME = 22;
  let scrollTop = $state(0);
  let viewWidth = $state(0);
  let viewHeight = $state(0);
  const innerWidth = $derived(Math.max(0, viewWidth - PAD_LEFT - PAD * 2));
  const columns = $derived(Math.max(1, Math.floor((innerWidth + GAP) / (MIN_ITEM_WIDTH + GAP))));
  const columnWidth = $derived(Math.max(1, (innerWidth - (columns - 1) * GAP) / columns));
  const itemHeight = $derived(Math.round(columnWidth + ITEM_CHROME));
  const rowHeight = $derived(itemHeight + GAP);
  const totalRows = $derived(Math.ceil(sceneIndices.length / columns));
  const startRow = $derived(Math.max(0, Math.floor((scrollTop - PAD - MARGIN) / rowHeight)));
  const endRow = $derived(Math.min(totalRows, Math.ceil((scrollTop - PAD + viewHeight + MARGIN) / rowHeight)));
  const renderedIndices = $derived(sceneIndices.slice(startRow * columns, endRow * columns));
  const totalHeight = $derived(totalRows > 0 ? PAD * 2 + totalRows * rowHeight - GAP : 0);

  function measureView() {
    if (!gridEl) return;
    viewWidth = gridEl.clientWidth;
    viewHeight = gridEl.clientHeight;
    scrollTop = gridEl.scrollTop;
  }

  $effect(() => {
    if (!gridEl) return;
    const observer = new ResizeObserver(measureView);
    observer.observe(gridEl);
    return () => observer.disconnect();
  });

  let layout = { columns: 0, rowHeight: 0 };
  $effect(() => {
    const next = { columns, rowHeight };
    const prev = layout;
    layout = next;
    if (!gridEl || !prev.columns || (prev.columns === next.columns && prev.rowHeight === next.rowHeight)) return;
    const firstIndex = Math.floor(Math.max(0, gridEl.scrollTop - PAD) / prev.rowHeight) * prev.columns;
    gridEl.scrollTop = firstIndex === 0 ? 0 : PAD + Math.floor(firstIndex / next.columns) * next.rowHeight;
    scrollTop = gridEl.scrollTop;
  });

  let visibleDir = '';
  $effect(() => {
    const dir = dirName;
    const next = new Set(open ? renderedIndices.map((i) => scenes[i]) : []);
    for (const scene of visibleScenes) {
      if (dir !== visibleDir || !next.has(scene)) thumbnailManager.cancel(visibleDir, scene);
    }
    for (const scene of next) {
      if (dir !== visibleDir || !visibleScenes.has(scene)) thumbnailManager.request(dir, scene);
    }
    visibleScenes = next;
    visibleDir = dir;
    schedulePrefetch();
  });

  function scrollToSelected() {
    if (!gridEl) return;
    measureView();
    const pos = sceneIndices.indexOf(model.directories.selectedScene);
    gridEl.scrollTop = pos < 0 ? 0 : Math.max(0, PAD + Math.floor(pos / columns) * rowHeight - (viewHeight - rowHeight) / 2);
    scrollTop = gridEl.scrollTop;
  }

  function updateStageLimit(limit) {
    if (limit === stageLimit) return;
    stageLimit = limit;
    if (spive.commands.getCommand('catalog.setStageLimit')) {
      spive.commands.executeCommand('catalog.setStageLimit', limit);
    }
  }

  $effect(() => {
    if (open && dialogEl && !dialogEl.open) {
      dialogEl.showModal();
      gridEl?.focus({ preventScroll: true });
      tick().then(scrollToSelected);
    } else if (!open && dialogEl?.open) {
      dialogEl.close();
      updateStageLimit(0);
    }
  });

  $effect(() => {
    sceneIndices;
    if (open) schedulePrefetch();
  });

  function schedulePrefetch() {
    if (prefetchScheduled) return;
    prefetchScheduled = true;
    queueMicrotask(() => {
      prefetchScheduled = false;
      updatePrefetch();
    });
  }

  function updatePrefetch() {
    if (!open) return;
    updateStageLimit(visibleScenes.size);
    const ordered = sceneIndices.map(i => scenes[i]);
    let first = -1;
    let last = -1;
    ordered.forEach((scene, pos) => {
      if (!visibleScenes.has(scene)) return;
      if (first === -1) first = pos;
      last = pos;
    });
    if (last === -1) return;
    const ahead = ordered.slice(last + 1);
    const behind = ordered.slice(0, first).reverse();
    thumbnailManager.prefetch(dirName, [...ahead, ...behind]);
  }

  function handleClose() {
    open = false;
    thumbnailManager.cancelAll();
    updateStageLimit(0);
  }

  function handleDialogClick(e) {
    if (e.target === dialogEl) handleClose();
  }

  function handleSelect(index) {
    handleClose();
    if (index !== model.directories.selectedScene) onSelect(index);
  }

</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialogEl} onclose={handleClose} closedby="any" onclick={handleDialogClick}>
  <div class="grid-header">
    <div class="filter-wrapper">
      <input
        type="text"
        placeholder={t('sceneFilter')}
        autocomplete="off"
        bind:value={sceneFilter.text}
        onkeydown={(e) => e.key === 'Enter' && sceneFilter.commit()}
      />
      {#if sceneFilter.text}
        <!-- svelte-ignore a11y_consider_explicit_label -->
        <button class="filter-clear-btn" onclick={() => sceneFilter.clear()}>
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
            <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
          </svg>
        </button>
      {/if}
    </div>
    {#each sceneFilterViews as view (view.id)}
      <view.component />
    {/each}
    <span class="scene-count">{sceneIndices.length} / {scenes.length}</span>
    <!-- svelte-ignore a11y_consider_explicit_label -->
    <button class="close-btn" onclick={handleClose}>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
        <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
      </svg>
    </button>
  </div>

  <div class="thumbnail-grid" bind:this={gridEl} tabindex="-1" {@attach fromAction(scrollAssist)} onscroll={() => (scrollTop = gridEl.scrollTop)}>
    <div class="thumbnail-grid-spacer" style:height="{totalHeight}px">
    <div class="thumbnail-grid-inner" style:transform="translateY({startRow * rowHeight}px)" style:grid-template-columns="repeat({columns}, minmax(0, 1fr))" style:grid-auto-rows="{itemHeight}px">
    {#if open}
      {#each renderedIndices as i (dirName + '::' + sceneKey(scenes[i]))}
        {const scene = $derived(scenes[i])}
        {const name = $derived(scene.name.replace(/^​/, ''))}
        {const url = $derived(thumbnailManager.getThumbnail(dirName, scene))}
        {const icon = $derived(sceneIconPath(scene))}
        <button
          class={['thumbnail-item', { selected: i === model.directories.selectedScene }]}
          title={name}
          onclick={() => handleSelect(i)}
        >
          <div class="thumbnail-image">
            {#if url}
              <img src={url} alt={name} draggable="false" />
            {:else if !thumbnailManager.hasThumbnail(dirName, scene)}
              <div class="thumbnail-spinner"></div>
            {/if}
          </div>
          <span class="thumbnail-name">
            {#if icon}<svg class="thumbnail-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={icon} /></svg>{/if}{name.split('/').filter(Boolean).pop()}
          </span>
        </button>
      {/each}
    {/if}
    </div>
    </div>
  </div>
</dialog>

<style>
  dialog {
    background: var(--sidebar-color);
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    border: var(--border-color);
    border-radius: 10px;
    padding: 0;
    width: min(90vw, 1100px);
    height: min(85vh, 900px);
    box-shadow: 0 0 15px rgba(0, 0, 0, 0.5);
    user-select: none;
    overflow: hidden;
  }

  dialog[open] {
    display: flex;
    flex-direction: column;
  }

  dialog::backdrop {
    background-color: rgba(0, 0, 0, 0.4);
  }

  .grid-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px;
    border-bottom: 1px solid #999;
  }

  .filter-wrapper {
    position: relative;
    flex: 1;
  }

  .filter-wrapper input {
    text-indent: 6px;
    border-radius: 6px;
    height: 30px;
    width: 100%;
    outline: none;
    color: var(--text-color);
    border: var(--border-color);
    font-size: 15px;
    background-color: var(--sidebar-color);
    box-sizing: border-box;
    padding-right: 30px;
  }

  .filter-clear-btn,
  .close-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: #ccc;
    cursor: pointer;
    outline: none;
    transition: background-color 0.2s, color 0.2s;
  }

  .filter-clear-btn {
    position: absolute;
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
    width: 20px;
    height: 20px;
  }

  .close-btn {
    width: 30px;
    height: 30px;
    min-width: 30px;
  }

  .filter-clear-btn:hover,
  .close-btn:hover {
    background-color: #555;
    color: #fff;
  }

  .filter-clear-btn svg {
    width: 14px;
    height: 14px;
  }

  .close-btn svg {
    width: 20px;
    height: 20px;
  }

  .scene-count {
    font-size: 13px;
    color: #ccc;
    white-space: nowrap;
  }

  .thumbnail-grid {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-anchor: none;
    padding-left: 12px;
    outline: none;
  }

  .thumbnail-grid-spacer {
    position: relative;
  }

  .thumbnail-grid-inner {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    box-sizing: border-box;
    display: grid;
    gap: 10px;
    padding: 10px;
    outline: none;
  }

  .thumbnail-item {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 6px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    cursor: pointer;
    outline: none;
    min-width: 0;
    transition: background-color 0.15s, border-color 0.15s;
  }

  .thumbnail-item:hover {
    background-color: #fff1;
    border-color: #999;
  }

  .thumbnail-item.selected {
    background-color: #fff2;
    border-color: #fff;
  }

  .thumbnail-image {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    aspect-ratio: 1;
    border-radius: 4px;
    background-color: #0004;
    overflow: hidden;
  }

  .thumbnail-image img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .thumbnail-spinner {
    width: 24px;
    height: 24px;
    border: 3px solid #eee;
    border-top: 3px solid #888;
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }

  .thumbnail-name {
    flex: none;
    height: 18px;
    line-height: 18px;
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: center;
  }

  .thumbnail-icon {
    width: 13px;
    height: 13px;
    margin-right: 4px;
    vertical-align: -2px;
    fill: currentColor;
    filter: drop-shadow(0 0 1px #000);
  }
</style>
