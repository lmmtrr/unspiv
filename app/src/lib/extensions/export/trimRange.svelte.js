import { modelService } from '../../workbench/services/model.svelte.js';
import { viewState } from '../../workbench/services/viewState.svelte.js';
import { exportState } from './exportState.svelte.js';
import { getFinalExportSize } from './exportUtils.js';

export const trimRange = $state({
  current: null,
  animation: null,
});

const rendererIds = new WeakMap();
let nextRendererId = 1;

export function trimRangeKey(renderer = modelService.renderer) {
  if (!renderer) return null;
  if (!rendererIds.has(renderer)) rendererIds.set(renderer, nextRendererId++);
  const { finalWidth, finalHeight, contentWidth, contentHeight, marginX, marginY } = getFinalExportSize(renderer);
  const { scale, rotate, moveX, moveY, orbitX, orbitY } = viewState.transform;
  return JSON.stringify([
    rendererIds.get(renderer), modelService.modelVersion,
    modelService.selection.animation || '', modelService.selection.expression || '',
    exportState.base, finalWidth, finalHeight, contentWidth, contentHeight, marginX, marginY,
    scale, rotate, moveX, moveY, orbitX, orbitY,
    modelService.playback.speed || 1, renderer.getSyncState?.() ?? null
  ]);
}

export function cachedFrameBounds(key, width, height, totalFrames) {
  const a = trimRange.animation;
  if (!a || !key || a.key !== key || a.width !== width || a.height !== height || a.totalFrames !== totalFrames) return null;
  return a.frames;
}

export function storeFrameBounds(key, width, height, frames) {
  if (!key) return;
  trimRange.animation = { key, width, height, totalFrames: frames.length, frames: Object.freeze([...frames]) };
}
