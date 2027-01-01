import { Live2DRenderer } from './Live2DRenderer.js';
import { resolveLive2DModelSource, prefetchLive2DTextures, releaseLive2DTexturePrefetch } from './Live2DCommon.js';
import HitAreaOverlay from './HitAreaOverlay.svelte';
import { exportLive2DModel } from './modelExport.js';
import { toggleConfigWithNotice } from '../../workbench/services/configToggle.js';

const TOGGLES = [
  ['live2d.togglePhysics', 'live2d.enablePhysics', 'shortcutToggleLive2DPhysics', 70],
  ['live2d.toggleMouseTracking', 'live2d.enableMouseTracking', 'shortcutToggleLive2DMouseTracking', 71],
  ['live2d.toggleIdle', 'live2d.enableIdle', 'shortcutToggleLive2DIdle', 72],
  ['live2d.toggleBreathing', 'live2d.enableBreathing', 'shortcutToggleLive2DBreathing', 72.1],
  ['live2d.toggleBlinking', 'live2d.enableBlinking', 'shortcutToggleLive2DBlinking', 72.2],
  ['live2d.toggleHitAreas', 'live2d.showHitAreas', 'shortcutToggleLive2DHitAreas', 73],
];

function isLive2DScene(scene) {
  const ext = scene.mainExt ?? '';
  return ext.includes('.moc') || ext.includes('.model3.json') || ext.includes('.model.json');
}

export default {
  id: 'spive.live2d',

  activate(context, spive) {
    spive.config.define('live2d.legacyIdleAndBreathing', {
      default: false,
      type: 'boolean',
      storageKey: 'unspiv_enable_idle_and_breathing',
    });
    const legacyAutomatic = spive.config.get('live2d.legacyIdleAndBreathing');
    for (const [key, storageKey] of [
      ['live2d.enableIdle', 'unspiv_enable_idle'],
      ['live2d.enableBreathing', 'unspiv_enable_breathing'],
      ['live2d.enableBlinking', 'unspiv_enable_blinking'],
    ]) {
      spive.config.define(key, { default: legacyAutomatic, type: 'boolean', storageKey });
    }
    spive.config.define('live2d.showHitAreas', {
      default: false,
      type: 'boolean',
      storageKey: 'unspiv_show_hit_areas',
    });
    spive.config.define('live2d.enableMouseTracking', {
      default: false,
      type: 'boolean',
      storageKey: 'unspiv_enable_mouse_tracking',
    });
    spive.config.define('live2d.enablePhysics', {
      default: true,
      type: 'boolean',
      storageKey: 'unspiv_enable_physics',
    });
    for (const [id, key, titleKey, order] of TOGGLES) {
      context.subscriptions.add(spive.commands.registerCommand({ id, titleKey, configurable: true, order, handler: () => toggleConfigWithNotice(spive, key, titleKey) }));
      context.subscriptions.add(spive.keybindings.registerDefault({ command: id, key: '' }));
    }
    context.subscriptions.add(
      spive.renderers.registerProvider({
        id: 'live2d',
        order: 20,
        canHandle: isLive2DScene,
        create: (isExport) => new Live2DRenderer(isExport),
        async buildExportInfo(selectedDir, scene) {
          return { modelUrl: await resolveLive2DModelSource(selectedDir, scene) };
        },
        exportModel: exportLive2DModel,
        thumbnail: {
          prefetchNext(next, _renderer, isStale) {
            (async () => {
              if (await isStale()) return;
              await prefetchLive2DTextures(PIXI, next.dirName, next.scene);
            })().catch(() => {});
          },
          cancelPrefetch() {
            if (typeof PIXI !== 'undefined') releaseLive2DTexturePrefetch(PIXI);
          },
        },
      })
    );
    context.subscriptions.add(
      spive.views.registerView({
        id: 'live2d.hitAreas',
        slot: 'workbench.overlay',
        order: 5,
        component: HitAreaOverlay,
      })
    );
    context.subscriptions.add(
      spive.settings.registerGeneralSection({
        id: 'live2d.settings',
        tab: 'model',
        order: 55,
        checkboxes: [
          { key: 'live2d.enableIdle', labelKey: 'enableIdle' },
          { key: 'live2d.enableBreathing', labelKey: 'enableBreathing' },
          { key: 'live2d.enableBlinking', labelKey: 'enableBlinking' },
          { key: 'live2d.enableMouseTracking', labelKey: 'enableMouseTracking' },
          { key: 'live2d.enablePhysics', labelKey: 'enablePhysics' },
          { key: 'live2d.showHitAreas', labelKey: 'showHitAreas' },
        ],
        separator: false,
      })
    );
  },
};
