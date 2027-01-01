<script>
  import { onMount } from 'svelte';
  import { viewRegistry } from './contrib/viewRegistry.svelte.js';
  import { installKeybindingService } from '../platform/keybinding/keybindingService.js';
  import Notifications from './parts/Notifications.svelte';
  import ProcessingOverlay from './parts/ProcessingOverlay.svelte';
  import BackgroundProgress from './parts/BackgroundProgress.svelte';
  import LoadProgress from './parts/LoadProgress.svelte';

  const mainViews = $derived(viewRegistry.getViews('workbench.main'));
  const overlayViews = $derived(viewRegistry.getViews('workbench.overlay'));

  onMount(() => {
    const keybindings = installKeybindingService(window);
    return () => keybindings.dispose();
  });
</script>

<ProcessingOverlay />

{#each mainViews as view (view.id)}
  <view.component />
{/each}

{#each overlayViews as view (view.id)}
  <view.component />
{/each}

<BackgroundProgress />

<LoadProgress />

<Notifications />
