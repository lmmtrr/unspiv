import { spive } from '../../workbench/api.js';

const { config } = spive;

export function defineExportSettings() {
  config.define('export.base', { default: 'window', enum: ['window', 'original'], storageKey: 'unspiv_export_base' });
  config.define('export.scale', { default: 100, type: 'number', min: 10, max: 1000, storageKey: 'unspiv_export_scale' });
  config.define('export.marginX', { default: 0, type: 'number', min: -1000, max: 1000, storageKey: 'unspiv_export_margin_x' });
  config.define('export.marginY', { default: 0, type: 'number', min: -1000, max: 1000, storageKey: 'unspiv_export_margin_y' });
  config.define('export.trim', { default: false, type: 'boolean', storageKey: 'unspiv_export_trim' });
  config.define('export.trimMode', { default: 'union', enum: ['union', 'intersect'], storageKey: 'unspiv_export_trim_mode' });
  config.define('export.dir', { default: '', storageKey: 'unspiv_export_dir' });
  config.define('export.shareFiles', { default: true, type: 'boolean', storageKey: 'unspiv_export_share_files' });
  config.define('export.sharedClips', { default: true, type: 'boolean', storageKey: 'unspiv_export_shared_clips' });
  config.define('export.textureHdr', { default: false, type: 'boolean', storageKey: 'unspiv_export_texture_hdr' });
  config.define('export.glbMaps', { default: true, type: 'boolean', storageKey: 'unspiv_export_glb_maps' });
}

export const exportState = {
  get base() { return config.get('export.base'); },
  set base(v) { config.set('export.base', v); },
  get scale() { return config.get('export.scale'); },
  set scale(v) { config.set('export.scale', v); },
  get marginX() { return config.get('export.marginX'); },
  set marginX(v) { config.set('export.marginX', v); },
  get marginY() { return config.get('export.marginY'); },
  set marginY(v) { config.set('export.marginY', v); },
  get trim() { return config.get('export.trim'); },
  set trim(v) { config.set('export.trim', !!v); },
  get trimMode() { return config.get('export.trimMode'); },
  set trimMode(v) { config.set('export.trimMode', v); },
  get dir() { return config.get('export.dir'); },
  set dir(v) { config.set('export.dir', v || ''); },
  get shareFiles() { return config.get('export.shareFiles'); },
  set shareFiles(v) { config.set('export.shareFiles', !!v); },
  get sharedClips() { return config.get('export.sharedClips'); },
  set sharedClips(v) { config.set('export.sharedClips', !!v); },
  get textureHdr() { return config.get('export.textureHdr'); },
  set textureHdr(v) { config.set('export.textureHdr', !!v); },
  get glbMaps() { return config.get('export.glbMaps'); },
  set glbMaps(v) { config.set('export.glbMaps', !!v); },

  reset() {
    for (const key of ['export.base', 'export.scale', 'export.marginX', 'export.marginY', 'export.trim', 'export.trimMode']) {
      config.set(key, config.getDefault(key));
    }
  },
};
