import { ContributionRegistry } from '../../platform/registry/registry.js';

class ViewRegistry extends ContributionRegistry {
  #version = $state(0);

  constructor() {
    super();
    this.onDidChange(() => { this.#version++; });
  }

  getViews(slot) {
    void this.#version;
    return this.getAll().filter((v) => v.slot === slot);
  }
}

export const viewRegistry = new ViewRegistry();
