import { ContributionRegistry } from '../../platform/registry/registry.js';

class RendererRegistry extends ContributionRegistry {
  resolve(scene) {
    for (const provider of this.getAll()) {
      try {
        if (provider.canHandle(scene)) return provider;
      } catch (e) {
        console.error(`[renderers] canHandle 失敗: ${provider.id}`, e);
      }
    }
    return null;
  }
}

export const rendererRegistry = new RendererRegistry();
