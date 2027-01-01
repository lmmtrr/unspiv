import { loadSetting, saveSetting, removeSetting } from '../storage/storage.js';

const STORAGE_KEY = 'unspiv.contextMenuItems';

function load() {
  try {
    const saved = loadSetting(STORAGE_KEY);
    if (saved) return JSON.parse(saved);
  } catch {}
  return {};
}

let overrides = $state(load());

export function isInContextMenu(command) {
  return overrides[command.id] ?? command.menu === 'export';
}

export function setInContextMenu(command, shown) {
  if (shown === (command.menu === 'export')) delete overrides[command.id];
  else overrides[command.id] = shown;
  saveSetting(STORAGE_KEY, JSON.stringify(overrides));
}

export function resetContextMenuItems() {
  overrides = {};
  removeSetting(STORAGE_KEY);
}
