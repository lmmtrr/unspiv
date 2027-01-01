<script>
  import { fromAction } from 'svelte/attachments';
  import { spive } from '../../workbench/api.js';
  import { fitOneLine } from '../../base/fitOneLine.js';

  const { model, config } = spive;

  const modes = [
    { value: 'auto', short: 'AUTO' },
    { value: 'pma', short: 'PMA' },
    { value: 'unpack', short: 'UNPACK' },
    { value: 'npm', short: 'NPM' },
  ];

  const visible = $derived.by(() => {
    void model.modelVersion;
    return model.renderer?.getPropertyCategories?.().includes('attachments') ?? false;
  });

  const current = $derived(config.get('model.alphaMode'));

  async function handleAlphaModeChange(value) {
    if (value === current) return;
    config.set('model.alphaMode', value);
    const renderer = model.renderer;
    if (renderer?.setAlphaMode) {
      await renderer.setAlphaMode(value);
      model.notifyPropertiesChanged();
      const animations = model.getAnimations();
      if (animations.length > 0) {
        const anim = model.selection.animation;
        const target = animations.some((a) => a.value === anim) ? anim : animations[0].value;
        model.setAnimation(target);
      }
    }
  }
</script>

{#if visible}
  <div id="pmaSelect" class="button-group" role="group" {@attach fromAction(fitOneLine, () => modes.length)}>
    {#each modes as mode (mode.value)}
      <button type="button" class={{ active: current === mode.value }} aria-pressed={current === mode.value}
              onclick={() => handleAlphaModeChange(mode.value)}>{mode.short}</button>
    {/each}
  </div>
{/if}
