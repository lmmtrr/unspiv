import { exportState } from './exportState.svelte.js';
import { modelService } from '../../workbench/services/model.svelte.js';
import { configService } from '../../workbench/services/config.svelte.js';
import { parseBackgroundImageUrl, loadImage, sanitizeFilename } from '../../base/utils.js';
import { showNotification } from '../../workbench/services/notifications.svelte.js';
import { t } from '../../workbench/services/i18n.svelte.js';
import { writeFile, exists } from '@tauri-apps/plugin-fs';
import { join } from '@tauri-apps/api/path';
import { convertFileSrc } from '@tauri-apps/api/core';
import { getExportDirectory } from '../../workbench/services/files.js';
import { exportQueue } from '../../workbench/services/exportQueue.svelte.js';
import {
  getFinalExportSize,
  resolveModelInfo,
  createOffscreenCanvas,
  drawBackground
} from './exportUtils.js';
import { renderExportAudio } from './exportAudio.js';
import { createFramePump } from './framePump.js';
import { createTrimScanner, combineBounds, evenBounds } from './trimBounds.js';
import { trimRange, trimRangeKey, cachedFrameBounds, storeFrameBounds } from './trimRange.svelte.js';
import ExporterWorker from './exporter.worker.js?worker';
import PngEncoderWorker from './pngEncoder.worker.js?worker';

const RECORDING_BITRATE = 12000000;
const RECORDING_FRAME_RATE = 60;

let taskIdCounter = 0;

class WorkerPool {
  constructor(WorkerClass, size) {
    this.workers = [];
    this.idleWorkers = [];
    this.queue = [];
    for (let i = 0; i < size; i++) {
      const worker = new WorkerClass();
      worker.onmessage = (e) => this._onMessage(i, e);
      worker.onerror = (e) => this._onError(i, e);
      this.workers.push({ worker, currentTask: null });
      this.idleWorkers.push(i);
    }
  }

  run(payload, transfer) {
    return new Promise((resolve, reject) => {
      this.queue.push({ payload, transfer, resolve, reject });
      this._processQueue();
    });
  }

  _processQueue() {
    while (this.queue.length > 0 && this.idleWorkers.length > 0) {
      const { payload, transfer, resolve, reject } = this.queue.shift();
      const workerIndex = this.idleWorkers.shift();
      const w = this.workers[workerIndex];
      w.currentTask = { resolve, reject };
      w.worker.postMessage(payload, transfer);
    }
  }

  _onMessage(index, e) {
    const w = this.workers[index];
    if (w.currentTask) {
      if (e.data.type === 'ERROR') w.currentTask.reject(e.data.error);
      else w.currentTask.resolve(e.data);
      w.currentTask = null;
    }
    this.idleWorkers.push(index);
    this._processQueue();
  }

  _onError(index, e) {
    const w = this.workers[index];
    if (w.currentTask) {
      w.currentTask.reject(e?.message || e?.error || new Error('Worker error'));
      w.currentTask = null;
    }
    this.idleWorkers.push(index);
    this._processQueue();
  }
}

const hardwareConcurrency = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 4) : 4;
const encoderPoolSize = Math.max(2, Math.min(8, hardwareConcurrency - 1));
const encoderPool = new WorkerPool(PngEncoderWorker, encoderPoolSize);

async function downloadCanvas(canvas, sceneText, animationName, suffix = '') {
  const safeName = animationName ? `_${sanitizeFilename(animationName.split('.')[0])}` : '';
  const baseFilename = `${sanitizeFilename(sceneText)}${safeName}${suffix}`;
  const exportBaseDir = await getExportDirectory();
  let finalFilename = `${baseFilename}.png`;
  let filePath = await join(exportBaseDir, finalFilename);
  let counter = 2;
  while (await exists(filePath)) {
    finalFilename = `${baseFilename} (${counter}).png`;
    filePath = await join(exportBaseDir, finalFilename);
    counter++;
  }
  let buffer;
  if (canvas.convertToBlob) {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    buffer = await blob.arrayBuffer();
  } else if (canvas.toBlob) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    buffer = await blob.arrayBuffer();
  } else {
    const dataUrl = canvas.toDataURL('image/png');
    const res = await fetch(dataUrl);
    buffer = await res.arrayBuffer();
  }
  await writeFile(filePath, new Uint8Array(buffer));
}

