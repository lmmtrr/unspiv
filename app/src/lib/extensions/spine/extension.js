import { SpineRenderer } from './SpineRenderer.js';
import { SpineVersionManager } from './SpineVersionManager.js';
import AlphaModeSelector from './AlphaModeSelector.svelte';
import { spineThumbnailHooks } from './thumbnail.js';
import { exportSpineModel } from './modelExport.js';
import { carrySkins } from './SpineCommon.js';

export default {
  id: 'spive.spine',

  activate(context, spive) {
    spive.config.define('model.alphaMode', {
      default: 'auto',
      storageKey: 'unspiv_alpha_mode',
    });
    context.subscriptions.add(
      spive.renderers.registerProvider({
        id: 'spine',
        order: 100,
        canHandle: () => true,
        create: (isExport) => new SpineRenderer(isExport),
        async prepareExportPayload(selectedDir, scene) {
          const v = await SpineVersionManager.detectVersion(selectedDir, scene);
          return { spineVersion: v.version, isFileJson: v.isJson };
        },
        async afterLoad(renderer) {
          const configured = spive.config.get('model.alphaMode');
          if (renderer.setAlphaMode && renderer.getAlphaSetting?.() !== configured) await renderer.setAlphaMode(configured);
        },
        exportModel: (dirName, _scene, renderer, targetDir) => exportSpineModel(dirName, renderer, targetDir),
        thumbnail: spineThumbnailHooks,
      })
    );
    context.subscriptions.add(
      spive.model.onDidCreateRenderer(({ renderer }) => {
        renderer.setAlphaMode?.(spive.config.get('model.alphaMode'));
      })
    );
    const getSkins = (renderer) => renderer?.getPropertyItems?.('skins') || [];
    let previousSkins = null;
    context.subscriptions.add(
      spive.model.onWillDisposeModel((renderer) => {
        previousSkins = {
          initial: renderer?.getInitialSkins?.() || [],
          checked: getSkins(renderer).filter((item) => item.checked).map((item) => item.name),
        };
      })
    );
    context.subscriptions.add(
      spive.model.onDidLoadModel(({ renderer }) => {
        if (!previousSkins || typeof renderer.applySkins !== 'function' || !renderer.getInitialSkins) return;
        const carried = carrySkins(previousSkins, renderer.getInitialSkins(), getSkins(renderer).map((item) => item.name));
        if (carried) {
          renderer.applySkins(carried);
          spive.model.notifyPropertiesChanged();
        }
      })
    );
    context.subscriptions.add(
      spive.views.registerView({
        id: 'spine.alphaModeSelector',
        slot: 'sidebar.extra',
        order: 10,
        component: AlphaModeSelector,
      })
    );
  },
};
