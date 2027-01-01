import { loadSetting, saveSetting, removeSetting } from '../storage/storage.js';

const STORAGE_KEY = 'unspiv.modifierBindings';

export const MODIFIER_ACTIONS = ['pick', 'move', 'rotate', 'zoom'];

const DEFAULTS = { pick: 'ctrl', move: '', rotate: 'alt', zoom: 'shift' };

const KEY_NAMES = { ctrl: ['Control', 'Meta'], alt: ['Alt'], shift: ['Shift'] };

const HELD = {
  ctrl: (e) => e.ctrlKey || e.metaKey,
  alt: (e) => e.altKey,
  shift: (e) => e.shiftKey,
};

function load() {
  try {
    const saved = loadSetting(STORAGE_KEY);
    if (saved) return { ...DEFAULTS, ...JSON.parse(saved) };
  } catch {}
  return { ...DEFAULTS };
}

let bindings = $state(load());

export function modifierFromKey(key) {
  for (const [mod, names] of Object.entries(KEY_NAMES)) {
    if (names.includes(key)) return mod;
  }
  return null;
}

export function getModifier(action) {
  return bindings[action] ?? '';
}

export function setModifier(action, mod) {
  if (mod) {
    for (const other of MODIFIER_ACTIONS) {
      if (other !== action && bindings[other] === mod) bindings[other] = '';
    }
  }
  bindings[action] = mod;
  saveSetting(STORAGE_KEY, JSON.stringify(bindings));
}

export function resetModifiers() {
  bindings = { ...DEFAULTS };
  removeSetting(STORAGE_KEY);
}

export function isModifierHeld(action, e) {
  const mod = bindings[action];
  return !!mod && HELD[mod](e);
}

export function displayModifier(mod) {
  if (mod === 'ctrl') return 'Ctrl';
  if (mod === 'alt') return 'Alt';
  if (mod === 'shift') return 'Shift';
  return '—';
}
