<script lang="ts">
  import { spive } from '../../workbench/api.js';
  import { SCENE_KINDS, iconPathOf, sceneKind } from '../../base/sceneIcons.js';
  import { setHiddenCategories, showCategory } from './categories';
  import { catalogState } from './state.svelte';
  import { UNCHANGED_CATEGORY } from '../../base/utils.js';

  const { model, i18n } = spive;
  const t = i18n.t;

  const counts = $derived.by(() => {
    const scenes = model.directories.files?.[model.directories.selectedDir] || [];
    const c: Record<string, number> = {};
    for (const s of scenes) {
      const kind = sceneKind(s);
      if (kind) c[kind] = (c[kind] ?? 0) + 1;
    }
    return c;
  });
  const present = $derived(SCENE_KINDS.filter((c) => counts[c]));
  const diffCount = $derived.by(() => {
    void catalogState.diffVersion;
    const scenes = model.directories.files?.[model.directories.selectedDir] || [];
    return scenes.filter((s) => s.diffStatus).length;
  });
  const diffCompared = $derived.by(() => {
    void catalogState.diffVersion;
    const scenes = model.directories.files?.[model.directories.selectedDir] || [];
    return scenes.some((s) => s.diffStatus !== undefined);
  });
  const onlyChanged = $derived(model.directories.hiddenCategories.includes(UNCHANGED_CATEGORY));

  function toggleChanged() {
    const hidden: string[] = model.directories.hiddenCategories;
    setHiddenCategories(onlyChanged ? hidden.filter((c) => c !== UNCHANGED_CATEGORY) : [...hidden, UNCHANGED_CATEGORY]);
  }

  function select(category: string) {
    const others = present.filter((c) => c !== category);
    showCategory(onlyChanged ? [...others, UNCHANGED_CATEGORY] : others);
  }
</script>

{#if present.length > 1 || diffCompared}
  <div class="category-filter">
    {#if diffCompared}
      <button class={{ off: !onlyChanged }} onclick={toggleChanged} title={t('catalogDiffToggle')}>
        {t('catalogDiffChip')} <span class="count">{diffCount}</span>
      </button>
    {/if}
    {#each present as category (category)}
      <button
        class={{ off: model.directories.hiddenCategories.includes(category) }}
        onclick={() => select(category)}
        title={t(`catalogCategory_${category}`)}
      >
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={iconPathOf(category)} /></svg>
        <span class="count">{counts[category]}</span>
      </button>
    {/each}
  </div>
{/if}

<style>
  .category-filter {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 4px 0;
  }

  button {
    border-radius: 12px;
    padding: 2px 8px;
    font-size: var(--ui-font-size);
    color: var(--text-color);
    background-color: var(--sidebar-color);
    border: var(--border-color);
    cursor: pointer;
    white-space: nowrap;
  }

  button:hover {
    background-color: #555;
    color: #fff;
  }

  button.off {
    opacity: 0.45;
    text-decoration: line-through;
  }

  .icon {
    width: 13px;
    height: 13px;
    margin-right: 3px;
    vertical-align: -2px;
    fill: currentColor;
    filter: drop-shadow(0 0 1px #000);
  }

  .count {
    opacity: 0.7;
    font-variant-numeric: tabular-nums;
  }
</style>