function captureExportFrame(renderer) {
  const { finalWidth, finalHeight, marginX, marginY } = getFinalExportSize(renderer);
  const canvas = renderer.captureFrame(finalWidth, finalHeight, {
    ignoreTransform: exportState.base === 'original',
    marginX,
    marginY
  });
  return canvas ? { canvas, finalWidth, finalHeight } : null;
}

let previewScanner = null;

export function measureCurrentTrim() {
  const renderer = modelService.renderer;
  const frame = renderer && captureExportFrame(renderer);
  if (!frame) {
    trimRange.current = null;
    return;
  }
  previewScanner ??= createTrimScanner();
  trimRange.current = {
    width: frame.finalWidth,
    height: frame.finalHeight,
    bounds: previewScanner.bounds(frame.canvas, frame.canvas.width, frame.canvas.height)
  };
}

export async function exportImage(sceneText, animationName) {
  const taskId = `image-${++taskIdCounter}`;
  const safeName = animationName ? `_${sanitizeFilename(animationName.split('.')[0])}` : '';
  const baseFilename = `${sanitizeFilename(sceneText)}${safeName}`;
  exportQueue.add({
    id: taskId,
    type: 'Image',
    name: baseFilename,
    progress: 100,
    status: 'processing'
  });
  try {
    const renderer = modelService.renderer;
    if (!renderer) {
      exportQueue.updateStatus(taskId, 'error');
      return;
    }
    const backgroundColor = document.body.style.backgroundColor;
    const backgroundImage = document.body.style.backgroundImage;
    const imageUrl = parseBackgroundImageUrl(backgroundImage);
    const frame = captureExportFrame(renderer);
    if (!frame) {
      exportQueue.updateStatus(taskId, 'error');
      return;
    }
    const { canvas: capturedCanvas, finalWidth, finalHeight } = frame;
    const crop = (exportState.trim && createTrimScanner().bounds(capturedCanvas, capturedCanvas.width, capturedCanvas.height))
      || { x: 0, y: 0, width: finalWidth, height: finalHeight };
    const tempCanvas = createOffscreenCanvas(crop.width, crop.height);
    const ctx = tempCanvas.getContext('2d');
    if (imageUrl) {
      const img = await loadImage(imageUrl);
      drawBackground(ctx, crop.width, crop.height, img, null);
    } else {
      drawBackground(ctx, crop.width, crop.height, null, backgroundColor);
    }
    if (ctx && 'drawImage' in ctx) {
      ctx.drawImage(capturedCanvas, -crop.x, -crop.y);
    }
    await downloadCanvas(tempCanvas, sceneText, animationName);
    exportQueue.updateStatus(taskId, 'completed');
  } catch (err) {
    console.error('Failed to export image:', err);
    showNotification(`${t('exportError')}: ${err?.message || err}`, 'error');
    exportQueue.updateStatus(taskId, 'error');
  }
}

