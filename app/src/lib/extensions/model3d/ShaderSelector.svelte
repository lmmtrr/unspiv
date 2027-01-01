<script>
  import { spive } from '../../workbench/api.js';
  import { SHADER_STYLES, asShaderStyle } from './uv/shader_style';

  const { config, i18n } = spive;

  const labelOf = (style) => i18n.t(`model3dShader${style[0].toUpperCase()}${style.slice(1)}`);
</script>

<div class="input-row">
  <label for="shaderSelector">{i18n.t('model3dShader')}</label>
  <select id="shaderSelector" value={asShaderStyle(config.get('model3d.shader'))} onchange={(e) => config.set('model3d.shader', e.currentTarget.value)}>
    {#each SHADER_STYLES as style (style)}
      <option value={style}>{labelOf(style)}</option>
    {/each}
  </select>
</div>
