import SettingsDialog from './SettingsDialog.svelte';
import GeneralTab from './GeneralTab.svelte';
import ShortcutsTab from './ShortcutsTab.svelte';
import { settingsUiState } from './state.svelte.js';

export default {
  id: 'spive.settingsUi',

  activate(context, spive) {
    const { commands, keybindings, contextKeys } = spive;
    const sub = (d) => context.subscriptions.add(d);
    const ctxOpen = contextKeys.createKey('settingsDialogOpen', settingsUiState.open);
    sub(commands.registerCommand({
      id: 'settings.open',
      handler: (tab) => {
        if (typeof tab === 'string') settingsUiState.tab = tab;
        settingsUiState.open = true;
        ctxOpen.set(true);
      },
    }));
    sub(commands.registerCommand({
      id: 'settings.close',
      handler: () => { settingsUiState.open = false; ctxOpen.set(false); },
    }));
    sub(commands.registerCommand({
      id: 'settings.toggle',
      titleKey: 'shortcutToggleDialog',
      configurable: true,
      order: 50,
      handler: () => {
        settingsUiState.open = !settingsUiState.open;
        ctxOpen.set(settingsUiState.open);
      },
    }));
    sub(keybindings.registerDefault({ command: 'settings.toggle', key: 'q', when: '!processing' }));
    sub(spive.settings.registerTab({
      id: 'general',
      order: 10,
      titleKey: 'tabGeneral',
      component: GeneralTab,
    }));
    sub(spive.settings.registerTab({
      id: 'model',
      order: 15,
      titleKey: 'tabModel',
      component: GeneralTab,
      props: { tab: 'model' },
    }));
    sub(spive.settings.registerTab({
      id: 'decryption',
      order: 27,
      titleKey: 'tabDecryption',
      component: GeneralTab,
      props: { tab: 'decryption' },
    }));
    sub(spive.settings.registerTab({
      id: 'shortcuts',
      order: 30,
      titleKey: 'tabShortcuts',
      component: ShortcutsTab,
    }));
    sub(spive.views.registerView({
      id: 'settingsUi.dialog',
      slot: 'workbench.overlay',
      order: 100,
      component: SettingsDialog,
    }));
  },
};
