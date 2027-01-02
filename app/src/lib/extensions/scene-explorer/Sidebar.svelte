<script>
  import { fromAction } from 'svelte/attachments';
  import { spive } from '../../workbench/api.js';
  import { viewRegistry } from '../../workbench/contrib/viewRegistry.svelte.js';
  import { filterSceneIndices, lastPathName } from '../../base/utils.js';
  import HoverSelect from '../../base/HoverSelect.svelte';
  import { scrollAssist } from '../../base/scrollAssist.js';
  import { layoutTree } from '../../base/treeLayout.js';
  import { fitOneLine } from '../../base/fitOneLine.js';
  import { deferredFilter } from '../../base/deferredFilter.svelte.js';
  import { sceneIconPath } from '../../base/sceneIcons.js';
  import { isOverSidebar, sidebarWidthPx } from '../../base/sidebarWidth.js';

  const { model, commands, config, i18n } = spive;
  const t = i18n.t;

  let propertyQuery = $state('');
  const scenes = $derived(model.directories.files?.[model.directories.selectedDir] || []);
  const sceneFilter = deferredFilter(() => model.directories.sceneFilter, (v) => (model.directories.sceneFilter = v), () => scenes.length);
  const propertyFilter = deferredFilter(() => propertyQuery, (v) => (propertyQuery = v), () => propertyItems.length);
  const optionCache = new WeakMap();
  const sceneOption = (i) => {
    let options = optionCache.get(scenes);
    if (!options) optionCache.set(scenes, (options = []));
    return (options[i] ??= { value: String(i), label: scenes[i].name.replace(/^​/, ''), icon: sceneIconPath(scenes[i]) });
  };
  const sceneOptions = $derived(filterSceneIndices(scenes, model.directories.sceneFilter, model.directories.hiddenCategories).map(sceneOption));
  const currentScene = $derived(scenes[model.directories.selectedScene] ? sceneOption(model.directories.selectedScene) : undefined);
  let hovered = $state(false);
  const pinned = $derived(config.get('explorer.sidebarPinned'));
  const truncated = $derived(config.get('explorer.truncateLists'));
  const pinnedList = $derived(config.get('explorer.pinnedList'));
  const pinList = (id) => config.set('explorer.pinnedList', id);
  const sidebarVisible = $derived(hovered || pinned);
  let propertyItems = $state([]);
  let propertyScrollEl;
  let checkboxDragging = false;
  let checkboxState = false;
  let resetDragging = false;
  let sliderDrag = null;
  const SLIDER_THUMB_WIDTH = 12;
  const SLIDER_EDGE_SNAP = 8;
  const PATH_CATEGORIES = ['skins', 'attachments'];
  const DEEP_INDENT = 10;
  const DEEP_INDENT_LEVELS = 12;
  let expanded = $state({});

  const topViews = $derived(viewRegistry.getViews('sidebar.top'));
  const extraViews = $derived(viewRegistry.getViews('sidebar.extra'));
  const sceneFilterViews = $derived(viewRegistry.getViews('sceneFilter.extra'));

  const animations = $derived.by(() => {
    void model.modelVersion;
    void model.propertiesVersion;
    return model.getAnimations();
  });
  const animationOptions = $derived(animations.map((anim) => ({ value: anim.value, label: anim.name })));
  const animationValue = $derived(model.selection.animation === '' ? model.selection.lastAnimation : model.selection.animation);

  let variantPicks = $state(0);
  const variantOptions = $derived((scenes[model.directories.selectedScene]?.catalogEntry?.variants ?? []).map((label, i) => ({ value: String(i), label })));
  const variantValue = $derived.by(() => {
    void variantPicks;
    const scene = scenes[model.directories.selectedScene];
    return String(scene?.variant ?? scene?.catalogEntry?.variant ?? 0);
  });

  function setVariant(value) {
    scenes[model.directories.selectedScene].variant = Number(value);
    variantPicks++;
    model.reload();
  }

  const sceneCompanions = $derived.by(() => {
    if (scenes[model.directories.selectedScene]?.catalogEntry?.subAsset) return [];
    const animation = { options: animationOptions, value: animationValue, onchange: (v) => model.setAnimation(v) };
    if (variantOptions.length < 2) return [animation];
    return [{ options: variantOptions, value: variantValue, onchange: setVariant }, animation];
  });

  const expressions = $derived.by(() => {
    void model.modelVersion;
    void model.propertiesVersion;
    return model.getExpressions();
  });

  const propertyCategories = $derived.by(() => {
    void model.modelVersion;
    void model.propertiesVersion;
    return model.renderer?.getPropertyCategories?.() ?? [];
  });

  $effect(() => {
    void model.modelVersion;
    void model.propertiesVersion;
    const category = model.propertyCategory;
    propertyItems = model.renderer?.getPropertyItems?.(category) ?? [];
  });

  $effect(() => {
    void model.modelVersion;
    expanded = {};
  });

  const isTree = $derived(propertyItems.some((item) => item.depth !== undefined));
  const isDeepTree = $derived(propertyItems.some((item) => item.depth > 1));
  const matchingIndices = $derived.by(() => {
    const needle = propertyQuery.toLowerCase();
    if (!needle) return null;
    const set = new Set();
    for (const item of propertyItems) {
      if ((item.displayName || item.name).toLowerCase().includes(needle)) set.add(item.index);
    }
    return set;
  });
  const openKey = (index) => `${model.propertyCategory}:${index}`;
  const tree = $derived(layoutTree(propertyItems, (index) => !!expanded[openKey(index)], matchingIndices));

  function labelOf(item) {
    const label = item.displayName || item.name;
    return truncated && PATH_CATEGORIES.includes(model.propertyCategory) ? lastPathName(label) : label;
  }

  function indentOf(item) {
    const depth = item.depth ?? 0;
    return isDeepTree ? Math.min(depth, DEEP_INDENT_LEVELS) * DEEP_INDENT : depth * 24;
  }

  $effect(() => {
    const renderer = model.renderer;
    const category = model.propertyCategory;
    if (!sidebarVisible || typeof renderer?.getPropertyValues !== 'function') return;
    let frame = 0;
    const sync = () => {
      const values = renderer.getPropertyValues(category);
      if (values) {
        for (const item of propertyItems) {
          if (item.type !== 'range') continue;
          const value = values[item.index];
          if (typeof value !== 'number') continue;
          const step = Number(item.step) || 0;
          if (Math.abs(value - item.value) > step / 2) item.value = value;
        }
      }
      frame = requestAnimationFrame(sync);
    };
    frame = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(frame);
  });

  function toggleExpanded(index) {
    const value = !expanded[openKey(index)];
    const next = { ...expanded, [openKey(index)]: value };
    for (let only = index; value && only !== undefined; ) {
      const children = propertyItems.filter((item) => item.parent === only);
      only = children.length === 1 && children[0].hasChildren ? children[0].index : undefined;
      if (only !== undefined) next[openKey(only)] = true;
    }
    expanded = next;
  }

  $effect(() => {
    const SIDEBAR_WIDTH = sidebarWidthPx();
    const onMove = (e) => {
      if (e.buttons) return;
      hovered = isOverSidebar(e, SIDEBAR_WIDTH);
    };
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  });

  function handlePropertyCategoryChange(value) {
    model.propertyCategory = value;
    if (propertyScrollEl) propertyScrollEl.scrollTop = 0;
  }

  function handleResetOverrides() {
    commands.executeCommand('explorer.resetOverrides');
  }

  function handlePropertyInput(e) {
    const target = e.target;
    const name = target.dataset.name;
    const index = Number(target.dataset.oldIndex);
    const renderer = model.renderer;
    if (target.tagName === 'SELECT') {
      renderer?.updatePropertyItem(model.propertyCategory, name, index, Number(target.value));
      propertyItems = renderer?.getPropertyItems?.(model.propertyCategory) ?? [];
      if (model.playback.paused) renderer?.render();
    } else if (target.type === 'range') {
      renderer?.updatePropertyItem(model.propertyCategory, name, index, Number(target.value));
      if (model.playback.paused) {
        renderer?.render();
      }
      const item = propertyItems.find((i) => i.index === index);
      if (item) {
        item.value = Number(target.value);
        item.overridden = true;
      }
    } else if (target.type === 'checkbox') {
      if (model.propertyCategory === 'skins') {
        const item = propertyItems.find((i) => i.index === index);
        if (item) {
          item.checked = target.checked;
        }
        handleSkinChange();
      } else {
        renderer?.updatePropertyItem(model.propertyCategory, name, index, target.checked);
        propertyItems = renderer?.getPropertyItems?.(model.propertyCategory) ?? [];
      }
      if (model.playback.paused) {
        renderer?.render();
      }
    }
  }

  function handleSkinChange() {
    const names = propertyItems.filter((item) => item.checked).map((item) => item.name);
    model.renderer?.applySkins?.(names);
  }

  function getCheckboxFromEvent(e) {
    if (e.target.tagName === 'INPUT' && e.target.type === 'checkbox') return e.target;
    return e.target.closest?.('.item')?.querySelector('input[type="checkbox"]');
  }

  function getRangeFromRow(e) {
    if (e.target.tagName === 'INPUT' && e.target.type === 'range') return null;
    return e.target.closest?.('.item')?.querySelector('input[type="range"]') ?? null;
  }

  function resetRange(rangeInput) {
    const renderer = model.renderer;
    if (typeof renderer?.resetPropertyItem !== 'function') return;
    const index = Number(rangeInput.dataset.oldIndex);
    const value = renderer.resetPropertyItem(model.propertyCategory, rangeInput.dataset.name, index);
    if (!Number.isFinite(value)) return;
    rangeInput.value = String(value);
    const item = propertyItems.find((i) => i.index === index);
    if (item) {
      item.value = value;
      item.overridden = false;
    }
    if (model.playback.paused) renderer.render();
  }

  function getVisibleRows() {
    if (!propertyScrollEl) return [];
    return Array.from(propertyScrollEl.querySelectorAll('.item')).filter((el) => el.style.display !== 'none');
  }

  function getRowIndexAt(rows, clientY) {
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i].getBoundingClientRect();
      if (clientY >= rect.top && clientY < rect.bottom) return i;
    }
    return -1;
  }

  function getRowRange(row) {
    return row?.querySelector('input[type="range"]') ?? null;
  }

  function setRangeFromPointer(rangeInput, clientX) {
    if (!rangeInput) return;
    const rect = rangeInput.getBoundingClientRect();
    const inset = SLIDER_THUMB_WIDTH / 2 + SLIDER_EDGE_SNAP;
    const span = rect.width - inset * 2;
    const ratio = span > 0 ? Math.min(1, Math.max(0, (clientX - rect.left - inset) / span)) : 0;
    const min = Number(rangeInput.min);
    const max = Number(rangeInput.max);
    const previous = rangeInput.value;
    rangeInput.value = String(min + (max - min) * ratio);
    if (rangeInput.value !== previous) {
      rangeInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function handlePropertyMouseDown(e) {
    if (e.button !== 0) return;
    if (e.target.closest?.('.tree-toggle')) return;
    if (e.target.tagName === 'INPUT' && e.target.type === 'range') {
      e.preventDefault();
      e.target.focus({ preventScroll: true });
      const rows = getVisibleRows();
      sliderDrag = { rows, last: rows.indexOf(e.target.closest('.item')) };
      setRangeFromPointer(e.target, e.clientX);
      return;
    }
    const cb = getCheckboxFromEvent(e);
    if (cb) {
      checkboxDragging = true;
      checkboxState = !cb.checked;
      if (cb.checked !== checkboxState) {
        cb.checked = checkboxState;
        cb.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    const rangeInput = getRangeFromRow(e);
    if (rangeInput) {
      e.preventDefault();
      resetDragging = true;
      resetRange(rangeInput);
    }
  }

  function handlePropertyMouseOver(e) {
    if (checkboxDragging) {
      const cb = getCheckboxFromEvent(e);
      if (cb && cb.checked !== checkboxState) {
        cb.checked = checkboxState;
        cb.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    if (resetDragging) {
      const rangeInput = getRangeFromRow(e);
      if (rangeInput) resetRange(rangeInput);
    }
  }

  function handlePropertyClick(e) {
    if (e.target.closest?.('.tree-toggle')) return;
    const cb = getCheckboxFromEvent(e);
    if (cb) {
      if (e.detail !== 0) e.preventDefault();
      return;
    }
    if (getRangeFromRow(e)) {
      e.preventDefault();
    }
  }

  function handleGlobalMouseMove(e) {
    if (!sliderDrag) return;
    const { rows } = sliderDrag;
    const current = getRowIndexAt(rows, e.clientY);
    if (current === -1 || sliderDrag.last === -1 || current === sliderDrag.last) {
      const index = current === -1 ? sliderDrag.last : current;
      setRangeFromPointer(getRowRange(rows[index]), e.clientX);
      if (current !== -1) sliderDrag.last = current;
      return;
    }
    const step = current > sliderDrag.last ? 1 : -1;
    for (let i = sliderDrag.last + step; ; i += step) {
      setRangeFromPointer(getRowRange(rows[i]), e.clientX);
      if (i === current) break;
    }
    sliderDrag.last = current;
  }

  function handleGlobalMouseUp() {
    checkboxDragging = false;
    resetDragging = false;
    sliderDrag = null;
  }

  $effect(() => {
    window.addEventListener('mousemove', handleGlobalMouseMove);
    window.addEventListener('mouseup', handleGlobalMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleGlobalMouseMove);
      window.removeEventListener('mouseup', handleGlobalMouseUp);
    };
  });

  function matchesFilter(item) {
    return !propertyQuery || (item.displayName || item.name).toLowerCase().includes(propertyQuery.toLowerCase());
  }
</script>

<div id="sidebar" class={{ hidden: !sidebarVisible, passive: !hovered }}>
  {#each topViews as view (view.id)}
    <view.component />
  {/each}

  {#each sceneFilterViews as view (view.id)}
    <view.component />
  {/each}

  <div class="filter-wrapper">
    <input
      type="text"
      id="sceneFilterBox"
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

  <div class="scene-header">
    <HoverSelect id="sceneSelector" value={String(model.directories.selectedScene)}
                 options={sceneOptions}
                 current={currentScene}
                 onchange={(v) => model.selectScene(Number(v))}
                 companions={sceneCompanions}
                 {truncated} {pinned} pinnedOpen={pinnedList === 'sceneSelector'} onpinopen={() => pinList('sceneSelector')} />
    <button id="sceneGridBtn" onclick={() => commands.executeCommand('sceneGrid.open')} title={t('sceneThumbnails')} disabled={scenes.length === 0}>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
        <path d="M4 11h5V5H4v6zm0 7h5v-6H4v6zm6 0h5v-6h-5v6zm6 0h5v-6h-5v6zm-6-7h5V5h-5v6zm6-6v6h5V5h-5z"/>
      </svg>
    </button>
    <button id="resetAnimationBtn" class={{ active: model.hasSetupPose && model.selection.animation === '' }} disabled={!model.hasSetupPose} onclick={() => model.toggleSetupPose()} title={t('resetAnimation')}>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
        <path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 11H7v-2h10v2z"/>
      </svg>
    </button>
  </div>

  {#if expressions}
    <HoverSelect id="expressionSelector" value={model.selection.expression}
                 options={expressions.map((expr) => ({ value: expr.value, label: expr.name }))}
                 onchange={(v) => model.setExpression(v)}
                 {truncated} {pinned} pinnedOpen={pinnedList === 'expressionSelector'} onpinopen={() => pinList('expressionSelector')} />
  {/if}

  {#each extraViews as view (view.id)}
    <view.component />
  {/each}

  {#if propertyCategories.length > 0}
    <div id="propertySelector" class="button-group" role="group" {@attach fromAction(fitOneLine, () => propertyCategories.map((cat) => t(cat)).join('|'))}>
      {#each propertyCategories as cat (cat)}
        <button type="button" class={{ active: model.propertyCategory === cat }} aria-pressed={model.propertyCategory === cat}
                onclick={() => handlePropertyCategoryChange(cat)}>{t(cat)}</button>
      {/each}
    </div>
  {/if}

  <div class="property-filter-row">
    <input
      type="text"
      id="filterBox"
      placeholder={t('propertyFilter')}
      autocomplete="off"
      bind:value={propertyFilter.text}
      onkeydown={(e) => e.key === 'Enter' && propertyFilter.commit()}
    />
    {#if propertyCategories.length > 0}
      <button id="resetOverridesBtn" onclick={handleResetOverrides} title={t('resetState')}>
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
          <path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
        </svg>
      </button>
    {/if}
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_mouse_events_have_key_events -->
  <div id="property" class={{ truncated }} bind:this={propertyScrollEl} {@attach fromAction(scrollAssist)}
    oninput={handlePropertyInput}
    onmousedown={handlePropertyMouseDown}
    onmouseover={handlePropertyMouseOver}
    onclick={handlePropertyClick}
  >
    {#if model.propertyCategory === 'skins'}
      <div id="skin-panel">
        {#each propertyItems as item (item.name + '_' + item.index)}
          <div class="item" style:display={matchesFilter(item) ? 'flex' : 'none'}>
            <label>
              <span class="label-text">{labelOf(item)}</span>
              <input type="checkbox" data-name={item.name} data-old-index={item.index} checked={item.checked}>
            </label>
          </div>
        {/each}
      </div>
    {:else if isTree}
      {#snippet treeItem(item)}
        {const isOpen = $derived(tree.open.has(item.index))}
        {const isHead = $derived(item.depth === 0 || item.depth === undefined)}
        <div class={['item', { 'tree-head': isHead, open: item.hasChildren && isOpen }]} style:padding-left={`${indentOf(item)}px`}>
          {#if isHead || isDeepTree}
            <button type="button" class={['tree-toggle', { open: isOpen }]}
                    style:visibility={item.hasChildren ? 'inherit' : 'hidden'}
                    tabindex="-1" aria-label="toggle" onclick={() => toggleExpanded(item.index)}>
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
            </button>
          {/if}
          <label>
            <span class="label-text">{labelOf(item)}</span>
            <input type="checkbox" data-name={item.name} data-old-index={item.index} checked={item.checked} bind:indeterminate={item.indeterminate}>
          </label>
        </div>
      {/snippet}
      {#each tree.groups as group (group.head.name + '_' + group.head.index)}
        <div class="tree-group">
          {@render treeItem(group.head)}
          {#each group.children as item (item.name + '_' + item.index)}
            {@render treeItem(item)}
          {/each}
        </div>
      {/each}
    {:else}
      {#each propertyItems as item (item.name + '_' + item.index)}
        <div class={['item', { overridden: item.overridden }]} style:display={matchesFilter(item) ? 'flex' : 'none'}>
          {#if item.type === 'range'}
            <label><span class="label-text">{labelOf(item)}</span><input type="range" data-name={item.name} data-old-index={item.index} max={item.max} min={item.min} step={item.step} value={item.value}></label>
          {:else if item.type === 'select'}
            <label><span class="label-text">{labelOf(item)}</span><select data-name={item.name} data-old-index={item.index} value={item.value}>
              {#each item.options as option, value (value)}
                <option {value}>{option}</option>
              {/each}
            </select></label>
          {:else}
            <label>
              <span class="label-text">{labelOf(item)}</span>
              <input type="checkbox" data-name={item.name} data-old-index={item.index} checked={item.checked}>
            </label>
          {/if}
        </div>
      {/each}
    {/if}
  </div>

  <div class="footer-row" data-select-keep>
    <button id="settingsBtn" onclick={() => commands.executeCommand('settings.open')} title={t('settings')}>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
        <path d="M19.43 12.98c.04-.32.07-.64.07-.98s-.03-.66-.07-.98l2.11-1.65c.19-.15.24-.42.12-.64l-2-3.46c-.09-.16-.26-.25-.44-.25c-.06 0-.12.01-.17.03l-2.49 1c-.52-.4-1.08-.73-1.69-.98l-.38-2.65C14.46 2.18 14.25 2 14 2h-4c-.25 0-.46.18-.49.42l-.38 2.65c-.61.25-1.17.59-1.69.98l-2.49-1c-.06-.02-.12-.03-.18-.03c-.17 0-.34.09-.43.25l-2 3.46c-.13.22-.07.49.12.64l2.11 1.65c-.04.32-.07.65-.07.98s.03.66.07.98l-2.11 1.65c-.19.15-.24.42-.12.64l2 3.46c.09.16.26.25.44.25c.06 0 .12-.01.17-.03l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l-.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1c.06.02.12.03.18.03c.17 0 .34-.09.43-.25l2-3.46c.12-.22.07-.49-.12-.64l-2.11-1.65zm-7.43 2.52c-1.93 0-3.5-1.57-3.5-3.5s1.57-3.5 3.5-3.5s3.5 1.57 3.5 3.5s-1.57 3.5-3.5 3.5z"/>
      </svg>
      <span>{t('settings')}</span>
    </button>
    <button id="truncateListsBtn" class={{ active: truncated }} aria-pressed={truncated} title={t('truncateLists')} aria-label={t('truncateLists')}
            onclick={() => commands.executeCommand('explorer.toggleTruncateLists')}>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
        <path d="M6 10c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm12 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/>
      </svg>
    </button>
    <button id="pinSidebarBtn" class={{ active: pinned }} aria-pressed={pinned} title={t('pinSidebar')} aria-label={t('pinSidebar')}
            onclick={() => commands.executeCommand('explorer.toggleSidebarPin')}>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
        <path d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z"/>
      </svg>
    </button>
  </div>
</div>
<style>
  #sidebar {
    position: fixed;
    top: 0;
    left: 0;
    height: 100vh;
    width: var(--sidebar-width);
    padding: 10px;
    z-index: 100;
    display: flex;
    flex-direction: column;
    gap: var(--sidebar-gap);
    font-size: var(--ui-font-size);
    --sidebar-gap: 6px;
    --sidebar-control-height: 28px;
  }

  #sidebar > :global(.button-group) {
    margin-block: -2px;
  }

  #sidebar > :global(.button-group button) {
    height: var(--sidebar-control-height);
    padding-block: 0;
  }

  #sidebar :global(.hover-select .current) {
    height: var(--sidebar-control-height);
    min-height: 0;
    padding-block: 0;
    line-height: calc(var(--sidebar-control-height) - 2px);
  }

  #sidebar > :global(.category-filter) {
    margin-block: -4px;
  }

  #sidebar::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 100%;
    background: var(--sidebar-color);
    z-index: -1;
  }

  #sidebar.hidden {
    visibility: hidden;
  }

  #sidebar.passive {
    pointer-events: none;
  }

  #filterBox,
  #sceneFilterBox {
    text-indent: 6px;
    border-radius: 6px;
    height: var(--sidebar-control-height);
    width: 100%;
    outline: none;
    color: var(--text-color);
    border: var(--border-color);
    font-size: var(--ui-font-size);
    background-color: var(--sidebar-color);
    box-sizing: border-box;
    padding-right: 30px;
  }

  .filter-wrapper {
    position: relative;
  }

  .scene-header {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .scene-header :global(.hover-select) {
    flex: 1;
    min-width: 0;
  }

  .filter-clear-btn {
    position: absolute;
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: #ccc;
    cursor: pointer;
    outline: none;
    transition: background-color 0.2s, color 0.2s;
  }

  .filter-clear-btn:hover {
    background-color: #555;
    color: #fff;
  }

  .filter-clear-btn svg {
    width: 14px;
    height: 14px;
  }

  #property {
    overflow-x: hidden;
    overflow-y: auto;
    padding-left: 18px;
    flex: 1;
    min-height: 0;
    width: max-content;
    min-width: 100%;
  }

  .item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    user-select: none;
    color: var(--text-color);
    text-shadow: var(--text-shadow);
  }

  .item.overridden {
    background-color: rgba(255, 255, 255, 0.2);
    border-radius: 4px;
  }

  .item label {
    display: flex;
    align-items: center;
    padding: 4px 0;
    width: 100%;
    white-space: nowrap;
  }

  .label-text {
    white-space: nowrap;
    flex: 1;
  }

  .item input[type="range"] {
    width: 80px;
    min-width: 80px;
    flex-shrink: 0;
    order: -1;
    align-self: stretch;
    height: auto;
    margin: -4px 0;
    padding: 0;
    -webkit-appearance: none;
    appearance: none;
    background: transparent;
    border: none;
    outline: none;
    cursor: pointer;
  }

  .item input[type="range"]::-webkit-slider-runnable-track {
    box-sizing: border-box;
    height: 8px;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid #666;
    border-radius: 4px;
  }

  .item input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 12px;
    height: 12px;
    margin-top: -3px;
    background: #bbb;
    border-radius: 50%;
    box-shadow: 0 0 3px rgba(0, 0, 0, 0.5);
  }

  .item label:has(input[type="range"]) .label-text {
    padding-left: 8px;
  }

  #property.truncated {
    width: auto;
    min-width: 0;
  }

  #property.truncated .item label {
    min-width: 0;
  }

  #property.truncated .label-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  #property.truncated input[type="checkbox"] {
    flex-shrink: 0;
  }

  .item select {
    min-width: 0;
    max-width: 60%;
    margin-left: 8px;
    text-overflow: ellipsis;
  }

  .tree-head.open {
    position: sticky;
    top: 0;
    z-index: 1;
    background-color: rgba(0, 0, 0, 0.6);
    backdrop-filter: blur(8px);
  }

  .tree-toggle {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: #ccc;
    cursor: pointer;
    outline: none;
    transition: transform 0.15s;
  }

  .tree-toggle:hover {
    background-color: rgba(255, 255, 255, 0.15);
    color: #fff;
  }

  .tree-toggle.open {
    transform: rotate(90deg);
  }

  .item input[type="checkbox"] {
    order: -1;
    margin-right: 8px;
  }

  .footer-row {
    display: flex;
    gap: 8px;
    margin-top: calc(10px - var(--sidebar-gap));
  }

  #settingsBtn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
    padding: 8px 16px;
    background-color: var(--sidebar-color);
    border: var(--border-color);
    border-radius: 6px;
    color: #ccc;
    text-shadow: var(--text-shadow);
    cursor: pointer;
    font-size: var(--ui-font-size);
    font-weight: 500;
    transition: background-color 0.2s, border-color 0.2s;
    outline: none;
  }

  #settingsBtn:hover {
    background-color: #555;
  }

  #settingsBtn svg {
    width: 18px;
    height: 18px;
  }

  #truncateListsBtn,
  #pinSidebarBtn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    padding: 0;
    background-color: var(--sidebar-color);
    border: var(--border-color);
    border-radius: 6px;
    color: #ccc;
    cursor: pointer;
    transition: background-color 0.2s, color 0.2s;
    outline: none;
  }

  #truncateListsBtn:hover,
  #truncateListsBtn.active,
  #pinSidebarBtn:hover,
  #pinSidebarBtn.active {
    background-color: #555;
    color: #fff;
  }

  #truncateListsBtn.active,
  #pinSidebarBtn.active {
    border-color: #aaa;
  }

  .property-filter-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .property-filter-row #filterBox {
    flex: 1;
    min-width: 0;
  }

  #sceneGridBtn,
  #resetAnimationBtn,
  #resetOverridesBtn {
    display: flex;
    align-items: center;
    justify-content: center;
    background-color: var(--sidebar-color);
    border: var(--border-color);
    border-radius: 6px;
    color: #ccc;
    cursor: pointer;
    width: 32px;
    height: var(--sidebar-control-height);
    min-width: 32px;
    transition: background-color 0.2s, color 0.2s;
    outline: none;
  }

  #sceneGridBtn:hover:not(:disabled),
  #resetAnimationBtn:hover:not(:disabled),
  #resetOverridesBtn:hover:not(:disabled) {
    background-color: #555;
    color: #fff;
  }

  #sceneGridBtn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  #resetAnimationBtn:disabled {
    opacity: 0.4;
    cursor: default;
  }

  #resetAnimationBtn.active {
    background-color: #555;
    color: #fff;
    border-color: #aaa;
  }

  #sceneGridBtn svg,
  #resetAnimationBtn svg,
  #resetOverridesBtn svg {
    width: 16px;
    height: 16px;
  }
</style>
