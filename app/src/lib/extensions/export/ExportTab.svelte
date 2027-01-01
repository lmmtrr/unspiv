<script>
  import { spive } from '../../workbench/api.js';
  import { exportState } from './exportState.svelte.js';
  import { trimRange, trimRangeKey } from './trimRange.svelte.js';
  import { combineBounds } from './trimBounds.js';
  import { measureCurrentTrim } from './exporter.js';
  import { viewState } from '../../workbench/services/viewState.svelte.js';
  import { setWindowSize, getPhysicalWindowSize } from '../../workbench/services/window.js';
  import { openExportDirectory, getExportDirectory, selectExportDirectory } from '../../workbench/services/files.js';

  const { model, i18n, commands, notifications } = spive;
  const t = i18n.t;

  let windowWidth = $state(getPhysicalWindowSize().width);
  let windowHeight = $state(getPhysicalWindowSize().height);
  let exportDirPath = $state('');
  let originalWidth = $state(0);
  let originalHeight = $state(0);
  let mainOriginalWidth = $state(0);
  let mainOriginalHeight = $state(0);

  function syncWindowSize() {
    ({ width: windowWidth, height: windowHeight } = getPhysicalWindowSize());
  }

  $effect(() => {
    syncWindowSize();
    updateOriginalSize();
  });

  $effect(() => {
    void exportState.dir;
    refreshExportDirPath();
  });

  async function refreshExportDirPath() {
    try {
      exportDirPath = await getExportDirectory();
    } catch (e) {
      notifications.show(i18n.describeError(e), 'error');
    }
  }

  async function handleChangeExportDir() {
    const path = await selectExportDirectory();
    if (path) exportState.dir = path;
  }

  function handleResetExportDir() {
    exportState.dir = '';
  }

  $effect(() => {
    if (model.initialized) {
      void model.directories?.selectedScene;
      void model.directories?.selectedDir;
      void model.modelVersion;
      void viewState.transform.scale;
      void viewState.transform.moveX;
      void viewState.transform.moveY;
      void viewState.transform.rotate;
      setTimeout(updateOriginalSize, 10);
    }
  });

  function updateOriginalSize() {
    const renderer = model.renderer;
    if (renderer && model.initialized) {
      const size = renderer.getOriginalSize();
      originalWidth = size.width;
      originalHeight = size.height;
      const mainSize = renderer.getMainOriginalSize ? renderer.getMainOriginalSize() : size;
      mainOriginalWidth = mainSize.width;
      mainOriginalHeight = mainSize.height;
    }
  }

  function handleWidthChange() { validateAndResize(); }
  function handleHeightChange() { validateAndResize(); }

  function validateAndResize() {
    windowWidth = Math.max(100, Math.min(10000, windowWidth));
    windowHeight = Math.max(100, Math.min(10000, windowHeight));
    setWindowSize(windowWidth, windowHeight);
  }

  function handleResetState() {
    commands.executeCommand('viewer.resetTransform');
    exportState.reset();
  }

  function handleExportBaseChange(e) {
    exportState.base = e.target.value;
  }

  function handleExportScaleValidate() {
    if (exportState.scale == null) {
      exportState.scale = 100;
    } else {
      exportState.scale = Math.max(10, Math.min(1000, exportState.scale));
    }
    handleExportMarginXValidate();
    handleExportMarginYValidate();
  }

  function handleExportMarginXValidate() {
    const baseW = exportState.base === 'original' ? originalWidth : windowWidth;
    const scale = (exportState.scale ?? 100) / 100;
    const minMargin = Math.ceil((1 - baseW * scale) / 2);
    if (exportState.marginX == null) {
      exportState.marginX = 0;
    } else {
      exportState.marginX = Math.max(minMargin, Math.min(1000, exportState.marginX));
    }
  }

  function handleExportMarginYValidate() {
    const baseHeight = exportState.base === 'original' ? originalHeight : windowHeight;
    const scale = (exportState.scale ?? 100) / 100;
    const minMargin = Math.ceil((1 - baseHeight * scale) / 2);
    if (exportState.marginY == null) {
      exportState.marginY = 0;
    } else {
      exportState.marginY = Math.max(minMargin, Math.min(1000, exportState.marginY));
    }
  }

  function handleTransformScaleValidate() {
    if (viewState.transform.scale == null) {
      viewState.transform.scale = 1;
    } else {
      viewState.transform.scale = Math.max(viewState.SCALE_MIN, Math.min(viewState.SCALE_MAX, viewState.transform.scale));
    }
  }

  function handleTransformMoveXValidate() {
    if (viewState.transform.moveX == null) {
      viewState.transform.moveX = 0;
    } else {
      viewState.transform.moveX = Math.max(-5000, Math.min(5000, viewState.transform.moveX));
    }
  }

  function handleTransformMoveYValidate() {
    if (viewState.transform.moveY == null) {
      viewState.transform.moveY = 0;
    } else {
      viewState.transform.moveY = Math.max(-5000, Math.min(5000, viewState.transform.moveY));
    }
  }

  function handleTransformRotateValidate() {
    if (viewState.transform.rotate == null) {
      viewState.transform.rotate = 0;
    } else {
      let val = viewState.transform.rotate;
      while (val > 360) val -= 360;
      while (val < -360) val += 360;
      viewState.transform.rotate = val;
    }
  }

  let exportResolution = $derived.by(() => {
    let baseW, baseHeight;
    if (exportState.base === 'original') {
      baseW = originalWidth;
      baseHeight = originalHeight;
    } else {
      baseW = windowWidth;
      baseHeight = windowHeight;
    }
    const scale = (exportState.scale ?? 100) / 100;
    const marginX = exportState.marginX ?? 0;
    const marginY = exportState.marginY ?? 0;
    return {
      width: Math.round(baseW * scale + marginX * 2),
      height: Math.round(baseHeight * scale + marginY * 2)
    };
  });

  const TRIM_CURRENT_COLOR = 'rgba(255, 180, 60, 0.95)';
  const TRIM_ANIMATION_COLOR = 'rgba(90, 220, 120, 0.95)';

  let previewCanvasEl = $state(null);
  let previewImgUrl = $state('');
  let previewImage = $state(null);

  $effect(() => {
    if (previewImgUrl) {
      const img = new Image();
      img.onload = () => {
        previewImage = img;
        drawPreview();
      };
      img.src = previewImgUrl;
    } else {
      previewImage = null;
    }
  });

  let previewZoom = $state(1.0);
  let previewOffset = $state({ x: 0, y: 0 });
  let isDraggingPreview = $state(false);
  let lastMousePos = { x: 0, y: 0 };

  function handlePreviewWheel(e) {
    e.preventDefault();
    const delta = -e.deltaY;
    const factor = Math.pow(1.1, delta / 100);
    const newZoom = Math.max(0.1, Math.min(20, previewZoom * factor));
    const mouseX = previewCanvasEl.width / 2;
    const mouseY = previewCanvasEl.height / 2;
    const worldX = (mouseX - previewOffset.x) / previewZoom;
    const worldY = (mouseY - previewOffset.y) / previewZoom;
    previewZoom = newZoom;
    previewOffset.x = mouseX - worldX * previewZoom;
    previewOffset.y = mouseY - worldY * previewZoom;
    drawPreview();
  }

  function handlePreviewMouseDown(e) {
    isDraggingPreview = true;
    lastMousePos = { x: e.clientX, y: e.clientY };
  }

  function handlePreviewMouseMove(e) {
    if (!isDraggingPreview) return;
    const dx = e.clientX - lastMousePos.x;
    const dy = e.clientY - lastMousePos.y;
    previewOffset.x += dx;
    previewOffset.y += dy;
    lastMousePos = { x: e.clientX, y: e.clientY };
    drawPreview();
  }

  function handlePreviewMouseUp() {
    isDraggingPreview = false;
  }

  function resetPreviewView() {
    previewZoom = 1.0;
    previewOffset = { x: 0, y: 0 };
    drawPreview();
  }

  $effect(() => {
    if (model.initialized) {
      const _ow = originalWidth;
      const _oh = originalHeight;
      refreshPreviewScreenshot();
    }
  });

  $effect(() => {
    const _res = exportResolution;
    const _mx = exportState.marginX;
    const _my = exportState.marginY;
    const _ts = viewState.transform.scale;
    const _tr = viewState.transform.rotate;
    const _tx = viewState.transform.moveX;
    const _ty = viewState.transform.moveY;
    const _base = exportState.base;
    const _w = windowWidth;
    const _h = windowHeight;
    if (previewImgUrl && previewCanvasEl) {
      drawPreview();
    }
  });

  let viewRefreshTimer;
  $effect(() => {
    const _res = exportResolution;
    const _t = { ...viewState.transform };
    if (!model.initialized || !model.renderer?.capturesView) return;
    clearTimeout(viewRefreshTimer);
    viewRefreshTimer = setTimeout(refreshPreviewScreenshot, 100);
    return () => clearTimeout(viewRefreshTimer);
  });

  function refreshPreviewScreenshot() {
    const renderer = model.renderer;
    if (!renderer) return;
    if (renderer.capturesView) {
      const { width: ew, height: eh } = exportResolution;
      if (ew <= 0 || eh <= 0) return;
      const cw = ew - 2 * (exportState.marginX ?? 0);
      const ch = eh - 2 * (exportState.marginY ?? 0);
      const scale = Math.min(1024 / (ew * 1.6), 1024 / (eh * 1.6), 1);
      const captured = renderer.captureFrame(ew * 1.6 * scale, eh * 1.6 * scale, {
        marginX: ((ew * 1.6 - cw) / 2) * scale,
        marginY: ((eh * 1.6 - ch) / 2) * scale
      });
      if (captured) previewImgUrl = captured.toDataURL('image/png');
      return;
    }
    try {
      const size = renderer.getOriginalSize();
      if (size.width <= 0 || size.height <= 0) return;
      const marginX = Math.round(size.width * 0.3);
      const marginY = Math.round(size.height * 0.3);
      let width = size.width + marginX * 2;
      let height = size.height + marginY * 2;
      const MAX_CAPTURE_SIZE = 1024;
      if (width > MAX_CAPTURE_SIZE || height > MAX_CAPTURE_SIZE) {
        const scale = Math.min(MAX_CAPTURE_SIZE / width, MAX_CAPTURE_SIZE / height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const captured = renderer.captureFrame(width, height, {
        ignoreTransform: true,
        marginX: marginX * (width / (size.width + marginX * 2)),
        marginY: marginY * (height / (size.height + marginY * 2))
      });
      if (captured) {
        previewImgUrl = captured.toDataURL('image/png');
        return;
      }
    } catch (e) {
      console.warn('Preview capture failed', e);
    }
  }

  let trimKey = $state(null);
  let trimTimer;
  $effect(() => {
    void exportState.trim;
    void exportState.trimMode;
    void exportState.base;
    void exportResolution;
    void { ...viewState.transform };
    void model.modelVersion;
    void model.selection?.animation;
    void model.selection?.expression;
    void trimRange.animation;
    clearTimeout(trimTimer);
    trimTimer = setTimeout(refreshTrim, 200);
    return () => clearTimeout(trimTimer);
  });

  function refreshTrim() {
    if (!exportState.trim || !model.initialized) {
      trimRange.current = null;
      trimKey = null;
      return;
    }
    try {
      measureCurrentTrim();
    } catch (e) {
      console.warn('Trim measure failed', e);
      trimRange.current = null;
    }
    trimKey = trimRangeKey();
  }

  let animationTrim = $derived.by(() => {
    const a = trimRange.animation;
    if (!exportState.trim || !a || !trimKey || a.key !== trimKey) return null;
    return { width: a.width, height: a.height, bounds: combineBounds(a.frames, exportState.trimMode) };
  });

  let canScanTrim = $derived(model.initialized && !['ugui', 'assets'].includes(model.renderer?.rendererType));

  $effect(() => {
    void trimRange.current;
    void animationTrim;
    if (previewImgUrl && previewCanvasEl) drawPreview();
  });

  function drawTrimBox(ctx, range, pw, color, dash) {
    if (!range?.bounds) return;
    const s = pw / range.width;
    const b = range.bounds;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5 / previewZoom;
    ctx.setLineDash(dash.map(d => d / previewZoom));
    ctx.strokeRect(b.x * s, b.y * s, b.width * s, b.height * s);
    ctx.restore();
  }

  function drawPreview() {
    if (!previewCanvasEl || !previewImage) return;
    const mX = exportState.marginX ?? 0;
    const mY = exportState.marginY ?? 0;
    const eS = (exportState.scale ?? 100) / 100;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
    const capturesView = !!model.renderer?.capturesView;
    let crop;
    if (capturesView) {
      crop = { cx: 0, cy: 0, w: exportResolution.width, h: exportResolution.height };
    } else if (exportState.base === 'original') {
      crop = {
        cx: originalWidth / 2,
        cy: originalHeight / 2,
        w: originalWidth + (2 * mX / eS),
        h: originalHeight + (2 * mY / eS)
      };
    } else {
      const vw = windowWidth / dpr;
      const vh = windowHeight / dpr;
      const bs = Math.min(vw / mainOriginalWidth, vh / mainOriginalHeight);
      const us = viewState.transform.scale;
      const S = bs * us;
      const mx = viewState.transform.moveX;
      const my = viewState.transform.moveY;
      const orthoW = (vw + (2 * mX / (eS * dpr))) / S;
      const orthoH = (vh + (2 * mY / (eS * dpr))) / S;
      crop = {
        cx: (originalWidth / 2) - (mx / S),
        cy: (originalHeight / 2) - (my / S),
        w: orthoW,
        h: orthoH
      };
    }
    const MAX_W = 380;
    const MAX_H = 200;
    const ratio = (crop.w && crop.h) ? crop.w / crop.h : 1;
    let pw = MAX_W;
    let ph = Math.round(MAX_W / ratio);
    if (ph > MAX_H) { ph = MAX_H; pw = Math.round(MAX_H * ratio); }
    pw = Math.max(pw, 2);
    ph = Math.max(ph, 2);
    if (previewCanvasEl.width !== pw || previewCanvasEl.height !== ph) {
      previewCanvasEl.width = pw;
      previewCanvasEl.height = ph;
    }
    const ctx = previewCanvasEl.getContext('2d');
    ctx.clearRect(0, 0, pw, ph);
    const scaleF = pw / crop.w;
    const tile = 8;
    for (let y = 0; y < ph; y += tile) {
      for (let x = 0; x < pw; x += tile) {
        ctx.fillStyle = ((Math.floor(x / tile) + Math.floor(y / tile)) % 2 === 0) ? '#555' : '#333';
        ctx.fillRect(x, y, Math.min(tile, pw - x), Math.min(tile, ph - y));
      }
    }
    ctx.save();
    ctx.translate(previewOffset.x, previewOffset.y);
    ctx.scale(previewZoom, previewZoom);
    if (capturesView) {
      ctx.drawImage(previewImage, -pw * 0.3, -ph * 0.3, pw * 1.6, ph * 1.6);
    } else {
      const mcx = pw / 2 + (originalWidth / 2 - crop.cx) * scaleF;
      const mcy = ph / 2 + (originalHeight / 2 - crop.cy) * scaleF;
      ctx.save();
      ctx.translate(mcx, mcy);
      const rotate = exportState.base === 'original' ? 0 : (viewState.transform.rotate * Math.PI / 180);
      ctx.rotate(rotate);
      const imgW = (originalWidth * 1.6) * scaleF;
      const imgH = (originalHeight * 1.6) * scaleF;
      ctx.drawImage(previewImage, -imgW / 2, -imgH / 2, imgW, imgH);
      ctx.restore();
    }
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.beginPath();
    ctx.moveTo(-10000, -10000);
    ctx.lineTo(10000, -10000);
    ctx.lineTo(10000, 10000);
    ctx.lineTo(-10000, 10000);
    ctx.closePath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, ph);
    ctx.lineTo(pw, ph);
    ctx.lineTo(pw, 0);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();
    ctx.strokeStyle = 'rgba(160, 190, 255, 0.9)';
    ctx.lineWidth = 1 / previewZoom;
    ctx.strokeRect(0, 0, pw, ph);
    const cs = 10 / previewZoom;
    ctx.beginPath();
    ctx.moveTo(pw / 2 - cs, ph / 2); ctx.lineTo(pw / 2 + cs, ph / 2);
    ctx.moveTo(pw / 2, ph / 2 - cs); ctx.lineTo(pw / 2, ph / 2 + cs);
    ctx.stroke();
    if (exportState.trim) {
      drawTrimBox(ctx, trimRange.current, pw, TRIM_CURRENT_COLOR, [4, 3]);
      drawTrimBox(ctx, animationTrim, pw, TRIM_ANIMATION_COLOR, []);
    }
    ctx.restore();
  }
</script>

<svelte:window onresize={syncWindowSize} />

<div class="tab-content export-tab-wrapper">
  <div class="export-col-left">
    <section>
      <h3 class="section-title">{t('exportSectionOutput')}</h3>
      <div class="input-row">
        <input type="text" readonly value={exportDirPath} title={exportDirPath}>
      </div>
      <div class="button-row">
        <button class="small-btn" onclick={handleChangeExportDir}>{t('changeExportDirectory')}</button>
        <button class="small-btn" onclick={handleResetExportDir} disabled={!exportState.dir}>{t('resetExportDirectory')}</button>
        <button class="small-btn" onclick={() => openExportDirectory()}>{t('openExportDirectory')}</button>
      </div>
      <div class="input-row">
        <span class="field-label">{t('shortcutExportBundles')}</span>
        <div class="choice-group stacked">
          <label class="radio-label">
            <input type="checkbox" checked={exportState.shareFiles} onchange={(e) => exportState.shareFiles = e.currentTarget.checked}>
            <span>{t('exportShareFiles')}</span>
          </label>
          <label class="radio-label">
            <input type="checkbox" checked={exportState.sharedClips} onchange={(e) => exportState.sharedClips = e.currentTarget.checked}>
            <span>{t('exportSharedClips')}</span>
          </label>
        </div>
      </div>
      <div class="input-row">
        <span class="field-label">{t('exportTextures')}</span>
        <div class="choice-group stacked">
          <label class="radio-label">
            <input type="checkbox" checked={exportState.textureHdr} onchange={(e) => exportState.textureHdr = e.currentTarget.checked}>
            <span>{t('exportTextureHdr')}</span>
          </label>
          <label class="radio-label">
            <input type="checkbox" checked={exportState.glbMaps} onchange={(e) => exportState.glbMaps = e.currentTarget.checked}>
            <span>{t('exportGlbMaps')}</span>
          </label>
        </div>
      </div>
    </section>

    <section>
      <h3 class="section-title">{t('exportSectionSize')}</h3>
      <div class="input-row">
        <span class="field-label">{t('exportSizeBase')}</span>
        <div class="choice-group">
          <label class="radio-label">
            <input type="radio" name="exportBase" value="window" checked={exportState.base === 'window'} onchange={handleExportBaseChange}>
            <span>{t('baseWindow')}</span>
          </label>
          <label class="radio-label">
            <input type="radio" name="exportBase" value="original" checked={exportState.base === 'original'} onchange={handleExportBaseChange}>
            <span>{t('baseOriginal')}</span>
          </label>
        </div>
      </div>
      <div class="input-row">
        <label for="exportScale">{t('exportScale')}</label>
        <div class="field-pair">
          <input type="number" id="exportScale" min="10" max="1000" bind:value={exportState.scale} onchange={handleExportScaleValidate}>
          <span class="unit">%</span>
        </div>
      </div>
      <div class="input-row">
        <label for="exportMarginX">{t('exportMargin')} X</label>
        <div class="field-pair">
          <input type="number" id="exportMarginX" bind:value={exportState.marginX} onchange={handleExportMarginXValidate}>
          <label class="second-label" for="exportMarginY">{t('exportMargin')} Y</label>
          <input type="number" id="exportMarginY" bind:value={exportState.marginY} onchange={handleExportMarginYValidate}>
        </div>
      </div>
    </section>

    <section>
      <h3 class="section-title">
        <label class="section-toggle">
          <input type="checkbox" checked={exportState.trim} onchange={(e) => exportState.trim = e.currentTarget.checked}>
          <span>{t('exportSectionTrim')}</span>
        </label>
      </h3>
      {#if exportState.trim}
        <div class="input-row">
          <span class="field-label">{t('exportTrimMode')}</span>
          <div class="choice-group">
            <label class="radio-label" title={t('trimModeUnionHint')}>
              <input type="radio" name="exportTrimMode" value="union" checked={exportState.trimMode === 'union'} onchange={(e) => exportState.trimMode = e.currentTarget.value}>
              <span>{t('trimModeUnion')}</span>
            </label>
            <label class="radio-label" title={t('trimModeIntersectHint')}>
              <input type="radio" name="exportTrimMode" value="intersect" checked={exportState.trimMode === 'intersect'} onchange={(e) => exportState.trimMode = e.currentTarget.value}>
              <span>{t('trimModeIntersect')}</span>
            </label>
          </div>
        </div>
        <p class="hint">{t(exportState.trimMode === 'intersect' ? 'trimModeIntersectHint' : 'trimModeUnionHint')}</p>
      {:else}
        <p class="hint">{t('exportTrimHint')}</p>
      {/if}
    </section>

    <section>
      <h3 class="section-title">{t('exportSectionTransform')}</h3>
      <div class="input-row">
        <label for="transformScale">{t('transformScale')}</label>
        <div class="field-pair">
          <input type="number" id="transformScale" step="0.1" bind:value={viewState.transform.scale} onchange={handleTransformScaleValidate}>
          <label class="second-label" for="transformRotate">{t('transformRotate')}</label>
          <input type="number" id="transformRotate" step="1" bind:value={viewState.transform.rotate} onchange={handleTransformRotateValidate}>
        </div>
      </div>
      <div class="input-row">
        <label for="transformMoveX">{t('transformMove')} X</label>
        <div class="field-pair">
          <input type="number" id="transformMoveX" step="10" bind:value={viewState.transform.moveX} onchange={handleTransformMoveXValidate}>
          <label class="second-label" for="transformMoveY">{t('transformMove')} Y</label>
          <input type="number" id="transformMoveY" step="10" bind:value={viewState.transform.moveY} onchange={handleTransformMoveYValidate}>
        </div>
      </div>
    </section>

    <div class="button-row">
      <button class="small-btn" onclick={handleResetState}>{t('resetState')}</button>
    </div>
  </div>

  <div class="export-col-right">
    <section>
      <div class="preview-header">
        <h3 class="section-title">{t('exportPreview')}</h3>
        <div class="button-row">
          <button class="small-btn" onclick={resetPreviewView}>{t('resetView') || 'Reset View'}</button>
          <button class="small-btn" onclick={refreshPreviewScreenshot}>{t('refreshPreview')}</button>
        </div>
      </div>
      <div class="preview-canvas-wrap">
        <canvas
          bind:this={previewCanvasEl}
          class="preview-canvas"
          onwheel={handlePreviewWheel}
          onmousedown={handlePreviewMouseDown}
          onmousemove={handlePreviewMouseMove}
          onmouseup={handlePreviewMouseUp}
          onmouseleave={handlePreviewMouseUp}
        ></canvas>
      </div>
      <div class="size-card">
        <div class="size-row main">
          <span>{t('resultingSize')}</span>
          <span id="exportResolutionValue" class="size-value">{exportResolution.width} x {exportResolution.height}</span>
        </div>
        {#if exportState.trim}
          <div class="size-row">
            <span><i class="swatch dashed" style="border-color: {TRIM_CURRENT_COLOR};"></i>{t('trimmedSizeCurrent')}</span>
            <span class="size-value">{trimRange.current?.bounds ? `${trimRange.current.bounds.width} x ${trimRange.current.bounds.height}` : t('trimNoRange')}</span>
          </div>
          <div class="size-row">
            <span class="size-label">
              <i class="swatch" style="border-color: {TRIM_ANIMATION_COLOR};"></i>{t('trimmedSizeAnimation')}
              <button class="small-btn" disabled={!canScanTrim} onclick={() => commands.executeCommand('export.scanTrimRange')}>{t('scanTrimRange')}</button>
            </span>
            <span class="size-value">{animationTrim ? (animationTrim.bounds ? `${animationTrim.bounds.width} x ${animationTrim.bounds.height}` : t('trimNoRange')) : t('trimNotScanned')}</span>
          </div>
        {/if}
      </div>
    </section>

    <section>
      <h3 class="section-title">{t('exportSectionWindow')}</h3>
      <div class="input-row">
        <label for="windowWidth">{t('sizeWidth')}</label>
        <div class="field-pair">
          <input type="number" id="windowWidth" min="100" max="10000" bind:value={windowWidth} onchange={handleWidthChange}>
          <label class="second-label" for="windowHeight">{t('sizeHeight')}</label>
          <input type="number" id="windowHeight" min="100" max="10000" bind:value={windowHeight} onchange={handleHeightChange}>
        </div>
      </div>
      <div class="input-row">
        <span class="field-label">{t('originalSize')}</span>
        <span class="size-value muted">{originalWidth} x {originalHeight}</span>
      </div>
    </section>
  </div>
</div>

<style>
  .export-tab-wrapper {
    --label-w: 60px;
    --input-w: 72px;
    --pair-gap: 24px;
    display: flex;
    gap: 30px;
    padding-bottom: 16px;
  }

  .export-col-left {
    flex: 1 1 auto;
    min-width: 320px;
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    column-gap: 8px;
    align-content: start;
  }

  .export-col-left > * {
    grid-column: 1 / -1;
  }

  .export-col-right {
    flex: 0 1 auto;
    width: 392px;
    min-width: 340px;
    display: flex;
    flex-direction: column;
  }

  section {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    column-gap: 8px;
    margin-bottom: 18px;
  }

  .export-col-left > section {
    grid-template-columns: subgrid;
  }

  section > * {
    grid-column: 1 / -1;
  }

  .export-tab-wrapper section > :last-child {
    margin-bottom: 0;
  }

  .section-title {
    margin: 0 0 10px;
    padding-bottom: 4px;
    border-bottom: 1px solid #fff2;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.05em;
    opacity: 0.85;
  }

  .section-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
  }

  .section-toggle input {
    margin: 0;
  }

  .export-tab-wrapper .input-row {
    display: grid;
    grid-template-columns: subgrid;
    margin-bottom: 10px;
  }

  .input-row > :only-child {
    grid-column: 1 / -1;
  }

  .input-row .field-label,
  .input-row label {
    font-size: var(--ui-font-size);
    white-space: nowrap;
  }

  .field-pair {
    display: grid;
    grid-template-columns: var(--input-w) calc(var(--label-w) + var(--pair-gap)) var(--input-w);
    align-items: center;
    column-gap: 8px;
  }

  .field-pair .second-label {
    padding-left: var(--pair-gap);
  }

  .field-pair .unit {
    font-size: var(--ui-font-size);
    opacity: 0.8;
  }

  .input-row input[type="number"] {
    min-width: 0;
  }

  .choice-group .radio-label {
    flex: 0 1 auto;
    min-width: 0;
    white-space: normal;
  }

  .choice-group {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px 15px;
  }

  .choice-group.stacked {
    flex-direction: column;
    flex-wrap: nowrap;
    align-items: flex-start;
  }

  .hint {
    margin: -4px 0 0;
    font-size: 12px;
    opacity: 0.65;
  }

  .button-row {
    display: flex;
    gap: 8px;
    margin-bottom: 10px;
  }

  .small-btn {
    height: 30px !important;
    width: auto !important;
    padding: 0 12px !important;
    margin: 0 !important;
    font-size: 12px !important;
    border-radius: 5px !important;
    white-space: nowrap;
  }

  .preview-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
    border-bottom: 1px solid #fff2;
  }

  .preview-header .section-title {
    border-bottom: 0;
    margin: 0;
  }

  .preview-header .button-row {
    margin-bottom: 4px;
  }

  .preview-canvas-wrap {
    display: flex;
    justify-content: center;
    background: #1a1a1a;
    border-radius: 6px;
    padding: 6px;
    min-height: 40px;
  }

  .preview-canvas {
    display: block;
    border-radius: 3px;
    max-width: 100%;
    cursor: grab;
    touch-action: none;
  }

  .preview-canvas:active {
    cursor: grabbing;
  }

  .size-card {
    margin-top: 8px;
    padding: 8px 10px;
    border-radius: 6px;
    background: #0004;
    font-size: 13px;
  }

  .size-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 30px;
  }

  .size-label {
    display: flex;
    align-items: center;
  }

  .size-label .small-btn {
    margin-left: 10px !important;
  }

  .size-row.main {
    font-weight: bold;
    color: #eef;
  }

  .size-value {
    font-family: monospace;
    font-size: var(--ui-font-size);
    white-space: nowrap;
  }

  .size-value.muted {
    opacity: 0.7;
  }

  .swatch {
    display: inline-block;
    width: 14px;
    height: 10px;
    margin-right: 8px;
    border: 2px solid;
    vertical-align: middle;
  }

  .swatch.dashed {
    border-style: dashed;
  }
</style>
