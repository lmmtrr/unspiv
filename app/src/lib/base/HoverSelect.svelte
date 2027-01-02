<script>
  import { fromAction } from 'svelte/attachments';
  import { untrack } from 'svelte';
  import HoverList, { ROW_HEIGHT, TEXT_INSET } from './HoverList.svelte';
  import { lastPathName } from './utils.js';

  let {
    id = undefined,
    value,
    options = [],
    current = undefined,
    disabled = false,
    onchange = undefined,
    companions = [],
    truncated = false,
    pinned = false,
    pinnedOpen = false,
    onpinopen = undefined,
    class: className = '',
  } = $props();

  const listId = $props.id();
  let open = $state(false);
  let rootEl;
  let currentEl;
  let layerEl = $state();
  let layerStyle = $state('');
  let layerLeft = $state(0);
  let availHeight = $state(0);
  let wasPinned = untrack(() => pinned);
  let resuming = untrack(() => pinned && pinnedOpen);
  let outside = $state(false);

  const selectedIndex = $derived.by(() => {
    const key = String(value);
    return options.findIndex((o) => String(o.value) === key);
  });
  const shown = $derived(options[selectedIndex] ?? current);
  const currentLabel = $derived(truncated ? lastPathName(shown?.label) : (shown?.label ?? ''));
  const currentIcon = $derived(shown?.icon);

  const sections = $derived([{ options, value, onchange }, ...companions]);
  const isShown = (i) => sections[i].options.length > (i === 0 ? 0 : 1);
  const canOpen = $derived(!disabled && ((options.length > 0 && selectedIndex < 0) || sections.some((section) => section.options.length > 1)));

  $effect(() => {
    if (canOpen) {
      untrack(resume);
      return;
    }
    if (untrack(() => open && pinned && outside)) resuming = true;
    open = false;
  });

  $effect(() => {
    void sections;
    if (open) untrack(placeList);
  });

  function portal(node) {
    document.body.appendChild(node);
    return { destroy: () => node.remove() };
  }

  let hover = $state(null);
  let keyList = 0;
  let lastPointer = null;

  const keptRect = () => rootEl?.closest('#sidebar')?.querySelector('[data-select-keep]')?.getBoundingClientRect();

  function zone() {
    if (!rootEl || !layerEl) return null;
    const root = rootEl.getBoundingClientRect();
    const sidebar = rootEl.closest('#sidebar')?.getBoundingClientRect();
    const mainEl = layerEl.querySelector('[data-hover-list="0"]');
    const left = Math.min(root.left, mainEl ? mainEl.getBoundingClientRect().left : Infinity, sidebar ? sidebar.left : Infinity);
    const right = sidebar ? Math.max(root.right, sidebar.right) : root.right;
    return { left, right, top: root.bottom, bottom: keptRect()?.top ?? window.innerHeight };
  }

  function inZone(x, y) {
    const z = zone();
    return !!z && x >= z.left && x < z.right && y >= z.top && y < z.bottom;
  }

  function listAt(x, y) {
    if (!inZone(x, y)) return null;
    let at = null;
    for (const el of layerEl.querySelectorAll('[data-hover-list]')) {
      if (at && y < el.getBoundingClientRect().top - SPLIT_GAP / 2) break;
      const list = Number(el.dataset.hoverList);
      at = { list, el, count: sections[list]?.options.length ?? 0 };
    }
    return at;
  }

  function hitTest(x, y) {
    const at = listAt(x, y);
    if (!at) return null;
    const r = at.el.getBoundingClientRect();
    if (y < r.top || y >= r.bottom) return null;
    const index = Math.floor((y - r.top + at.el.scrollTop) / ROW_HEIGHT);
    return index >= 0 && index < at.count ? { list: at.list, index } : null;
  }

  const onScrollbar = (e) => !!e.target?.closest?.('.track');
  const onMenu = (e) => !!e.target?.closest?.('[role="menu"], dialog');

  function updateHover() {
    hover = lastPointer ? hitTest(lastPointer.x, lastPointer.y) : null;
  }

  const inRange = (e) => !onScrollbar(e) && !onMenu(e) && inZone(e.clientX, e.clientY);

  const LIST_GAP = 6;
  const SPLIT_GAP = 9;
  let lists = $state([]);
  let listMinWidth = $state(0);
  let lineLeft = $state(0);
  let lineWidth = $state(0);

  const maxHeights = $derived.by(() => {
    if (sections.length === 1) return [Math.max(4, Math.floor(availHeight / ROW_HEIGHT)) * ROW_HEIGHT];
    let left = availHeight;
    return sections.map((section, i) => {
      const rest = sections.length - 1 - i;
      const share = Math.max(2, Math.floor((left - rest * SPLIT_GAP) / (rest + 1) / ROW_HEIGHT));
      const rows = rest > 0 ? Math.min(Math.max(1, section.options.length), share) : share;
      if (isShown(i)) left -= rows * ROW_HEIGHT + SPLIT_GAP;
      return rows * ROW_HEIGHT;
    });
  });

  $effect(() => {
    if (!open) return;
    const sidebar = rootEl.closest('#sidebar');
    const anchor = sidebar ? [...sidebar.children].find((el) => el.contains(rootEl)) : undefined;
    if (sidebar) {
      sidebar.dataset.selectOwner = listId;
      for (const el of sidebar.querySelectorAll(':scope > [data-select-anchor]')) el.removeAttribute('data-select-anchor');
    }
    anchor?.setAttribute('data-select-anchor', '');
    return () => {
      if (!sidebar || sidebar.dataset.selectOwner !== listId) return;
      delete sidebar.dataset.selectOwner;
      anchor?.removeAttribute('data-select-anchor');
    };
  });

  function placeList() {
    const rect = rootEl.getBoundingClientRect();
    const sidebar = rootEl.closest('#sidebar');
    const cs = getComputedStyle(currentEl);
    const textLeft = rect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    layerLeft = Math.max(0, textLeft - TEXT_INSET);
    const right = sidebar ? Math.max(rect.right, sidebar.getBoundingClientRect().right) : rect.right;
    listMinWidth = right - layerLeft;
    const sidebarRect = sidebar?.getBoundingClientRect();
    lineLeft = sidebarRect ? sidebarRect.left - layerLeft : 0;
    lineWidth = sidebarRect ? sidebarRect.width : listMinWidth;
    const top = rect.bottom + LIST_GAP;
    availHeight = (keptRect()?.top ?? window.innerHeight) - top;
    layerStyle = `top: ${top}px; left: ${layerLeft}px;`;
  }

  function openList() {
    if (!canOpen) return;
    keyList = 0;
    placeList();
    outside = false;
    lastPointer = null;
    hover = null;
    open = true;
  }

  function resume() {
    if (!resuming || open) return;
    resuming = false;
    if (rootEl.closest('#sidebar')?.dataset.selectOwner) return;
    openList();
    outside = true;
  }

  function choose(list, index) {
    const section = sections[list];
    const option = section.options[index];
    if (String(option.value) !== String(section.value)) section.onchange?.(option.value);
  }

  function keepFocus() {
    currentEl?.focus({ preventScroll: true });
  }

  let dismissed = false;

  function handleMouseEnter() {
    dismissed = false;
    stopWaitingOutside();
    if (disabled || (options.length === 0 && !canOpen)) return;
    if (!open) openList();
    keepFocus();
  }

  function handleMouseMove(e) {
    if (open || dismissed || e.buttons) return;
    handleMouseEnter();
  }

  function handleMouseLeave() {
    dismissed = false;
  }

  function isInsidePoint(x, y) {
    if (!rootEl) return false;
    const root = rootEl.getBoundingClientRect();
    if (x >= root.left && x < root.right && y >= root.top && y < root.bottom + 1) return true;
    const kept = keptRect();
    if (kept && y >= kept.top && isOverSidebarX(x)) return true;
    return inZone(x, y);
  }

  function isOverSidebarX(x) {
    const sidebar = rootEl?.closest('#sidebar')?.getBoundingClientRect();
    return !!sidebar && x >= sidebar.left && x < sidebar.right;
  }

  $effect(() => {
    const on = pinned;
    untrack(() => {
      if (on === wasPinned) return;
      wasPinned = on;
      resuming = false;
      if (on && open) onpinopen?.();
      if (!on && open && outside) close();
    });
  });

  let waitingOutside = false;

  function stopWaitingOutside() {
    waitingOutside = false;
  }

  $effect(() => {
    if (!open) return;
    const onMove = (e) => {
      lastPointer = e.buttons || onScrollbar(e) || onMenu(e) ? null : { x: e.clientX, y: e.clientY };
      updateHover();
      if (e.buttons) return;
      if (isInsidePoint(e.clientX, e.clientY)) {
        waitingOutside = false;
        outside = false;
        return;
      }
      if (pinned && !isOverSidebarX(e.clientX)) {
        waitingOutside = false;
        if (outside) return;
        if (document.activeElement === currentEl) currentEl.blur();
        outside = true;
        onpinopen?.();
        return;
      }
      if (waitingOutside) return;
      if (e.target?.closest?.('[role="menu"]')) {
        waitingOutside = true;
        return;
      }
      close();
    };
    const onPress = (e) => {
      if (inRange(e)) {
        e.stopPropagation();
        return;
      }
      if (!waitingOutside || isInsidePoint(e.clientX, e.clientY) || e.target?.closest?.('[role="menu"]')) return;
      close();
    };
    const onWheel = (e) => {
      if (onMenu(e) || !inZone(e.clientX, e.clientY)) return;
      e.preventDefault();
      e.stopPropagation();
      const at = listAt(e.clientX, e.clientY);
      if (at) lists[at.list]?.wheel(e);
    };
    const onDown = (e) => {
      if (!inRange(e)) return;
      e.preventDefault();
      e.stopPropagation();
      keepFocus();
    };
    const onClick = (e) => {
      if (!inRange(e)) return;
      e.stopPropagation();
      const h = hitTest(e.clientX, e.clientY);
      if (!h) return;
      keyList = h.list;
      choose(h.list, h.index);
    };
    window.addEventListener('resize', placeList);
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('pointerdown', onPress, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => {
      window.removeEventListener('resize', placeList);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('pointerdown', onPress, true);
      window.removeEventListener('wheel', onWheel, { capture: true });
    };
  });

  function close() {
    waitingOutside = false;
    open = false;
    if (document.activeElement === currentEl) currentEl.blur();
  }

  function handleKeydown(e) {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const list = open && keyList < sections.length && isShown(keyList) ? keyList : 0;
      const section = sections[list];
      if (section.options.length === 0) return;
      const current = section.options.findIndex((o) => String(o.value) === String(section.value));
      const next = Math.min(section.options.length - 1, Math.max(0, current + step));
      if (next === current) return;
      choose(list, next);
      lists[list]?.centerIndex(next);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (open) {
        dismissed = true;
        open = false;
      } else openList();
    } else if (e.key === 'Escape') {
      stopWaitingOutside();
      dismissed = true;
      open = false;
    }
  }
