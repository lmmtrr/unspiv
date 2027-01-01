import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { extensionRegistry } from '../platform/extensions/extensionRegistry.js';
import { commandRegistry } from '../platform/commands/commandRegistry.js';
import { keybindingRegistry } from '../platform/keybinding/keybindingRegistry.svelte.js';
import { spive } from './api.js';

import viewerExtension from '../extensions/viewer/extension.js';
import spineExtension from '../extensions/spine/extension.js';
import live2dExtension from '../extensions/live2d/extension.js';
import uguiExtension from '../extensions/ugui/extension.js';
import catalogExtension from '../extensions/catalog/extension';
import model3dExtension from '../extensions/model3d/extension';
import assetViewExtension from '../extensions/asset-view/extension';
import modelLoaderExtension from '../extensions/model-loader/extension.js';
import sceneExplorerExtension from '../extensions/scene-explorer/extension.js';
import playbackExtension from '../extensions/playback/extension.js';
import exportExtension from '../extensions/export/extension.js';
import sceneListExtension from '../extensions/scene-list/extension.js';
import sceneGridExtension from '../extensions/scene-grid/extension.js';
import settingsUiExtension from '../extensions/settings-ui/extension.js';

const BUILTIN_EXTENSIONS = [
  viewerExtension,
  spineExtension,
  live2dExtension,
  uguiExtension,
  model3dExtension,
  assetViewExtension,
  catalogExtension,
  modelLoaderExtension,
  sceneExplorerExtension,
  playbackExtension,
  exportExtension,
  sceneListExtension,
  sceneGridExtension,
  settingsUiExtension,
];

let started = false;

export function startWorkbench() {
  if (started) return;
  started = true;
  invoke('session_reset').catch(() => {});
  if (typeof window !== 'undefined') {
    window.__TAURI__ = window.__TAURI__ || {};
    window.__TAURI__.core = window.__TAURI__.core || {};
    window.__TAURI__.core.convertFileSrc = convertFileSrc;
  }
  commandRegistry.registerCommand({
    id: 'workbench.quit',
    handler: () => getCurrentWindow().close(),
  });
  for (const key of ['ctrl+w', 'ctrl+q', 'meta+w', 'meta+q']) {
    keybindingRegistry.registerDefault({ command: 'workbench.quit', key, preventDefault: true });
  }
  commandRegistry.registerCommand({
    id: 'window.toggleFullscreen',
    titleKey: 'shortcutToggleFullscreen',
    configurable: true,
    order: 90,
    handler: () => spive.window.toggleFullscreen(),
  });
  commandRegistry.registerCommand({
    id: 'window.exitFullscreen',
    handler: () => spive.window.exitFullscreen(),
  });
  keybindingRegistry.registerDefault({ command: 'window.toggleFullscreen', key: 'F11', preventDefault: true });
  keybindingRegistry.registerDefault({ command: 'window.exitFullscreen', key: 'Escape' });
  if (import.meta.env.DEV && typeof window !== 'undefined') installLogForwarding();
  for (const extension of BUILTIN_EXTENSIONS) {
    extensionRegistry.register(extension);
  }
  extensionRegistry.activateAll(spive);
  if (typeof window !== 'undefined') {
    window.__SPIVE__ = spive;
    window.__GET_RENDERER__ = () => spive.model.renderer;
  }
}

function describe(value) {
  if (value?.stack) return value.stack;
  if (typeof value !== 'object' || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function installLogForwarding() {
  const forward = (level, message) => invoke('frontend_log', { level, message: String(message) }).catch(() => {});
  window.addEventListener('error', (e) => forward('error', `${e.message} @ ${e.filename}:${e.lineno}:${e.colno}${e.error?.stack ? `\n${e.error.stack}` : ''}`));
  window.addEventListener('unhandledrejection', (e) => forward('rejection', describe(e.reason)));
  const consoleError = console.error.bind(console);
  console.error = (...args) => {
    consoleError(...args);
    forward('error', args.map(describe).join(' '));
  };
  window.__UNSPIV_LOG__ = forward;
}
