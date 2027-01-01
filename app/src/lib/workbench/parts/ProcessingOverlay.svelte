<script>
  import { modelService } from '../services/model.svelte.js';
  import { loadProgress } from '../services/loadProgress.svelte.js';
</script>

{#if modelService.processing}
  <div id="spinner-backdrop">
    {#if !loadProgress.owner}
      <div id="spinner"></div>
    {/if}
  </div>
{/if}

<style>
  #spinner-backdrop {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background-color: rgba(0, 0, 0, 0.4);
    backdrop-filter: blur(3px);
    z-index: 2999;
  }

  #spinner {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 80px;
    height: 80px;
    border: 8px solid #eee;
    border-top: 8px solid #888;
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }
</style>
