<script>
  import { fromAction } from 'svelte/attachments';
  import { onMount } from 'svelte';
  import { spive } from '../../workbench/api.js';
  import { createTransformAction } from './transformInput.js';
  import { applySavedBackground } from './background.js';
  import AimOverlay from './AimOverlay.svelte';
  import PickOverlay from './PickOverlay.svelte';

  const { model, view } = spive;
  const transformAction = createTransformAction(spive);

  let canvasContainer = $state();

  onMount(() => {
    model.setCanvasHost(canvasContainer);
    applySavedBackground();
  });

  $effect(() => {
    const renderer = model.renderer;
    if (renderer && model.initialized) {
      renderer.applyTransform(
        view.transform.scale,
        view.transform.moveX,
        view.transform.moveY,
        view.transform.rotate,
        view.transform.orbitX,
        view.transform.orbitY
      );
    }
  });

  function handleResize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    view.viewport = { width: w, height: h };
    const renderer = model.renderer;
    if (renderer && model.initialized) {
      renderer.resize(w, h);
      renderer.applyTransform(
        view.transform.scale,
        view.transform.moveX,
        view.transform.moveY,
        view.transform.rotate,
        view.transform.orbitX,
        view.transform.orbitY
      );
    }
  }
</script>

<svelte:window onresize={handleResize} />

<div {@attach fromAction(transformAction)}>
  <div id="canvasContainer" bind:this={canvasContainer}></div>
  <AimOverlay />
  <PickOverlay />
</div>

<style>
  #canvasContainer {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    z-index: 0;
  }

  #canvasContainer :global(canvas) {
    position: absolute;
    top: 0;
    left: 0;
  }
</style>