function createFrameCapture(renderer) {
  if (!renderer?.capturesView && !renderer?.capturesFrames) return null;
  const duration = renderer.getAnimationDuration() || 0;
  const fps = renderer.getFPS() || RECORDING_FRAME_RATE;
  renderer.setPaused(true);
  const canvas = renderer.getCanvas();
  const oldVisibility = canvas.style.visibility;
  canvas.style.visibility = 'hidden';
  exportQueue.lockCount++;
  let released = false;
  return {
    duration: duration > 0 ? duration : 1 / fps,
    fps,
    async capture(sampleTime, width, height, marginX, marginY) {
      if (modelService.renderer !== renderer) throw new Error('model changed during export');
      if (duration > 0) await renderer.seekAnimation(Math.min(sampleTime / duration, 1));
      const canvas = renderer.captureFrame(width, height, { marginX, marginY });
      if (!canvas) throw new Error('Failed to capture frame');
      return createImageBitmap(canvas);
    },
    release() {
      if (released) return;
      released = true;
      exportQueue.lockCount--;
      canvas.style.visibility = oldVisibility;
      if (modelService.renderer !== renderer) return;
      renderer.seekAnimation(modelService.playback.seekProgress || 0);
      renderer.setPaused(modelService.playback.paused);
    }
  };
}

async function prepareExportContext(taskId, WorkerClass) {
  let worker = null;
  let frameCapture = null;
  try {
    frameCapture = createFrameCapture(modelService.renderer);
    if (frameCapture) {
      worker = new WorkerClass();
      exportQueue.updateWorker(taskId, worker);
      exportQueue.updateCancelHandler(taskId, frameCapture.release);
      const imageUrl = parseBackgroundImageUrl(document.body.style.backgroundImage);
      return {
        rendererType: 'frames',
        worker,
        frameCapture,
        backgroundImageToRender: imageUrl ? await loadImage(imageUrl) : null,
        backgroundColor: document.body.style.backgroundColor,
        activeRenderer: modelService.renderer,
        transform: null,
        syncState: null,
        modelUrl: '',
        selectedDir: null,
        fileNames: null,
        spineVersion: null,
        isFileJson: false,
        alphaMode: null
      };
    }
    const modelInfo = await resolveModelInfo();
    if (!modelInfo) {
      exportQueue.updateStatus(taskId, 'error');
      return null;
    }
    worker = new WorkerClass();
    exportQueue.updateWorker(taskId, worker);
    let backgroundImageToRender = null;
    const backgroundColor = document.body.style.backgroundColor;
    const backgroundImage = document.body.style.backgroundImage;
    const imageUrl = parseBackgroundImageUrl(backgroundImage);
    if (imageUrl) {
      backgroundImageToRender = await loadImage(imageUrl);
    }
    const activeRenderer = modelService.renderer;
    const originalSize = activeRenderer?.getOriginalSize() || { width: 1, height: 1 };
    let spineVersion = null;
    let isFileJson = false;
    if (modelInfo.rendererType === 'spine' && activeRenderer?.spineVersion) {
      spineVersion = activeRenderer.spineVersion;
      isFileJson = !!activeRenderer._isFileJson;
    } else {
      const provider = modelService.currentProvider();
      const payload = (await provider?.prepareExportPayload?.(modelInfo.selectedDir, modelInfo.fileNames)) || {};
      spineVersion = payload.spineVersion ?? null;
      isFileJson = payload.isFileJson ?? false;
    }
    const frameSize = activeRenderer?.getFrameSize?.() || originalSize;
    const mainSize = activeRenderer?.getMainOriginalSize?.() || originalSize;
    const screenBaseScale = modelInfo.rendererType === 'spine'
      ? Math.max(mainSize.width / window.innerWidth, mainSize.height / window.innerHeight)
      : Math.min(window.innerWidth / frameSize.width, window.innerHeight / frameSize.height);
    const transform = {
      scale: activeRenderer?._scale || 1,
      x: activeRenderer?._moveX || 0,
      y: activeRenderer?._moveY || 0,
      rotation: activeRenderer?._rotate || 0,
      originalWidth: originalSize.width,
      originalHeight: originalSize.height,
      screenBaseScale,
      ignoreTransform: exportState.base === 'original'
    };
    return {
      ...modelInfo,
      worker,
      backgroundImageToRender,
      backgroundColor,
      activeRenderer,
      transform,
      syncState: activeRenderer?.getSyncState() || null,
      spineVersion,
      isFileJson,
      alphaMode: activeRenderer?.getEffectiveAlphaMode?.() || configService.get('model.alphaMode')
    };
  } catch (err) {
    console.error('Failed to prepare export:', err);
    worker?.terminate();
    frameCapture?.release();
    showNotification(`${t('exportError')}: ${err?.message || err}`, 'error');
    exportQueue.updateStatus(taskId, 'error');
    return null;
  }
}

