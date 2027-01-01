import { sceneKey } from './sceneKey.js';
import { sceneKind } from '../../base/sceneIcons.js';
import { rendererRegistry } from '../contrib/rendererRegistry.js';
import { contextKeyService } from '../../platform/contextkey/contextKeyService.svelte.js';
import { Emitter } from '../../platform/event/emitter.js';
import { filterSceneIndices, findIdleAnimation, initialHiddenCategories } from '../../base/utils.js';
import { preloadManager } from './preload.js';
import { showNotification } from './notifications.svelte.js';
import { describeError, t } from './i18n.svelte.js';
import { trackLoadProgress } from './loadProgress.svelte.js';

const STAGE_SHARE = 0.8;

let initialized = $state(false);
let processing = $state(false);
let sceneFiles = $state.raw(null);
let listState = $state({ selectedDir: '', selectedScene: 0, sceneFilter: '', hiddenCategories: [] });
const directories = {
  get files() { return sceneFiles; },
  set files(v) { sceneFiles = v; },
  get selectedDir() { return listState.selectedDir; },
  set selectedDir(v) { listState.selectedDir = v; },
  get selectedScene() { return listState.selectedScene; },
  set selectedScene(v) { listState.selectedScene = v; },
  get sceneFilter() { return listState.sceneFilter; },
  set sceneFilter(v) { listState.sceneFilter = v; },
  get hiddenCategories() { return listState.hiddenCategories; },
  set hiddenCategories(v) { listState.hiddenCategories = v; },
};
let propertyCategory = $state('parameters');
let playback = $state({
  paused: false,
  seeking: false,
  seekProgress: 0,
  currentTime: 0,
  duration: 0,
  speed: 1.0,
});
let selection = $state({
  animation: '',
  animationName: '',
  lastAnimation: '',
  expression: '',
});
let propertiesVersion = $state(0);
let modelVersion = $state(0);

let renderer = $state.raw(null);
let setupPoseChosen = false;
let autoAnimation = null;
let loadingRenderers = [];
let currentLoadId = 0;
let canvasHost = null;

const ctxModelLoaded = contextKeyService.createKey('modelLoaded', false);
const ctxProcessing = contextKeyService.createKey('processing', false);
const ctxRendererType = contextKeyService.createKey('rendererType', '');
const ctxHasBundles = contextKeyService.createKey('hasBundles', false);

const sceneResolvers = [];
const resolvedSources = new Map();
let loadedSource = null;

const onDidOpenScenesEmitter = new Emitter();
const onWillDisposeModelEmitter = new Emitter();
const onDidCreateRendererEmitter = new Emitter();
const onDidLoadModelEmitter = new Emitter();

function attachCanvas(r) {
  const canvas = r.getCanvas();
  if (canvasHost && !canvasHost.contains(canvas)) {
    canvasHost.appendChild(canvas);
  }
}

function detachCanvas(r) {
  const canvas = r.getCanvas();
  if (canvasHost?.contains(canvas)) {
    canvasHost.removeChild(canvas);
  }
}

function currentScenes() {
  return directories.files?.[directories.selectedDir] || [];
}

function sceneIndexAfter(selectedScene, delta) {
  const { sceneFilter, hiddenCategories } = directories;
  const indices = filterSceneIndices(currentScenes(), sceneFilter, hiddenCategories);
  const pos = indices.indexOf(selectedScene);
  if (indices.length === 0 || (pos !== -1 && indices.length === 1)) return -1;
  let newPos;
  if (pos !== -1) {
    newPos = (pos + delta + indices.length) % indices.length;
  } else if (delta > 0) {
    newPos = Math.max(0, indices.findIndex((i) => i > selectedScene));
  } else {
    newPos = indices.findLastIndex((i) => i < selectedScene);
    if (newPos === -1) newPos = indices.length - 1;
  }
  return indices[newPos];
}

function notifyLoadFailed(scene, error) {
  const name = scene?.name?.split('/').filter(Boolean).pop() || scene?.name || '';
  const message = describeError(error);
  showNotification(t('modelLoadFailed', { name, error: message }), 'error', 6000);
}

function chooseInitialAnimation(animations, previousAnimationName, keepSetupPose) {
  const match = !keepSetupPose && previousAnimationName
    ? animations.find((a) => a.name === previousAnimationName)
    : null;
  if (match) return match.value;
  const loaded = animations.filter((a) => !a.deferred);
  const autoCandidates = loaded.length > 0 ? loaded : animations.filter((a) => a.fits && !a.shared);
  if (keepSetupPose || autoCandidates.length === 0) return '';
  const idle = findIdleAnimation(autoCandidates);
  return idle ? idle.value : autoCandidates[0].value;
}

