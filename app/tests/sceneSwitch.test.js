import { expect, test } from 'bun:test';

globalThis.$state = Object.assign((value) => value, { raw: (value) => value, snapshot: (value) => value });
globalThis.$derived = Object.assign((value) => value, { by: (fn) => fn() });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
const { modelService } = await import('../src/lib/workbench/services/model.svelte.js');
const { rendererRegistry } = await import('../src/lib/workbench/contrib/rendererRegistry.js');

const waiting = new Map();
const canvas = { style: {} };

function fakeRenderer() {
  return {
    disposed: 0,
    load(_dir, scene) {
      this.scene = scene.name;
      return new Promise((resolve) => waiting.set(scene.name, resolve));
    },
    dispose() { this.disposed++; },
    getCanvas: () => canvas,
    getPropertyCategories: () => [],
    getAnimations: () => [],
    getExpressions: () => null,
    setAnimation() {},
  };
}

rendererRegistry.register({ id: 'fake', canHandle: () => true, create: fakeRenderer, preload: false });

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const scenesOf = (...names) => ({ 'root/': names.map((name) => ({ name, mainExt: '', files: [] })) });

test('a scene picked during the first load is ready before the dropped load ends', async () => {
  const opened = modelService.openScenes(scenesOf('heavy', 'light'));
  await settle();
  const selected = modelService.selectScene(1);
  await settle();
  expect(modelService.initialized).toBe(false);
  waiting.get('light')();
  await selected;
  expect(modelService.initialized).toBe(true);
  expect(modelService.renderer.scene).toBe('light');
  waiting.get('heavy')();
  await opened;
  expect(modelService.initialized).toBe(true);
  expect(modelService.renderer.scene).toBe('light');
  expect(modelService.renderer.disposed).toBe(0);
});

test('a dropped first load does not mark the next scene as ready', async () => {
  const opened = modelService.openScenes(scenesOf('slow', 'next'));
  await settle();
  const selected = modelService.selectScene(1);
  await settle();
  waiting.get('slow')();
  await opened;
  expect(modelService.initialized).toBe(false);
  waiting.get('next')();
  await selected;
  expect(modelService.initialized).toBe(true);
});

test('a cleared animation is kept between models but never empties an asset', async () => {
  const shown = [];
  const create = (id, hasSetupPose) => () => ({
    ...fakeRenderer(),
    hasSetupPose,
    load: async () => {},
    getAnimations: () => [{ name: 'idle', value: '0' }],
    setAnimation: (value) => shown.push(`${id}:${value}`),
  });
  const providers = ['model', 'asset'].map((id) => rendererRegistry.register({ id, order: -1, canHandle: (scene) => scene.name.startsWith(id), create: create(id, id === 'model'), preload: false }));
  await modelService.openScenes(scenesOf('model1', 'asset', 'model2'));
  modelService.toggleSetupPose();
  await modelService.selectScene(1);
  modelService.toggleSetupPose();
  await modelService.selectScene(2);
  modelService.toggleSetupPose();
  expect(shown).toEqual(['model:0', 'model:', 'asset:0', 'model:', 'model:0']);
  providers.forEach((provider) => provider?.dispose?.());
});

test('a refreshed list keeps the shown model, the search and the picked variant', async () => {
  const provider = rendererRegistry.register({ id: 'quick', order: -1, canHandle: (scene) => scene.name.startsWith('quick'), create: () => ({ ...fakeRenderer(), async load(_dir, scene) { this.scene = scene.name; } }), preload: false });
  await modelService.openScenes(scenesOf('quick1', 'quick2'));
  await modelService.selectScene(1);
  modelService.directories.sceneFilter = 'quick';
  modelService.currentScene().variant = 2;
  const { renderer } = modelService;
  expect(await modelService.refreshScenes(scenesOf('quick0', 'quick1', 'quick2'))).toBe(true);
  expect(modelService.renderer).toBe(renderer);
  expect(renderer.disposed).toBe(0);
  expect(modelService.currentScene()).toMatchObject({ name: 'quick2', variant: 2 });
  expect(modelService.directories.sceneFilter).toBe('quick');
  await modelService.refreshScenes(scenesOf('quick0', 'quick1'));
  expect(renderer.disposed).toBe(1);
  expect(modelService.renderer.scene).toBe('quick0');
  expect(await modelService.refreshScenes({})).toBe(false);
  expect(modelService.scenes().length).toBe(2);
  provider?.dispose?.();
});
