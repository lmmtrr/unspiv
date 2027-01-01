import { commandRegistry } from '../platform/commands/commandRegistry.js';
import { contextKeyService } from '../platform/contextkey/contextKeyService.svelte.js';
import { keybindingRegistry } from '../platform/keybinding/keybindingRegistry.svelte.js';
import { viewRegistry } from './contrib/viewRegistry.svelte.js';
import { settingsTabRegistry, settingsGeneralSectionRegistry } from './contrib/settingsRegistry.svelte.js';
import { rendererRegistry } from './contrib/rendererRegistry.js';
import { configService } from './services/config.svelte.js';
import { t, describeError, getLocale, setLocale, registerMessages } from './services/i18n.svelte.js';
import { showNotification, getNotifications } from './services/notifications.svelte.js';
import { modelService } from './services/model.svelte.js';
import { viewState } from './services/viewState.svelte.js';
import * as files from './services/files.js';
import * as windowService from './services/window.js';
import { exportQueue } from './services/exportQueue.svelte.js';

export const spive = {
  commands: {
    registerCommand: (descriptor) => commandRegistry.registerCommand(descriptor),
    executeCommand: (id, ...args) => commandRegistry.executeCommand(id, ...args),
    getCommand: (id) => commandRegistry.getCommand(id),
    getCommands: () => commandRegistry.getCommands(),
  },

  contextKeys: contextKeyService,

  keybindings: keybindingRegistry,

  views: {
    registerView: (view) => viewRegistry.register(view),
  },

  settings: {
    registerTab: (tab) => settingsTabRegistry.register(tab),
    registerGeneralSection: (section) => settingsGeneralSectionRegistry.register(section),
  },

  renderers: {
    registerProvider: (provider) => rendererRegistry.register(provider),
    getProviders: () => rendererRegistry.getAll(),
    resolve: (scene) => rendererRegistry.resolve(scene),
  },

  config: configService,

  i18n: { t, describeError, getLocale, setLocale, registerMessages },

  notifications: { show: showNotification, showNotification, getAll: getNotifications },

  model: modelService,

  view: viewState,

  files,

  window: windowService,

  exportQueue,
};
