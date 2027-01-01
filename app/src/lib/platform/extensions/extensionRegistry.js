import { DisposableStore } from '../lifecycle/disposable.js';

class ExtensionRegistry {
  #extensions = new Map();

  register(manifest) {
    if (!manifest?.id || typeof manifest.activate !== 'function') {
      throw new Error('拡張機能には id と activate(context) が必要です');
    }
    if (this.#extensions.has(manifest.id)) {
      console.warn(`[extensions] '${manifest.id}' は既に登録されています`);
      return;
    }
    this.#extensions.set(manifest.id, {
      manifest,
      active: false,
      subscriptions: new DisposableStore(),
    });
  }

  async activateAll(api) {
    for (const [id, entry] of this.#extensions) {
      if (entry.active) continue;
      const context = { subscriptions: entry.subscriptions, extensionId: id };
      try {
        await entry.manifest.activate(context, api);
        entry.active = true;
        console.debug(`[extensions] activated: ${id}`);
      } catch (e) {
        console.error(`[extensions] '${id}' の activate に失敗しました`, e);
      }
    }
  }

  async deactivate(id) {
    const entry = this.#extensions.get(id);
    if (!entry?.active) return;
    try { await entry.manifest.deactivate?.(); } catch (e) { console.error(e); }
    entry.subscriptions.dispose();
    entry.active = false;
  }

  getAll() {
    return [...this.#extensions.keys()];
  }
}

export const extensionRegistry = new ExtensionRegistry();
