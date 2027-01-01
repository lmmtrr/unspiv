import SceneGridHost from './SceneGridHost.svelte';
import { sceneGridState } from './state.svelte.js';
import { thumbnailManager } from './thumbnailManager.svelte.js';

export default {
  id: 'unspiv.sceneGrid',

  activate(context, spive) {
    const { commands, keybindings, contextKeys, model } = spive;
    const sub = (d) => context.subscriptions.add(d);
    const ctxOpen = contextKeys.createKey('sceneGridOpen', false);
    function setOpen(value) {
      if (value) {
        if (model.processing || contextKeys.get('settingsDialogOpen')) return;
        if (!model.scenes().length) return;
      }
      sceneGridState.open = value;
    }
    sub(commands.registerCommand({ id: 'sceneGrid.open', handler: () => setOpen(true) }));
    sub(commands.registerCommand({
      id: 'sceneGrid.toggle',
      titleKey: 'shortcutToggleSceneGrid',
      configurable: true,
      order: 51,
      handler: () => setOpen(!sceneGridState.open),
    }));
    sub(keybindings.registerDefault({ command: 'sceneGrid.toggle', key: 'w', preventDefault: true }));
    sub(model.onDidOpenScenes(() => {
      sceneGridState.open = false;
      thumbnailManager.clear();
    }));
    sub(commands.registerCommand({
      id: 'sceneGrid.clearCache',
      handler: () => thumbnailManager.clearCache(),
    }));
    sub(spive.views.registerView({
      id: 'sceneGrid.dialog',
      slot: 'workbench.overlay',
      order: 90,
      component: SceneGridHost,
    }));
    sceneGridState.onOpenChange = (open) => {
      ctxOpen.set(open);
      contextKeys.set('exclusiveCommand', open ? 'sceneGrid.toggle' : '');
    };
  },
};
