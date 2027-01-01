export function toDisposable(fn) {
  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      fn();
    },
  };
}

export class DisposableStore {
  #items = new Set();
  #disposed = false;

  add(disposable) {
    if (!disposable) return disposable;
    if (this.#disposed) {
      disposable.dispose();
    } else {
      this.#items.add(disposable);
    }
    return disposable;
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const item of this.#items) {
      try { item.dispose(); } catch (e) { console.error(e); }
    }
    this.#items.clear();
  }
}
