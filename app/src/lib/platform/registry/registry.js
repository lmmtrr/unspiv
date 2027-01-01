import { Emitter } from '../event/emitter.js';
import { toDisposable } from '../lifecycle/disposable.js';

export class ContributionRegistry {
  #entries = [];
  #onDidChange = new Emitter();
  onDidChange = this.#onDidChange.event;

  register(entry) {
    this.#entries.push(entry);
    this.#entries.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    this.#onDidChange.fire();
    return toDisposable(() => {
      const i = this.#entries.indexOf(entry);
      if (i !== -1) {
        this.#entries.splice(i, 1);
        this.#onDidChange.fire();
      }
    });
  }

  getAll() {
    return [...this.#entries];
  }

  getById(id) {
    return this.#entries.find((e) => e.id === id);
  }
}
