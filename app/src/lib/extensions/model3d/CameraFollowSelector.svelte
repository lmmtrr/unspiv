<script>
  import { spive } from '../../workbench/api.js';
  import { FOLLOW_MODES, asFollowMode } from './uv/camera_follow';

  const { config, i18n } = spive;

  const labelOf = (mode) => i18n.t(`model3dFollow${mode[0].toUpperCase()}${mode.slice(1)}`);
</script>

<div class="input-row">
  <label for="cameraFollowSelector">{i18n.t('model3dFollow')}</label>
  <select id="cameraFollowSelector" value={asFollowMode(config.get('model3d.cameraFollow'))} onchange={(e) => config.set('model3d.cameraFollow', e.currentTarget.value)}>
    {#each FOLLOW_MODES as mode (mode)}
      <option value={mode}>{labelOf(mode)}</option>
    {/each}
  </select>
</div>
