import { exportState } from './exportState.svelte.js';
import { modelService } from '../../workbench/services/model.svelte.js';
import { convertFileSrc } from '@tauri-apps/api/core';
import { isWebUrl } from '../../base/url.js';

export function getFinalExportSize(renderer) {
  let baseWidth, baseHeight;
  if (exportState.base === 'original' && renderer) {
    const size = renderer.getOriginalSize();
    baseWidth = size.width;
    baseHeight = size.height;
  } else {
    const activeCanvas = modelService.renderer?.getCanvas();
    if (typeof activeCanvas?.width === 'number') {
      baseWidth = activeCanvas.width;
      baseHeight = activeCanvas.height;
    } else if (renderer) {
      ({ width: baseWidth, height: baseHeight } = renderer.getOriginalSize());
    } else {
      baseWidth = window.innerWidth;
      baseHeight = window.innerHeight;
    }
  }
  const scale = exportState.scale / 100;
  const marginX = Math.round(exportState.marginX);
  const marginY = Math.round(exportState.marginY);
  const contentWidth = Math.round(baseWidth * scale);
  const contentHeight = Math.round(baseHeight * scale);
  return {
    contentWidth,
    contentHeight,
    finalWidth: Math.max(1, contentWidth + marginX * 2),
    finalHeight: Math.max(1, contentHeight + marginY * 2),
    marginX,
    marginY
  };
}

export async function resolveModelInfo() {
  const { dir: selectedDir, scene } = modelService.currentSource();
  const provider = modelService.currentProvider();
  if (!scene || !provider || !selectedDir) {
    return null;
  }
  const extra = (await provider.buildExportInfo?.(selectedDir, scene)) || {};
  return {
    fileNames: scene,
    selectedDir,
    selectedDirUrl: isWebUrl(selectedDir) ? selectedDir : convertFileSrc(selectedDir),
    isLive2D: provider.id === 'live2d',
    modelUrl: extra.modelUrl || '',
    rendererType: provider.id,
  };
}

export function createOffscreenCanvas(width = 1, height = 1) {
  return typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : document.createElement('canvas');
}

export function drawBackground(ctx, width, height, bgImage, bgColor) {
  ctx.clearRect(0, 0, width, height);
  if (bgImage) ctx.drawImage(bgImage, 0, 0, width, height);
  else if (bgColor) {
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);
  }
}
