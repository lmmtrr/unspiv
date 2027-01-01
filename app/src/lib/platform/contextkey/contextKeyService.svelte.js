import { Emitter } from '../event/emitter.js';
import { parseWhenClause } from './contextKeyExpr.js';

let values = $state({});

class ContextKeyService {
  #onDidChange = new Emitter();
  onDidChangeContext = this.#onDidChange.event;

  createKey(key, defaultValue) {
    this.set(key, defaultValue);
    return {
      set: (value) => this.set(key, value),
      get: () => this.get(key),
      reset: () => this.set(key, defaultValue),
    };
  }

  set(key, value) {
    if (values[key] === value) return;
    values[key] = value;
    this.#onDidChange.fire(key);
  }

  get(key) {
    return values[key];
  }

  match(when) {
    if (!when) return true;
    const compiled = typeof when === 'string' ? parseWhenClause(when) : when;
    return compiled.evaluate((key) => values[key]);
  }
}

export const contextKeyService = new ContextKeyService();
