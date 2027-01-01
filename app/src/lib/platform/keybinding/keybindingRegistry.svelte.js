import { parseWhenClause } from '../contextkey/contextKeyExpr.js';
import { loadSetting, saveSetting, removeSetting } from '../storage/storage.js';
import { toDisposable } from '../lifecycle/disposable.js';

const USER_KEYBINDINGS_KEY = 'unspiv.keybindings';
const LEGACY_KEY = 'unspiv_shortcuts';
const LEGACY_ACTION_TO_COMMAND = {
  prevScene: 'explorer.previousScene',
  nextScene: 'explorer.nextScene',
  prevAnim: 'playback.previousAnimation',
  nextAnim: 'playback.nextAnimation',
  exportImage: 'export.image',
  exportImageSeq: 'export.imageSequence',
  exportAnim: 'export.animation',
  toggleDialog: 'settings.toggle',
  addToList: 'sceneList.append',
  toggleSceneGrid: 'sceneGrid.toggle',
  exportModel: 'export.model',
  toggleFullscreen: 'window.toggleFullscreen',
};

function loadUserOverrides() {
  try {
    const saved = loadSetting(USER_KEYBINDINGS_KEY);
    if (saved) return JSON.parse(saved);
    const legacy = loadSetting(LEGACY_KEY);
    if (legacy) {
      const parsed = JSON.parse(legacy);
      const migrated = {};
      for (const [action, key] of Object.entries(parsed)) {
        const commandId = LEGACY_ACTION_TO_COMMAND[action];
        if (commandId) migrated[commandId] = key;
      }
      saveSetting(USER_KEYBINDINGS_KEY, JSON.stringify(migrated));
      return migrated;
    }
  } catch {}
  return {};
}

let userOverrides = $state(loadUserOverrides());
let defaults = $state([]);

class KeybindingRegistry {
  registerDefault(binding) {
    const entry = { ...binding, whenExpr: parseWhenClause(binding.when) };
    defaults.push(entry);
    return toDisposable(() => {
      const i = defaults.indexOf(entry);
      if (i !== -1) defaults.splice(i, 1);
    });
  }

  getEffectiveKey(commandId) {
    if (commandId in userOverrides) return userOverrides[commandId];
    return defaults.find((b) => b.command === commandId)?.key ?? '';
  }

  setUserKey(commandId, key) {
    if (key) {
      for (const b of defaults) {
        if (b.command !== commandId && this.getEffectiveKey(b.command) === key) {
          userOverrides[b.command] = '';
        }
      }
    }
    userOverrides[commandId] = key;
    saveSetting(USER_KEYBINDINGS_KEY, JSON.stringify(userOverrides));
  }

  resetAllUserKeys() {
    userOverrides = {};
    removeSetting(USER_KEYBINDINGS_KEY);
    removeSetting(LEGACY_KEY);
  }

  resolveAll() {
    return defaults.map((b) => ({ ...b, key: this.getEffectiveKey(b.command) }));
  }
}

export const keybindingRegistry = new KeybindingRegistry();