</script>

{#snippet icon(path)}
  <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class={['hover-select', className, { disabled, open }]} bind:this={rootEl}
  onmouseenter={handleMouseEnter} onmousemove={handleMouseMove} onmouseleave={handleMouseLeave}
>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div {id} class="current" bind:this={currentEl} role="combobox" aria-expanded={open} aria-controls={listId} aria-disabled={disabled}
    tabindex={disabled ? -1 : 0} onkeydown={handleKeydown}
  >{#if currentIcon}{@render icon(currentIcon)}{/if}{currentLabel}</div>
</div>

{#if open}
  <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
  <div class={['hover-select-layer', { passive: outside }]} style={layerStyle} bind:this={layerEl} {@attach fromAction(portal)} data-no-transform
    onscrollcapture={updateHover}
  >
    {#each sections as section, i (i)}
      {#if isShown(i)}
        <div class={['section', { split: i > 0 && options.length > 0 }]} style:--split-gap="{SPLIT_GAP}px"
          style:--line-left="{lineLeft}px" style:--line-width="{lineWidth}px">
          <HoverList bind:this={lists[i]} id={i === 0 ? listId : undefined} options={section.options} value={section.value} role={String(i)}
            hoverIndex={hover?.list === i ? hover.index : -1} maxHeight={maxHeights[i]} minWidth={listMinWidth} {truncated} />
        </div>
      {/if}
    {/each}
  </div>
{/if}

<style>
  .hover-select {
    position: relative;
    width: 100%;
    min-width: 0;
  }

  .current {
    box-sizing: border-box;
    border-radius: 6px;
    width: 100%;
    min-height: calc(1.2em + 10px);
    padding: 4px 24px 4px 8px;
    border: var(--border-color);
    background-color: var(--sidebar-color);
    color: var(--text-color);
    text-shadow: var(--text-shadow);
    background-image: url('data:image/svg+xml;charset=utf8,<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="white"><path d="M4.5 6L8 10l3.5-4h-7z"/></svg>');
    background-repeat: no-repeat;
    background-position: right 6px center;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: default;
    outline: none;
    user-select: none;
  }

  .current:focus-visible {
    border-color: #aaa;
  }

  .hover-select.disabled .current {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .icon {
    width: 14px;
    height: 14px;
    margin-right: 6px;
    vertical-align: -2px;
    fill: currentColor;
    filter: drop-shadow(0 0 1px #000);
    flex-shrink: 0;
  }

  .hover-select-layer {
    position: fixed;
    z-index: 150;
    font-size: var(--ui-font-size);
  }

  .hover-select-layer.passive,
  .hover-select-layer.passive :global(*) {
    pointer-events: none;
  }

  .section.split {
    position: relative;
    margin-top: var(--split-gap);
  }

  .section.split::before {
    content: '';
    position: absolute;
    top: calc(var(--split-gap) / -2);
    left: var(--line-left);
    width: var(--line-width);
    height: 1px;
    background: rgba(255, 255, 255, 0.35);
    box-shadow: 0 0 2px #000;
  }

  :global(#sidebar[data-select-owner] > [data-select-anchor] ~ *:not([data-select-keep])) {
    visibility: hidden;
  }
</style>
