<script>
  import SceneThumbnailGrid from './SceneThumbnailGrid.svelte';
  import { sceneGridState } from './state.svelte.js';

  $effect(() => {
    sceneGridState.onOpenChange?.(sceneGridState.open);
  });
</script>

<SceneThumbnailGrid bind:open={sceneGridState.open} />
