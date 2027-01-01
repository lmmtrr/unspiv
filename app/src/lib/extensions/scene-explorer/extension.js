import Sidebar from './Sidebar.svelte';

export default {
  id: 'spive.sceneExplorer',

  activate(context, spive) {
    const { commands, config, keybindings, model } = spive;
    const sub = (d) => context.subscriptions.add(d);
    config.define('explorer.sidebarPinned', { default: false, type: 'boolean', storageKey: 'unspiv_sidebar_pinned' });
    config.define('explorer.pinnedList', { default: '', type: 'string', storageKey: 'unspiv_pinned_list' });
    config.define('explorer.truncateLists', { default: false, type: 'boolean', storageKey: 'unspiv_truncate_lists' });
    sub(commands.registerCommand({
      id: 'explorer.toggleSidebarPin',
      titleKey: 'pinSidebar',
      configurable: true,
      order: 10.5,
      handler: () => {
        config.set('explorer.pinnedList', '');
        config.set('explorer.sidebarPinned', !config.get('explorer.sidebarPinned'));
      },
    }));
    sub(commands.registerCommand({
      id: 'explorer.toggleTruncateLists',
      titleKey: 'truncateLists',
      configurable: true,
      order: 10.6,
      handler: () => config.set('explorer.truncateLists', !config.get('explorer.truncateLists')),
    }));
    sub(commands.registerCommand({
      id: 'explorer.previousScene',
      titleKey: 'shortcutPrevScene',
      configurable: true,
      order: 12,
      handler: () => model.navigateScene(-1),
    }));
    sub(commands.registerCommand({
      id: 'explorer.nextScene',
      titleKey: 'shortcutNextScene',
      configurable: true,
      order: 13,
      handler: () => model.navigateScene(1),
    }));
    sub(commands.registerCommand({
      id: 'explorer.focusFilter',
      titleKey: 'shortcutFocusFilter',
      configurable: true,
      order: 11,
      handler: () => {
        requestAnimationFrame(() => {
          const input = document.getElementById('sceneFilterBox');
          if (!(input instanceof HTMLInputElement)) return;
          input.focus();
          input.select();
        });
      },
    }));
    sub(commands.registerCommand({
      id: 'explorer.resetOverrides',
      titleKey: 'shortcutResetOverrides',
      configurable: true,
      order: 26,
      handler: () => {
        const renderer = model.renderer;
        if (!renderer?.resetOverrides) return;
        renderer.resetOverrides(model.propertyCategory);
        model.notifyPropertiesChanged();
      },
    }));
    sub(keybindings.registerDefault({ command: 'explorer.toggleSidebarPin', key: '', preventDefault: true }));
    sub(keybindings.registerDefault({ command: 'explorer.toggleTruncateLists', key: '', preventDefault: true }));
    sub(keybindings.registerDefault({ command: 'explorer.focusFilter', key: '', preventDefault: true }));
    sub(keybindings.registerDefault({ command: 'explorer.resetOverrides', key: '', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'explorer.previousScene', key: 'a', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'explorer.nextScene', key: 's', when: 'modelLoaded' }));
    sub(spive.views.registerView({
      id: 'sceneExplorer.sidebar',
      slot: 'workbench.overlay',
      order: 10,
      component: Sidebar,
    }));
  },
};
