import { ContributionRegistry } from '../../platform/registry/registry.js';

class ReactiveRegistry extends ContributionRegistry {
  #version = $state(0);

  constructor() {
    super();
    this.onDidChange(() => { this.#version++; });
  }

  getAllReactive() {
    void this.#version;
    return this.getAll();
  }
}

export const settingsTabRegistry = new ReactiveRegistry();

export const settingsGeneralSectionRegistry = new ReactiveRegistry();
