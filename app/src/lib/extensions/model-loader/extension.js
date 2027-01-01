import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { processPath } from './pathProcessor.js';
import LoaderSettings from './LoaderSettings.svelte';
import UnityCnKeySettings from './UnityCnKeySettings.svelte';
import PakKeySettings from './PakKeySettings.svelte';
import HcaKeySettings from './HcaKeySettings.svelte';
import ManagedDirSettings from './ManagedDirSettings.svelte';
import UnityVersionSettings from './UnityVersionSettings.svelte';
import { toDisposable } from '../../platform/lifecycle/disposable.js';
import { openDirectory, openArchiveFile, openCurrentDirectory } from '../../workbench/services/files.js';

export default {
  id: 'spive.modelLoader',

  activate(context, spive) {
    const { commands, keybindings, model } = spive;
    const sub = (d) => context.subscriptions.add(d);
    spive.config.define('loader.mergeSequential', {
      default: false,
      storageKey: 'unspiv_merge_sequential',
      type: 'boolean',
    });
    spive.config.define('loader.preferArchives', {
      default: false,
      storageKey: 'unspiv_prefer_archives',
      type: 'boolean',
    });
    spive.config.define('loader.unityCnKey', {
      default: '',
      storageKey: 'unspiv_unitycn_key',
      type: 'string',
    });
    spive.config.define('loader.managedDir', {
      default: '',
      storageKey: 'unspiv_managed_dir',
      type: 'string',
    });
    spive.config.define('loader.unityVersion', {
      default: '',
      storageKey: 'unspiv_unity_version',
      type: 'string',
    });
    spive.config.define('loader.pakKey', {
      default: '',
      storageKey: 'unspiv_pak_key',
      type: 'string',
    });
    spive.config.define('loader.hcaKey', {
      default: '',
      storageKey: 'unspiv_hca_key',
      type: 'string',
    });
    sub(model.registerSceneResolver(async (_dir, scene) => (scene.root ? { dir: scene.root, scene } : null)));
    sub(commands.registerCommand({
      id: 'loader.openPaths',
      handler: (paths) => processPath(Array.isArray(paths) ? paths : [paths]),
    }));
    sub(commands.registerCommand({
      id: 'loader.openDirectory',
      titleKey: 'openDirectory',
      configurable: true,
      order: 5,
      handler: async () => {
        const path = await openDirectory();
        if (path) processPath([path]);
      },
    }));
    sub(commands.registerCommand({
      id: 'loader.openArchive',
      titleKey: 'openArchive',
      configurable: true,
      order: 6,
      handler: async () => {
        const path = await openArchiveFile();
        if (path) processPath([path]);
      },
    }));
    sub(commands.registerCommand({
      id: 'loader.openCurrentDirectory',
      titleKey: 'openCurrentDirectory',
      configurable: true,
      order: 7,
      handler: async () => {
        try {
          await openCurrentDirectory(model.directories.selectedDir, model.currentScene());
        } catch (e) {
          spive.notifications.showNotification(spive.i18n.describeError(e), 'error');
        }
      },
    }));
    sub(commands.registerCommand({
      id: 'loader.focusUrl',
      titleKey: 'shortcutFocusUrl',
      configurable: true,
      order: 8,
      handler: () => {
        commands.executeCommand('settings.open', 'general');
        requestAnimationFrame(() => {
          const input = document.getElementById('urlInput');
          if (!(input instanceof HTMLTextAreaElement)) return;
          input.focus();
          input.select();
        });
      },
    }));
    sub(keybindings.registerDefault({ command: 'loader.focusUrl', key: '', when: '!processing', preventDefault: true }));
    sub(keybindings.registerDefault({ command: 'loader.openDirectory', key: '', when: '!processing' }));
    sub(keybindings.registerDefault({ command: 'loader.openArchive', key: '', when: '!processing' }));
    sub(keybindings.registerDefault({ command: 'loader.openCurrentDirectory', key: '' }));
    const unlistenDragDrop = listen('tauri://drag-drop', (event) => {
      commands.executeCommand('settings.close');
      processPath(event.payload.paths);
    });
    sub(toDisposable(async () => (await unlistenDragDrop)()));
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const modelUrl = params.get('model');
      if (modelUrl) {
        processPath([modelUrl]);
      } else {
        invoke('startup_paths').then((paths) => {
          if (paths.length > 0) processPath(paths);
        });
      }
    }
    sub(spive.settings.registerGeneralSection({
      id: 'loader.options',
      tab: 'model',
      order: 50,
      checkboxes: [
        { key: 'loader.mergeSequential', labelKey: 'mergeSequential' },
        { key: 'loader.preferArchives', labelKey: 'preferArchives' },
      ],
    }));
    sub(spive.settings.registerGeneralSection({
      id: 'loader.pakKey',
      tab: 'decryption',
      order: 40,
      component: PakKeySettings,
      separator: false,
    }));
    sub(spive.settings.registerGeneralSection({
      id: 'loader.unityCnKey',
      tab: 'decryption',
      order: 45,
      component: UnityCnKeySettings,
      separator: false,
    }));
    sub(spive.settings.registerGeneralSection({
      id: 'loader.hcaKey',
      tab: 'decryption',
      order: 46,
      component: HcaKeySettings,
      separator: false,
    }));
    sub(spive.settings.registerGeneralSection({
      id: 'loader.managedDir',
      tab: 'decryption',
      order: 48,
      component: ManagedDirSettings,
      separator: false,
    }));
    sub(spive.settings.registerGeneralSection({
      id: 'loader.unityVersion',
      tab: 'decryption',
      order: 47,
      component: UnityVersionSettings,
      separator: false,
    }));
    for (const [part, order] of [['open', 20], ['url', 30], ['cache', 60]]) {
      sub(spive.settings.registerGeneralSection({
        id: `loader.${part}`,
        order,
        component: LoaderSettings,
        props: { part },
        separator: false,
      }));
    }
  },
};
