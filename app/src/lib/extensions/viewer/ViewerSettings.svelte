<script>
  import { spive } from '../../workbench/api.js';
  import { setBackgroundColor, removeBackground } from './background.js';

  let { part } = $props();
  const { config, i18n, model, commands } = spive;
  const t = i18n.t;

  function handleTextureFilterChange(e) {
    const value = e.target.value;
    config.set('viewer.textureFilter', value);
    model.renderer?.setTextureFilter?.(value);
  }

  function handleOpenImage() {
    commands.executeCommand('viewer.openBackgroundImage');
  }
</script>

{#if part === 'textureFilter'}
  <div class="input-row">
    <label for="textureFilterSelector">{t('textureFilter')}</label>
    <select id="textureFilterSelector" value={config.get('viewer.textureFilter')} onchange={handleTextureFilterChange}>
      <option value="nearest">{t('textureFilterNearest')}</option>
      <option value="linear">{t('textureFilterLinear')}</option>
      <option value="bicubic">{t('textureFilterBicubic')}</option>
      <option value="lanczos">{t('textureFilterLanczos')}</option>
    </select>
  </div>
{:else if part === 'background'}
  <div class="input-row">
    <span class="row-label">{t('generalBackground')}</span>
    <div class="row-buttons">
      <span class="color-swatch" title={t('backgroundColor').replace(/[:：]\s*$/, '')}>
        <input type="color" id="bgColorPicker" oninput={(e) => setBackgroundColor(e.currentTarget.value)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3a9 9 0 0 0 0 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"/>
        </svg>
      </span>
      <button title={t('openImage')} onclick={handleOpenImage}>{t('generalImage')}</button>
      <button title={t('removeBackground')} onclick={removeBackground}>{t('generalRemove')}</button>
    </div>
  </div>
{/if}

<style>
  .color-swatch {
    position: relative;
    flex: 0 0 auto;
    width: 30px;
    height: 30px;
    border: var(--border-color);
    border-radius: 6px;
    overflow: hidden;
    cursor: pointer;
  }

  .color-swatch input {
    position: absolute;
    inset: -8px;
    width: calc(100% + 16px);
    height: calc(100% + 16px);
    padding: 0;
    border: none;
    cursor: pointer;
  }

  .color-swatch svg {
    position: absolute;
    inset: 4px;
    width: 20px;
    height: 20px;
    fill: #fff;
    filter: drop-shadow(0 0 1.5px #000) drop-shadow(0 0 1px #000);
    pointer-events: none;
  }
</style>