export const modelService = {
  get initialized() { return initialized; },
  set initialized(v) { initialized = v; ctxModelLoaded.set(v); },
  get processing() { return processing; },
  set processing(v) { processing = v; ctxProcessing.set(v); },
  get directories() { return directories; },
  get propertyCategory() { return propertyCategory; },
  set propertyCategory(v) { propertyCategory = v; },
  get playback() { return playback; },
  get selection() { return selection; },
  get renderer() { return renderer; },
  get hasSetupPose() { return renderer?.hasSetupPose !== false; },
  get modelVersion() { return modelVersion; },
  get propertiesVersion() { return propertiesVersion; },

  onDidOpenScenes: onDidOpenScenesEmitter.event,
  onWillDisposeModel: onWillDisposeModelEmitter.event,
  onDidCreateRenderer: onDidCreateRendererEmitter.event,
  onDidLoadModel: onDidLoadModelEmitter.event,

  setCanvasHost(el) {
    canvasHost = el;
  },

  resolveProvider(scene) {
    return rendererRegistry.resolve(scene);
  },

  registerSceneResolver(resolver) {
    sceneResolvers.push(resolver);
    return {
      dispose() {
        const i = sceneResolvers.indexOf(resolver);
        if (i !== -1) sceneResolvers.splice(i, 1);
      },
    };
  },

  async resolveSource(dir, scene, { purpose = 'thumbnail', onProgress = undefined } = {}) {
    const key = `${dir}::${sceneKey(scene)}::${purpose}`;
    const hit = resolvedSources.get(key);
    if (hit) {
      if (onProgress) {
        hit.listeners.add(onProgress);
        if (hit.ratio !== null) onProgress(hit.ratio);
      }
      return hit.pending;
    }
    const entry = { pending: null, listeners: new Set(onProgress ? [onProgress] : []), ratio: null };
    const report = (ratio) => {
      entry.ratio = ratio;
      entry.listeners.forEach((listener) => listener(ratio));
    };
    const pending = (async () => {
      for (const resolver of sceneResolvers) {
        const res = await resolver(dir, scene, { purpose, onProgress: report });
        if (res) return res;
      }
      return { dir, scene };
    })();
    entry.pending = pending;
    resolvedSources.set(key, entry);
    const forget = () => {
      if (resolvedSources.get(key) === entry) resolvedSources.delete(key);
    };
    pending.then(forget, forget);
    return pending;
  },

  currentSource() {
    const scene = this.currentScene();
    if (loadedSource && scene && loadedSource.of === sceneKey(scene)) return loadedSource;
    return { dir: directories.selectedDir, scene };
  },

  createRenderer(scene, purpose = 'main') {
    const provider = rendererRegistry.resolve(scene);
    if (!provider) return null;
    const r = provider.create(false);
    r.rendererType = r.rendererType ?? provider.id;
    onDidCreateRendererEmitter.fire({ renderer: r, provider, scene, purpose });
    return r;
  },

  scenes() {
    return currentScenes();
  },

  currentScene() {
    const scenes = currentScenes();
    const i = directories.selectedScene;
    return i >= 0 && i < scenes.length ? scenes[i] : null;
  },

  currentProvider() {
    const { scene } = this.currentSource();
    return scene ? rendererRegistry.resolve(scene) : null;
  },

  getSceneText() {
    const name = this.currentScene()?.name || '';
    return name ? name.split('/').filter(Boolean).pop().replace(/^​/, '') : 'scene';
  },

  notifyPropertiesChanged() {
    propertiesVersion++;
  },

  resetPlayback() {
    playback = { paused: false, seeking: false, seekProgress: 0, currentTime: 0, duration: 0, speed: 1.0 };
  },

  async openScenes(dirFiles) {
    const rootDir = Object.keys(dirFiles)[0];
    if (!rootDir) return false;
    this.initialized = false;
    setupPoseChosen = false;
    onDidOpenScenesEmitter.fire(dirFiles);
    resolvedSources.clear();
    sceneFiles = dirFiles;
    const scenes = dirFiles[rootDir] ?? [];
    const hiddenCategories = initialHiddenCategories(scenes);
    const shown = filterSceneIndices(scenes, '', hiddenCategories);
    const selectedScene = shown.find((i) => !scenes[i].catalogEntry?.besideModel) ?? shown[0] ?? 0;
    listState = { selectedDir: rootDir, selectedScene, sceneFilter: '', hiddenCategories };
    this.disposeModel();
    await this.loadCurrentScene();
    return true;
  },

  async refreshScenes(dirFiles) {
    const rootDir = Object.keys(dirFiles)[0];
    if (!rootDir) return false;
    const before = currentScenes();
    const current = this.currentScene();
    const known = new Map(before.map((scene) => [sceneKey(scene), scene]));
    const scenes = dirFiles[rootDir] ?? [];
    for (const scene of scenes) {
      const { variant, diffStatus } = known.get(sceneKey(scene)) ?? {};
      if (variant !== undefined) scene.variant = variant;
      if (diffStatus !== undefined) scene.diffStatus = diffStatus;
    }
    const kinds = new Set(before.map(sceneKind));
    const hiddenCategories = [...directories.hiddenCategories, ...initialHiddenCategories(scenes).filter((kind) => !kinds.has(kind))];
    const { sceneFilter } = directories;
    const kept = current ? scenes.findIndex((scene) => sceneKey(scene) === sceneKey(current)) : -1;
    const selectedScene = kept !== -1 ? kept : filterSceneIndices(scenes, sceneFilter, hiddenCategories)[0] ?? 0;
    sceneFiles = dirFiles;
    listState = { selectedDir: rootDir, selectedScene, sceneFilter, hiddenCategories };
    preloadManager.clear();
    if (kept === -1) await this.reload();
    return true;
  },

  async selectScene(index) {
    directories.selectedScene = index;
    this.disposeModel(false);
    await this.loadCurrentScene();
  },

  navigateScene(delta) {
    const index = sceneIndexAfter(directories.selectedScene, delta);
    if (index !== -1) this.selectScene(index);
  },

  getAnimations() {
    return renderer?.getAnimations() ?? [];
  },

  getExpressions() {
    return renderer?.getExpressions() ?? null;
  },

  setAnimation(value) {
    autoAnimation = null;
    selection.animation = value;
    if (value !== '' && this.hasSetupPose) {
      selection.lastAnimation = value;
      setupPoseChosen = false;
    }
    const anim = this.getAnimations().find((a) => a.value === value);
    selection.animationName = anim ? anim.name : value;
    renderer?.setAnimation(value);
    if (playback.paused) {
      playback.seekProgress = 0;
      requestAnimationFrame(() => renderer?.seekAnimation(0));
    }
    this.notifyPropertiesChanged();
  },

  setExpression(value) {
    selection.expression = value;
    renderer?.setExpression(value);
  },

  getSelectedAnimationText() {
    return selection.animationName || '';
  },

  getSelectedExpressionText() {
    const expressions = this.getExpressions();
    if (!expressions) return '';
    const expr = expressions.find((e) => e.value === selection.expression);
    return expr ? expr.name : (expressions.length > 0 ? selection.expression : '');
  },

  toggleSetupPose() {
    if (!this.hasSetupPose) return;
    setupPoseChosen = selection.animation !== '';
    if (selection.animation !== '') {
      selection.lastAnimation = selection.animation;
      this.setAnimation('');
    } else {
      const fallback = selection.lastAnimation || (this.getAnimations()[0]?.value || '');
      this.setAnimation(fallback);
    }
  },

  navigateAnimation(delta) {
    const animations = this.getAnimations();
    const expressions = this.getExpressions();
    if (animations.length > 1) {
      const base = selection.animation !== '' ? selection.animation : selection.lastAnimation;
      let currentIndex = animations.findIndex((a) => a.value === base);
      if (currentIndex === -1) currentIndex = 0;
      const newIndex = (currentIndex + delta + animations.length) % animations.length;
      this.setAnimation(animations[newIndex].value);
    } else if (expressions && expressions.length > 1) {
      const currentIndex = expressions.findIndex((e) => e.value === selection.expression);
      const newIndex = (currentIndex + delta + expressions.length) % expressions.length;
      this.setExpression(expressions[newIndex].value);
    }
  },

  refreshAnimations(r) {
    if (r !== renderer) return;
    modelVersion++;
    const auto = autoAnimation;
    if (auto) {
      const value = chooseInitialAnimation(r.getAnimations(), auto.previousAnimationName, auto.keepSetupPose);
      if (value !== selection.animation) this.setAnimation(value);
      autoAnimation = auto;
    }
    this.notifyPropertiesChanged();
  },

  disposeModel(clearPreload = true) {
    currentLoadId++;
    autoAnimation = null;
    if (clearPreload) preloadManager.clear();
    if (renderer) {
      onWillDisposeModelEmitter.fire(renderer);
      renderer.dispose();
      detachCanvas(renderer);
      renderer = null;
      loadedSource = null;
      ctxRendererType.set('');
      ctxHasBundles.set(false);
    }
    for (const r of loadingRenderers) {
      r.dispose();
      detachCanvas(r);
    }
    loadingRenderers = [];
  },

  async reload() {
    this.disposeModel();
    await this.loadCurrentScene();
  },

  async loadCurrentScene() {
    const loadId = ++currentLoadId;
    const progress = trackLoadProgress('loadProgressModel');
    try {
      await this.loadSceneTracked(progress, loadId);
    } finally {
      progress.end();
      if (loadId === currentLoadId) this.initialized = true;
    }
  },

  async loadSceneTracked(progress, loadId) {
    autoAnimation = null;
    const previousAnimationName = selection.animationName;
    const previousExpressionName = this.getSelectedExpressionText();
    const scene = this.currentScene();
    if (!scene) return;
    const { selectedDir, selectedScene } = directories;
    let source;
    let staged = false;
    try {
      source = await this.resolveSource(selectedDir, scene, {
        purpose: 'view',
        onProgress: (ratio) => {
          staged = true;
          progress.update(ratio * STAGE_SHARE, 'loadProgressExtract');
        },
      });
    } catch (e) {
      console.error('[model] シーンを用意できませんでした', scene.name, e);
      if (loadId === currentLoadId) notifyLoadFailed(scene, e);
      return;
    }
    if (loadId !== currentLoadId) return;
    const modelBase = staged ? STAGE_SHARE : 0;
    progress.update(staged ? modelBase : null, 'loadProgressModel');
    const provider = rendererRegistry.resolve(source.scene);
    if (!provider) {
      console.error('[model] 対応するレンダラープロバイダーがありません', scene);
      return;
    }
    let newRenderer = await preloadManager.consumePreloaded(selectedDir, scene);
    if (loadId !== currentLoadId) {
      newRenderer?.dispose();
      return;
    }
    if (newRenderer) {
      newRenderer.activate?.();
    } else {
      newRenderer = this.createRenderer(source.scene, 'main');
      loadingRenderers.push(newRenderer);
      try {
        await newRenderer.load(source.dir, source.scene, {
          onProgress: (ratio) => progress.update(modelBase + ratio * (1 - modelBase)),
        });
      } catch (e) {
        console.error(e);
        loadingRenderers = loadingRenderers.filter((r) => r !== newRenderer);
        newRenderer.dispose();
        if (loadId === currentLoadId) notifyLoadFailed(scene, e);
        return;
      }
      loadingRenderers = loadingRenderers.filter((r) => r !== newRenderer);
      if (loadId !== currentLoadId) {
        newRenderer.dispose();
        return;
      }
    }
    attachCanvas(newRenderer);
    await provider.afterLoad?.(newRenderer);
    if (loadId !== currentLoadId) {
      newRenderer.dispose();
      detachCanvas(newRenderer);
      return;
    }
    renderer = newRenderer;
    loadedSource = { ...source, of: sceneKey(scene) };
    ctxRendererType.set(provider.id);
    ctxHasBundles.set(!!provider.hasBundles?.(source.scene));
    const canvas = newRenderer.getCanvas();
    requestAnimationFrame(() => {
      if (typeof newRenderer._revealCanvas !== 'function') canvas.style.opacity = '1';
    });
    const categories = newRenderer.getPropertyCategories();
    propertyCategory = categories[0] || 'parameters';
    this.resetPlayback();
    const keepSetupPose = initialized && setupPoseChosen && this.hasSetupPose;
    this.setAnimation(chooseInitialAnimation(newRenderer.getAnimations(), previousAnimationName, keepSetupPose));
    autoAnimation = { previousAnimationName, keepSetupPose };
    const expressions = newRenderer.getExpressions();
    selection.expression =
      expressions && newRenderer.currentFaceKey !== undefined
        ? (newRenderer.currentFaceKey || '')
        : '';
    const carriedExpression = previousExpressionName && expressions?.find((e) => e.name === previousExpressionName);
    if (carriedExpression && carriedExpression.value !== selection.expression) this.setExpression(carriedExpression.value);
    modelVersion++;
    this.notifyPropertiesChanged();
    onDidLoadModelEmitter.fire({ renderer: newRenderer, provider, scene });
    const nextIndex = sceneIndexAfter(selectedScene, 1);
    const nextScene = nextIndex !== -1 && nextIndex !== selectedScene ? currentScenes()[nextIndex] : null;
    preloadManager.triggerPreload(selectedDir, nextScene);
  },
};

preloadManager.setFactory(async (dir, scene) => {
  const source = await modelService.resolveSource(dir, scene, { purpose: 'view' });
  if (rendererRegistry.resolve(source.scene)?.preload === false) return null;
  const renderer = modelService.createRenderer(source.scene, 'preload');
  return renderer ? { renderer, ...source } : null;
});
