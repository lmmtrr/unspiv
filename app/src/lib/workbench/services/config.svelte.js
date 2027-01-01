import { loadSetting, saveSetting, removeSetting } from '../../platform/storage/storage.js';
import { Emitter } from '../../platform/event/emitter.js';

let values = $state({});
const definitions = new Map();
const onDidChangeEmitter = new Emitter();

function parseValue(def, raw) {
  if (raw == null) return def.default;
  if (def.type === 'boolean') return raw === 'true' || raw === true;
  if (def.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return def.default;
    return Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, n));
  }
  if (def.enum && !def.enum.includes(raw)) return def.default;
  return raw;
}

export const configService = {
  onDidChange: onDidChangeEmitter.event,

  define(key, definition) {
    definitions.set(key, definition);
    const raw = definition.storageKey ? loadSetting(definition.storageKey, null) : null;
    values[key] = parseValue(definition, raw);
  },

  get(key) {
    return values[key];
  },

  getDefault(key) {
    return definitions.get(key)?.default;
  },

  set(key, value) {
    values[key] = value;
    const def = definitions.get(key);
    if (def?.storageKey) {
      if (def.type === 'number' && !Number.isFinite(value)) {
      } else if (value === '' || value == null) removeSetting(def.storageKey);
      else saveSetting(def.storageKey, String(value));
    }
    onDidChangeEmitter.fire(key);
  },
};