async function postStartMessage(type, taskId, ctx, size, animationValue, expressionValue, extra, audio = null) {
  const bgBitmap = ctx.backgroundImageToRender ? await createImageBitmap(ctx.backgroundImageToRender) : null;
  const payload = JSON.parse(JSON.stringify({
    type,
    id: taskId,
    width: size.finalWidth,
    height: size.finalHeight,
    rendererType: ctx.rendererType,
    modelUrl: ctx.modelUrl,
    animName: animationValue,
    exprName: expressionValue,
    bgColor: ctx.backgroundColor,
    transform: ctx.transform,
    syncState: ctx.syncState,
    spineVersion: ctx.spineVersion,
    selectedDir: ctx.selectedDir,
    fileNames: ctx.fileNames,
    isFileJson: ctx.isFileJson,
    alphaMode: ctx.alphaMode,
    textureFilter: configService.get('viewer.textureFilter'),
    enablePhysics: configService.get('live2d.enablePhysics'),
    marginX: size.marginX,
    marginY: size.marginY,
    contentWidth: size.contentWidth,
    contentHeight: size.contentHeight,
    libraryBaseUrl: window.location.origin,
    assetBaseUrl: convertFileSrc(''),
    ...extra
  }));
  payload.bgBitmap = bgBitmap;
  payload.audio = audio;
  ctx.worker.postMessage(payload, [...(bgBitmap ? [bgBitmap] : []), ...(audio ?? []).map((channel) => channel.buffer)]);
}

async function saveExportedFile(baseFilename, extension, buffer) {
  const exportBaseDir = await getExportDirectory();
  let finalOutputFilename = `${baseFilename}.${extension}`;
  let filePath = await join(exportBaseDir, finalOutputFilename);
  let counter = 2;
  while (await exists(filePath)) {
    finalOutputFilename = `${baseFilename} (${counter}).${extension}`;
    filePath = await join(exportBaseDir, finalOutputFilename);
    counter++;
  }
  await writeFile(filePath, new Uint8Array(buffer));
  return finalOutputFilename;
}

async function beginFrameExport(idPrefix, type, fallbackName, sceneText, animationName, extra = {}) {
  const taskId = `${idPrefix}-${++taskIdCounter}`;
  const safeName = sanitizeFilename(animationName ? animationName.split('.')[0] : fallbackName);
  const baseFilename = `${sanitizeFilename(sceneText)}_${safeName}`;
  exportQueue.add({
    id: taskId,
    type,
    name: baseFilename,
    progress: 0,
    status: 'processing',
    ...extra
  });
  const ctx = await prepareExportContext(taskId, ExporterWorker);
  if (!ctx) return null;
  return {
    taskId,
    baseFilename,
    ctx,
    speed: modelService.playback.speed || 1.0,
    fps: ctx.frameCapture?.fps ?? RECORDING_FRAME_RATE,
    duration: ctx.frameCapture?.duration ?? 0.1,
    size: getFinalExportSize(ctx.activeRenderer)
  };
}

function trimOptions(key, { finalWidth, finalHeight }, adjustCrop = (crop) => crop) {
  const mode = exportState.trimMode;
  return {
    cached: (totalFrames) => cachedFrameBounds(key, finalWidth, finalHeight, totalFrames),
    store: (frameBounds) => storeFrameBounds(key, finalWidth, finalHeight, frameBounds),
    cropFor: (frameBounds) => adjustCrop(combineBounds(frameBounds, mode))
  };
}

