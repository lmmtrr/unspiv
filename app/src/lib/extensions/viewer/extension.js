import ToolPanel from './ToolPanel.svelte';
import Viewer from './Viewer.svelte';
import ViewerSettings from './ViewerSettings.svelte';
import { setBackgroundImage, removeBackground } from './background.js';
import { resetTool, selectTool, VIEW_TOOLS } from './viewTool.svelte.js';

const TEXTURE_FILTERS = ['nearest', 'linear', 'bicubic', 'lanczos'];
const VIEW_RESETS = [
  { id: 'viewer.resetScale', titleKey: 'shortcutResetScale', order: 60.1, values: { scale: 1 } },
  { id: 'viewer.resetRotation', titleKey: 'shortcutResetRotation', order: 60.2, values: { rotate: 0, orbitX: 0, orbitY: 0 } },
  { id: 'viewer.resetPositionX', titleKey: 'shortcutResetPositionX', order: 60.3, values: { moveX: 0 } },
  { id: 'viewer.resetPositionY', titleKey: 'shortcutResetPositionY', order: 60.4, values: { moveY: 0 } },
  { id: 'viewer.resetPosition', titleKey: 'shortcutResetPosition', order: 60.5, values: { moveX: 0, moveY: 0 } },
];
const AIM_RESETS = [
  { id: 'viewer.resetLight', titleKey: 'toolLightReset', order: 60.6, tool: 'light' },
  { id: 'viewer.resetShower', titleKey: 'toolShowerReset', order: 60.7, tool: 'shower' },
];
const TEXTURE_FILTER_KEYS = { nearest: 'textureFilterNearest', linear: 'textureFilterLinear', bicubic: 'textureFilterBicubic', lanczos: 'textureFilterLanczos' };

export default {
  id: 'spive.viewer',

  activate(context, spive) {
    spive.config.define('viewer.textureFilter', {
      default: 'linear',
      storageKey: 'unspiv_texture_filter',
    });
    spive.config.define('viewer.backgroundColor', {
      default: '',
      storageKey: 'unspiv_bg_color',
    });
    spive.config.define('viewer.backgroundImagePath', {
      default: '',
      storageKey: 'unspiv_bg_image_path',
    });
    context.subscriptions.add(
      spive.model.onDidCreateRenderer(({ renderer }) => {
        renderer.setTextureFilter?.(spive.config.get('viewer.textureFilter'));
      })
    );
    context.subscriptions.add(
      spive.commands.registerCommand({
        id: 'viewer.resetTransform',
        titleKey: 'resetView',
        configurable: true,
        order: 60,
        handler: () => {
          spive.view.resetTransform();
          spive.model.renderer?.resetTransform?.();
        },
      })
    );
    VIEW_TOOLS.forEach((tool, i) => {
      const id = `viewer.${tool.titleKey}`;
      context.subscriptions.add(
        spive.commands.registerCommand({
          id,
          titleKey: tool.titleKey,
          configurable: true,
          order: 59 + i / 10,
          handler: () => {
            selectTool(tool.id);
          },
        })
      );
      context.subscriptions.add(spive.keybindings.registerDefault({ command: id, key: '' }));
    });
    for (const { id, titleKey, order, tool } of AIM_RESETS) {
      context.subscriptions.add(
        spive.commands.registerCommand({
          id,
          titleKey,
          configurable: true,
          order,
          handler: () => resetTool(spive.model.renderer, tool),
        })
      );
      context.subscriptions.add(spive.keybindings.registerDefault({ command: id, key: '', when: 'modelLoaded' }));
    }
    for (const { id, titleKey, order, values } of VIEW_RESETS) {
      context.subscriptions.add(
        spive.commands.registerCommand({
          id,
          titleKey,
          configurable: true,
          order,
          handler: () => {
            spive.view.transform = { ...spive.view.transform, ...values };
          },
        })
      );
      context.subscriptions.add(spive.keybindings.registerDefault({ command: id, key: '', when: 'modelLoaded' }));
    }
    context.subscriptions.add(
      spive.commands.registerCommand({
        id: 'viewer.cycleTextureFilter',
        titleKey: 'shortcutCycleTextureFilter',
        configurable: true,
        order: 61,
        handler: () => {
          const index = TEXTURE_FILTERS.indexOf(spive.config.get('viewer.textureFilter'));
          const next = TEXTURE_FILTERS[(index + 1) % TEXTURE_FILTERS.length];
          spive.config.set('viewer.textureFilter', next);
          spive.model.renderer?.setTextureFilter?.(next);
          spive.notifications.showNotification(`${spive.i18n.t('textureFilter')} ${spive.i18n.t(TEXTURE_FILTER_KEYS[next])}`, 'info', 1500);
        },
      })
    );
    context.subscriptions.add(
      spive.commands.registerCommand({
        id: 'viewer.openBackgroundImage',
        titleKey: 'openImage',
        configurable: true,
        order: 62,
        handler: async () => {
          const path = await spive.files.openImageFile();
          if (path) setBackgroundImage(path);
        },
      })
    );
    context.subscriptions.add(
      spive.commands.registerCommand({
        id: 'viewer.removeBackground',
        titleKey: 'removeBackground',
        configurable: true,
        order: 63,
        handler: () => removeBackground(),
      })
    );
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'viewer.openBackgroundImage', key: '' }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'viewer.removeBackground', key: '' }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'viewer.resetTransform', key: '', when: 'modelLoaded' }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'viewer.cycleTextureFilter', key: '', when: 'modelLoaded' }));
    context.subscriptions.add(
      spive.model.onDidLoadModel(() => {
        spive.view.resetTransform();
      })
    );
    context.subscriptions.add(
      spive.views.registerView({
        id: 'viewer.canvas',
        slot: 'workbench.main',
        order: 0,
        component: Viewer,
      })
    );
    context.subscriptions.add(
      spive.views.registerView({
        id: 'viewer.tools',
        slot: 'sidebar.top',
        order: 0,
        component: ToolPanel,
      })
    );
    context.subscriptions.add(
      spive.settings.registerGeneralSection({
        id: 'viewer.textureFilter',
        tab: 'model',
        order: 15,
        component: ViewerSettings,
        props: { part: 'textureFilter' },
        separator: false,
      })
    );
    context.subscriptions.add(
      spive.settings.registerGeneralSection({
        id: 'viewer.background',
        order: 40,
        component: ViewerSettings,
        props: { part: 'background' },
        separator: false,
      })
    );
  },
};
