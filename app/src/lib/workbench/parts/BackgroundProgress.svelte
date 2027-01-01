<script>
  import { t } from '../services/i18n.svelte.js';
  import { backgroundLoad } from '../services/backgroundLoad.svelte.js';
  import ProgressBox from './ProgressBox.svelte';
</script>

<div id="background-progress">
  {#each backgroundLoad.tasks as task (task.id)}
    <ProgressBox label={t(task.label)} ratio={task.ratio} />
  {/each}
</div>

<style>
  #background-progress {
    position: fixed;
    top: 20px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 10px;
    z-index: 90;
    pointer-events: none;
  }
</style>
