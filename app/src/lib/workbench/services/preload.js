import { sceneKey } from './sceneKey.js';

class PreloadManager {
  #factory = null;
  #preloaded = null;
  #loadingPromise = null;
  #loadingKey = '';
  #loadingRenderer = null;
  #currentLoadId = 0;

  setFactory(factory) {
    this.#factory = factory;
  }

  getKey(dirName, scene) {
    if (!dirName || !scene) return '';
    return `${dirName}::${sceneKey(scene)}`;
  }

  async triggerPreload(dirName, nextScene) {
    if (!dirName || !nextScene) {
      this.clear();
      return;
    }
    const key = this.getKey(dirName, nextScene);
    if (this.#preloaded?.key === key) return;
    this.clear();
    const loadId = ++this.#currentLoadId;
    const isPreload = true;
    const loadingPromise = (async () => {
      let renderer = null;
      try {
        const created = await this.#factory?.(dirName, nextScene);
        if (!created) return;
        renderer = created.renderer;
        if (this.#currentLoadId !== loadId) {
          renderer.dispose();
          return;
        }
        this.#loadingRenderer = renderer;
        await renderer.load(created.dir, created.scene, { isPreload });
        if (this.#currentLoadId === loadId) {
          this.#preloaded = {
            key,
            dirName,
            sceneName: nextScene.name,
            renderer
          };
        } else if (!renderer._preloadDisposed) {
          renderer._preloadDisposed = true;
          renderer.dispose();
        }
      } catch (err) {
        if (this.#currentLoadId === loadId) {
          console.warn('[PreloadManager] Failed to preload next scene:', err);
        }
        if (renderer && !renderer._preloadDisposed) {
          renderer._preloadDisposed = true;
          renderer.dispose();
        }
      } finally {
        if (this.#currentLoadId === loadId) {
          this.#loadingPromise = null;
          this.#loadingKey = '';
          this.#loadingRenderer = null;
        }
      }
    })();
    this.#loadingPromise = loadingPromise;
    this.#loadingKey = key;
  }

  async consumePreloaded(dirName, scene) {
    const key = this.getKey(dirName, scene);
    if (!key) return null;
    if (this.#loadingPromise && this.#loadingKey === key) {
      await this.#loadingPromise;
    }
    if (this.#preloaded && this.#preloaded.key === key) {
      const { renderer } = this.#preloaded;
      this.#preloaded = null;
      return renderer;
    }
    this.clear();
    return null;
  }

  clear() {
    this.#currentLoadId++;
    if (this.#preloaded?.renderer) {
      try {
        this.#preloaded.renderer.dispose();
      } catch (e) {
        console.error('[PreloadManager] Error disposing preloaded renderer:', e);
      }
    }
    this.#preloaded = null;
    if (this.#loadingRenderer) {
      try {
        if (typeof this.#loadingRenderer.abort === 'function') {
          this.#loadingRenderer.abort();
        } else if (!this.#loadingRenderer._preloadDisposed) {
          this.#loadingRenderer._preloadDisposed = true;
          this.#loadingRenderer.dispose();
        }
      } catch (e) {
        console.error('[PreloadManager] Error aborting preload:', e);
      }
    }
    this.#loadingRenderer = null;
    this.#loadingPromise = null;
    this.#loadingKey = '';
  }
}

export const preloadManager = new PreloadManager();
