import { join } from '@tauri-apps/api/path';
import { mkdir } from '@tauri-apps/plugin-fs';
import { sanitizeFilename } from '../../base/utils.js';
import { exportImage, exportAnimation, exportImageSequence, scanAnimationTrim } from './exporter.js';
import { exportModelFiles } from './modelExporter.js';
import { defineExportSettings } from './exportState.svelte.js';
import ExportTab from './ExportTab.svelte';
import ExportQueue from './ExportQueue.svelte';
import ExportContextMenu from './ExportContextMenu.svelte';
import { openExportDirectory } from '../../workbench/services/files.js';

export default {
  id: 'spive.export',

  activate(context, spive) {
    const { commands, keybindings, model } = spive;
    const sub = (d) => context.subscriptions.add(d);
    defineExportSettings();
    const workerExportable = () => model.renderer?.capturesFrames ?? model.renderer?.rendererType !== 'ugui';
    function currentTexts() {
      const name = model.getSceneText();
      const sceneText = model.currentSource().scene?.binaryFile ? name.replace(/(?<=.)\.[^.]+$/, '') : name;
      const animText = model.getSelectedAnimationText() || model.getSelectedExpressionText() || '';
      const animValue = model.selection.animation || '';
      const exprValue = model.selection.expression || '';
      return { sceneText, animText, animValue, exprValue };
    }
    sub(commands.registerCommand({
      id: 'export.image',
      menu: 'export',
      titleKey: 'shortcutExportImage',
      configurable: true,
      order: 30,
      handler: () => {
        if (!model.initialized) return;
        const { sceneText } = currentTexts();
        const animText = model.getSelectedAnimationText() || model.getSelectedExpressionText() || '';
        exportImage(sceneText, animText);
      },
    }));
    sub(commands.registerCommand({
      id: 'export.imageSequence',
      menu: 'export',
      titleKey: 'shortcutExportImageSeq',
      configurable: true,
      order: 31,
      handler: async () => {
        if (!model.initialized) return;
        if (!workerExportable()) return;
        const { sceneText, animText, animValue, exprValue } = currentTexts();
        const safeName = animText ? animText.split('.')[0] : 'sequence';
        const exportBaseDir = await spive.files.getExportDirectory();
        const folderName = `${sanitizeFilename(sceneText)}_${sanitizeFilename(safeName)}`;
        const targetDir = await join(exportBaseDir, folderName);
        try {
          await mkdir(targetDir, { recursive: true });
        } catch (err) {
          console.error('Failed to create export directory:', err);
        }
        exportImageSequence(targetDir, sceneText, animText, animValue, exprValue);
      },
    }));
    sub(commands.registerCommand({
      id: 'export.scanTrimRange',
      handler: () => {
        if (!model.initialized || !workerExportable()) return;
        const { sceneText, animText, animValue, exprValue } = currentTexts();
        return scanAnimationTrim(sceneText, animText, animValue, exprValue);
      },
    }));
    sub(commands.registerCommand({
      id: 'export.animation',
      menu: 'export',
      titleKey: 'shortcutExportAnim',
      configurable: true,
      order: 32,
      handler: () => {
        if (!model.initialized) return;
        if (!workerExportable()) return;
        const { sceneText, animText, animValue, exprValue } = currentTexts();
        exportAnimation(sceneText, animText, animValue, exprValue);
      },
    }));
    sub(commands.registerCommand({
      id: 'export.model',
      menu: 'export',
      titleKey: 'shortcutExportModel',
      configurable: true,
      order: 33,
      handler: () => {
        if (!model.initialized) return;
        exportModelFiles(model.getSceneText());
      },
    }));
    sub(commands.registerCommand({
      id: 'export.bundles',
      menu: 'export',
      titleKey: 'shortcutExportBundles',
      configurable: true,
      order: 34,
      handler: () => {
        if (!model.initialized) return;
        exportModelFiles(model.getSceneText(), 'exportBundles');
      },
    }));
    sub(commands.registerCommand({
      id: 'export.openDirectory',
      titleKey: 'shortcutOpenExportDirectory',
      configurable: true,
      order: 36,
      handler: () => openExportDirectory(),
    }));
    const settingResets = [
      { id: 'export.resetMarginX', titleKey: 'shortcutResetExportMarginX', order: 37, keys: ['export.marginX'] },
      { id: 'export.resetMarginY', titleKey: 'shortcutResetExportMarginY', order: 38, keys: ['export.marginY'] },
      { id: 'export.resetMargin', titleKey: 'shortcutResetExportMargin', order: 39, keys: ['export.marginX', 'export.marginY'] },
      { id: 'export.resetScale', titleKey: 'shortcutResetExportScale', order: 39.5, keys: ['export.scale'] },
    ];
    for (const { id, titleKey, order, keys } of settingResets) {
      sub(commands.registerCommand({
        id,
        titleKey,
        configurable: true,
        order,
        handler: () => {
          for (const key of keys) spive.config.set(key, spive.config.getDefault(key));
          spive.notifications.showNotification(spive.i18n.t(titleKey), 'info', 1500);
        },
      }));
      sub(keybindings.registerDefault({ command: id, key: '' }));
    }
    sub(keybindings.registerDefault({ command: 'export.openDirectory', key: '' }));
    sub(keybindings.registerDefault({ command: 'export.image', key: 'e', when: "modelLoaded && (rendererType != 'assets' || assetExport == 'image')" }));
    sub(keybindings.registerDefault({ command: 'export.model', key: 'r', when: "modelLoaded && rendererType != 'ugui' && (rendererType != 'assets' || assetExport != '')" }));
    sub(keybindings.registerDefault({ command: 'export.bundles', key: 'g', when: "modelLoaded && hasBundles" }));
    sub(keybindings.registerDefault({ command: 'export.imageSequence', key: 'd', when: "modelLoaded && rendererType != 'ugui' && (rendererType != 'assets' || assetFrames)" }));
    sub(keybindings.registerDefault({ command: 'export.animation', key: 'c', when: "modelLoaded && rendererType != 'ugui' && (rendererType != 'assets' || assetFrames)" }));
    sub(spive.settings.registerTab({
      id: 'export',
      order: 20,
      titleKey: 'tabExport',
      component: ExportTab,
      wide: true,
    }));
    sub(spive.views.registerView({
      id: 'export.queue',
      slot: 'workbench.overlay',
      order: 30,
      component: ExportQueue,
    }));
    sub(spive.views.registerView({
      id: 'export.contextMenu',
      slot: 'workbench.overlay',
      order: 95,
      component: ExportContextMenu,
    }));
  },
};
