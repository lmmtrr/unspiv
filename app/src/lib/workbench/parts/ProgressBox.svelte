<script>
  import { t } from '../services/i18n.svelte.js';

  let { label, ratio = null, status = null, failed = false, delayed = false, opaque = false, onopen = null, onclose = null, closeTitle = '' } = $props();
  const shown = $derived(ratio === null ? null : Math.min(1, Math.max(0, ratio)));
</script>

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<div class={['box', { delayed, opaque, openable: onopen }]} onclick={onopen}>
  <div class="label">
    <span class="name" title={label}>{label}</span>
    <span class={{ failed }}>{status ?? (shown === null ? '' : `${Math.round(shown * 100)}%`)}</span>
    {#if onopen}
      <button type="button" aria-label={t('shortcutOpenExportDirectory')} title={t('shortcutOpenExportDirectory')}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
        </svg>
      </button>
    {/if}
    {#if onclose}
      <button type="button" aria-label={closeTitle} title={closeTitle} onclick={onclose}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      </button>
    {/if}
  </div>
  {#if status === null}
    <div class="track">
      {#if shown === null}
        <div class="bar indeterminate"></div>
      {:else}
        <div class="bar" style="transform: scaleX({shown});"></div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .box {
    width: 280px;
    max-width: calc(100vw - 32px);
    padding: 10px 14px;
    border-radius: 6px;
    background-color: rgba(0, 0, 0, 0.55);
    color: #eee;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }

  .opaque {
    background-color: #2b2b2b;
  }

  .openable {
    cursor: pointer;
    pointer-events: auto;
  }

  .openable:hover {
    background-color: rgba(50, 50, 50, 0.75);
  }

  .delayed {
    animation: progress-appear 0.3s step-end;
  }

  .label {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .failed {
    color: #e74c3c;
  }

  .track {
    height: 6px;
    margin-top: 6px;
    border-radius: 3px;
    background-color: rgba(255, 255, 255, 0.2);
    overflow: hidden;
  }

  .bar {
    height: 100%;
    background-color: #ccc;
    transform-origin: left;
    transition: transform 0.25s ease-out;
  }

  .bar.indeterminate {
    width: 30%;
    transition: none;
    animation: load-progress-slide 1.2s ease-in-out infinite;
  }

  button {
    display: flex;
    margin: 0;
    padding: 2px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    pointer-events: auto;
  }

  button:hover {
    background-color: rgba(255, 255, 255, 0.15);
  }

  @keyframes progress-appear {
    from {
      visibility: hidden;
    }
    to {
      visibility: visible;
    }
  }

  @keyframes load-progress-slide {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(333%);
    }
  }
</style>
