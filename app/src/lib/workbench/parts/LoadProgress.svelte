<script>
  import { t } from '../services/i18n.svelte.js';
  import { loadProgress } from '../services/loadProgress.svelte.js';
  import { cancelFolderLoad, folderLoad } from '../services/folderLoad.svelte.js';
  import ProgressBox from './ProgressBox.svelte';
</script>

<div id="load-progress">
  {#key folderLoad.job}
    {#if folderLoad.job}
      <div class="layer" inert={!!loadProgress.owner}>
        <ProgressBox label={t('loadProgressFolder')} ratio={folderLoad.ratio} delayed closeTitle={t('loadProgressCancel')} onclose={cancelFolderLoad} />
      </div>
    {/if}
  {/key}
  {#key loadProgress.owner}
    {#if loadProgress.owner}
      <div class="layer front">
        <ProgressBox label={t(loadProgress.label)} ratio={loadProgress.ratio} opaque={!!folderLoad.job} />
      </div>
    {/if}
  {/key}
</div>

<style>
  #load-progress {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    display: grid;
    z-index: 3000;
    pointer-events: none;
  }

  .layer {
    display: grid;
    grid-area: 1 / 1;
  }

  .front {
    z-index: 1;
  }
</style>
