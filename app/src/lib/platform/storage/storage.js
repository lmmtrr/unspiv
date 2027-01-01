import { storage } from './persistentStorage.js';

export { storage };

export function saveSetting(key, value) {
  storage.setItem(key, value);
}

export function loadSetting(key, defaultValue = null) {
  return storage.getItem(key) ?? defaultValue;
}

export function removeSetting(key) {
  storage.removeItem(key);
}
