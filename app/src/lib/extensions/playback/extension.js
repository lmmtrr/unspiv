import AnimationController from './AnimationController.svelte';
import { resume } from './resume.js';

export function togglePause(model) {
  if (model.playback.paused) {
    resume(model);
    return;
  }
  model.playback.paused = true;
  model.renderer?.setPaused(true);
}

function navigateExpression(model, delta) {
  const expressions = model.getExpressions();
  if (!expressions?.length) return;
  const index = expressions.findIndex((e) => e.value === model.selection.expression);
  const next = index < 0 ? (delta > 0 ? 0 : expressions.length - 1) : (index + delta + expressions.length) % expressions.length;
  model.setExpression(expressions[next].value);
}

export default {
  id: 'spive.playback',

  activate(context, spive) {
    const { commands, config, keybindings, model } = spive;
    const sub = (d) => context.subscriptions.add(d);
    config.define('playback.volume', { default: 1, type: 'number', min: 0, max: 1, storageKey: 'unspiv_playback_volume' });
    config.define('playback.muted', { default: false, type: 'boolean', storageKey: 'unspiv_playback_muted' });
    sub(commands.registerCommand({
      id: 'playback.previousAnimation',
      titleKey: 'shortcutPrevAnim',
      configurable: true,
      order: 20,
      handler: () => model.navigateAnimation(-1),
    }));
    sub(commands.registerCommand({
      id: 'playback.nextAnimation',
      titleKey: 'shortcutNextAnim',
      configurable: true,
      order: 21,
      handler: () => model.navigateAnimation(1),
    }));
    sub(commands.registerCommand({
      id: 'playback.togglePause',
      titleKey: 'shortcutTogglePause',
      configurable: true,
      order: 22,
      handler: () => togglePause(model),
    }));
    sub(commands.registerCommand({
      id: 'playback.previousExpression',
      titleKey: 'shortcutPrevExpression',
      configurable: true,
      order: 23,
      handler: () => navigateExpression(model, -1),
    }));
    sub(commands.registerCommand({
      id: 'playback.nextExpression',
      titleKey: 'shortcutNextExpression',
      configurable: true,
      order: 24,
      handler: () => navigateExpression(model, 1),
    }));
    sub(commands.registerCommand({
      id: 'playback.toggleSetupPose',
      titleKey: 'shortcutToggleSetupPose',
      configurable: true,
      order: 25,
      handler: () => model.toggleSetupPose(),
    }));
    sub(keybindings.registerDefault({ command: 'playback.previousExpression', key: '', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'playback.nextExpression', key: '', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'playback.toggleSetupPose', key: '', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'playback.previousAnimation', key: 'z', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'playback.nextAnimation', key: 'x', when: 'modelLoaded' }));
    sub(keybindings.registerDefault({ command: 'playback.togglePause', key: ' ', when: 'modelLoaded', preventDefault: true }));
    sub(spive.views.registerView({
      id: 'playback.controller',
      slot: 'workbench.overlay',
      order: 20,
      component: AnimationController,
    }));
  },
};