function pumpFrames({ taskId, ctx, speed, fps }, size, trim, onFrame) {
  return createFramePump({
    taskId,
    worker: ctx.worker,
    frameCapture: ctx.frameCapture,
    queue: exportQueue,
    fps,
    speed,
    size,
    maxInFlight: encoderPoolSize * 2,
    trim,
    onFrame,
    onError: (error) => {
      console.error('Export error:', error);
      showNotification(`${t('exportError')}: ${error}`, 'error');
    }
  });
}

export async function exportAnimation(sceneText, animationName, animationValue, expressionValue) {
  if (typeof VideoEncoder === 'undefined') {
    showNotification(t('mediaRecorderNotSupported') || 'VideoEncoder API not supported', 'error');
    return;
  }
  const task = await beginFrameExport('video', 'Video', 'animation', sceneText, animationName);
  if (!task) return;
  const { taskId, baseFilename, ctx, speed, fps, duration } = task;
  const even = (length) => length + (length % 2);
  const size = { ...task.size, finalWidth: even(task.size.finalWidth), finalHeight: even(task.size.finalHeight) };
  const trim = exportState.trim
    ? trimOptions(trimRangeKey(ctx.activeRenderer), size, (crop) => crop && evenBounds(crop, size.finalWidth, size.finalHeight))
    : null;
  pumpFrames(task, size, trim, {
    FRAME_ADDED: (_, pump) => {
      if (pump.frameDone()) ctx.worker.postMessage({ type: 'FINISH_VIDEO', id: taskId });
      else return pump.send();
    },
    DONE_VIDEO: async ({ buffer }, pump) => {
      await saveExportedFile(baseFilename, 'webm', buffer);
      pump.complete();
    }
  });
  const audio = await renderExportAudio(ctx.activeRenderer?.getAudioUrl?.(), duration / speed, speed).catch((err) => {
    console.error('Failed to read the sound for export:', err);
    return null;
  });
  await postStartMessage('START_VIDEO', taskId, ctx, size, animationValue, expressionValue, {
    bitrate: RECORDING_BITRATE,
    fps,
    duration
  }, audio);
}

export async function exportImageSequence(targetDir, sceneText, animationName, animationValue, expressionValue) {
  const task = await beginFrameExport('png', 'PNG Sequence', 'sequence', sceneText, animationName);
  if (!task) return;
  const { taskId, baseFilename, ctx, fps, duration, size } = task;
  const trim = exportState.trim ? trimOptions(trimRangeKey(ctx.activeRenderer), size) : null;
  const writePromises = [];
  const { receive, fail } = pumpFrames(task, size, trim, {
    FRAME_RENDERED: ({ bitmap, frameIndex }) => {
      encoderPool.run({ type: 'PROCESS_FRAME_PNG', id: taskId, bitmap, frameIndex }, [bitmap]).then(receive, fail);
    },
    FRAME_PNG_DONE: async ({ buffer, frameIndex }, pump) => {
      const filename = `${baseFilename}_${String(frameIndex).padStart(4, '0')}.png`;
      writePromises.push(join(targetDir, filename).then(filePath => writeFile(filePath, new Uint8Array(buffer))));
      const isLast = pump.frameDone();
      if (isLast || writePromises.length >= 50) await Promise.all(writePromises.splice(0));
      if (isLast) pump.complete();
      else await pump.send();
    }
  });
  await postStartMessage('START_PNG_SEQUENCE', taskId, ctx, size, animationValue, expressionValue, { fps, duration });
}

export async function scanAnimationTrim(sceneText, animationName, animationValue, expressionValue) {
  const trimKey = trimRangeKey();
  const task = await beginFrameExport('trim', 'Trim Range', 'animation', sceneText, animationName, { noFiles: true });
  if (!task) return;
  const { taskId, ctx, fps, duration, size } = task;
  pumpFrames(task, size, { ...trimOptions(trimKey, size), scanOnly: true });
  await postStartMessage('START_PNG_SEQUENCE', taskId, ctx, size, animationValue, expressionValue, { fps, duration });
}
