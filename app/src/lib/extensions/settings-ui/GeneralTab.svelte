<script>
  import { settingsGeneralSectionRegistry } from '../../workbench/contrib/settingsRegistry.svelte.js';
  import { t, getLocale, setLocale } from '../../workbench/services/i18n.svelte.js';
  import { configService as config } from '../../workbench/services/config.svelte.js';

  let { tab = 'general' } = $props();
  const blocks = $derived.by(() => {
    const result = [];
    let checks = null;
    for (const section of settingsGeneralSectionRegistry.getAllReactive()) {
      if ((section.tab ?? 'general') !== tab) continue;
      if (!section.checkboxes) {
        result.push(section);
        continue;
      }
      if (!checks) {
        checks = { id: 'checkboxes', separator: section.separator, options: [] };
        result.push(checks);
      }
      checks.options.push(...section.checkboxes);
    }
    if (checks) {
      checks.options = checks.options
        .map((option) => ({ ...option, text: t(option.labelKey) }))
        .sort((a, b) => a.text.localeCompare(b.text, getLocale()));
    }
    return result;
  });

  function handleLanguageChange(e) {
    setLocale(e.target.value);
  }
</script>

<div class="tab-content padded">
  {#if tab === 'general'}
  <div class="input-row">
    <label for="languageSelector">{t('language')}</label>
    <select id="languageSelector" value={getLocale()} onchange={handleLanguageChange}>
      <option value="en">English</option>
      <option value="ja">日本語</option>
      <option value="ko">한국어</option>
      <option value="zh">简体中文</option>
      <option value="zh-TW">繁體中文</option>
    </select>
  </div>
  {/if}
  {#each blocks as block, i (block.id)}
    {#if block.separator !== false && i > 0}
      <hr>
    {/if}
    {#if block.options}
      {#each block.options as option (option.key)}
        <div class="input-row checkbox-row">
          <label style="display: flex; align-items: center; cursor: pointer; gap: 12px; width: 100%; white-space: nowrap;">
            <input
              type="checkbox"
              checked={config.get(option.key)}
              onchange={(e) => config.set(option.key, e.currentTarget.checked)}
              style="margin: 0;"
            >
            <span style="font-size: var(--ui-font-size); letter-spacing: 0.08em; font-weight: 500;">{option.text}</span>
          </label>
        </div>
      {/each}
    {:else}
      <block.component {...block.props} />
    {/if}
  {/each}
</div>

<style>
  .tab-content.padded {
    padding-top: 20px;
    padding-bottom: 20px;
  }

  .tab-content.padded > :global(:last-child) {
    margin-bottom: 0;
  }

  hr {
    margin: 4px 0 12px;
  }
</style>
