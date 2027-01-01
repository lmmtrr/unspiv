<script>
  import { exportQueue } from '../../workbench/services/exportQueue.svelte.js';
  import { t } from '../../workbench/services/i18n.svelte.js';
  import { openExportDirectory } from '../../workbench/services/files.js';
  import ProgressBox from '../../workbench/parts/ProgressBox.svelte';

  function handleCancel(id) {
    const item = exportQueue.items.find(i => i.id === id);
    if (!item) return;
    if (item.status === 'processing' && item.worker) {
      item.worker.postMessage({ type: 'CANCEL', id });
      item.worker.terminate();
    }
    if (item.status === 'processing') item.onCancel?.();
    exportQueue.updateStatus(id, 'cancelled');
  }

  const LOCKED_EVENTS = ['keydown', 'keyup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel', 'pointerdown', 'pointerup', 'touchstart', 'dragover', 'drop'];
  $effect(() => {
    if (exportQueue.lockCount <= 0) return;
    const block = (e) => {
      if (e.target instanceof Element && e.target.closest('.export-queue')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    for (const type of LOCKED_EVENTS) window.addEventListener(type, block, { capture: true, passive: false });
    return () => {
      for (const type of LOCKED_EVENTS) window.removeEventListener(type, block, { capture: true });
    };
  });

  function handleRemove(id) {
    handleCancel(id);
    exportQueue.remove(id);
  }
</script>

{#if exportQueue.lockCount > 0}
  <div class="export-lock" aria-hidden="true"></div>
{/if}

{#if exportQueue.items.length > 0}
  <div class="export-queue" role="region" aria-label="Export Queue">
    {#each exportQueue.items as item (item.id)}
      {#if item.status === 'processing'}
        <ProgressBox label="{item.name} ({item.type})" ratio={item.progress / 100} closeTitle={t('loadProgressCancel')} onclose={() => handleRemove(item.id)} />
      {:else}
        <ProgressBox label="{item.name} ({item.type})" status={item.status === 'completed' ? '' : t(item.status)} failed={item.status === 'error'} onopen={item.status === 'completed' && !item.noFiles ? () => openExportDirectory() : null} closeTitle={t('close')} onclose={item.status === 'completed' ? null : () => handleRemove(item.id)} />
      {/if}
    {/each}
  </div>
{/if}

<style>
  .export-lock {
    position: fixed;
    inset: 0;
    z-index: 3999;
    background: rgba(0, 0, 0, 0.35);
    cursor: wait;
  }

  .export-queue {
    position: fixed;
    top: 20px;
    right: 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    z-index: 4000;
  }
</style>
