import { invoke } from '@tauri-apps/api/core';

export default {
  id: 'spive.sceneList',

  activate(context, spive) {
    const { commands, keybindings, model, notifications, i18n } = spive;
    const sub = (d) => context.subscriptions.add(d);
    sub(commands.registerCommand({
      id: 'sceneList.append',
      titleKey: 'shortcutAddToList',
      configurable: true,
      order: 40,
      handler: async () => {
        if (!model.initialized) return;
        try {
          await invoke('append_to_list', { text: model.getSceneText(), customDir: spive.config.get('export.dir') || null });
          notifications.showNotification(i18n.t('addedToList'), 'success');
        } catch (e) {
          console.error('Failed to append to list:', e);
          notifications.showNotification(i18n.describeError(e), 'error');
        }
      },
    }));
    sub(keybindings.registerDefault({ command: 'sceneList.append', key: '', when: 'modelLoaded' }));
  },
};
