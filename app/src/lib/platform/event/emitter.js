import { toDisposable } from '../lifecycle/disposable.js';

export class Emitter {
  #listeners = new Set();

  event = (listener, disposables) => {
    this.#listeners.add(listener);
    const d = toDisposable(() => this.#listeners.delete(listener));
    disposables?.add(d);
    return d;
  };

  fire(payload) {
    for (const listener of [...this.#listeners]) {
      try { listener(payload); } catch (e) { console.error('[emitter] listener failed', e); }
    }
  }

  dispose() {
    this.#listeners.clear();
  }
}
