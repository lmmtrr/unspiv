import { BaseRenderer } from '../../workbench/BaseRenderer.js';
import { convertFileSrc } from '@tauri-apps/api/core';
import { isWebUrl } from '../../base/url.js';
import { showNotification } from '../../workbench/services/notifications.svelte.js';

function drawPackedSprite(ctx, img, x, y, w, h, dx, dy, dw, dh, rotation) {
  const rotated = rotation === 4;
  const sw = rotated ? h : w;
  const sh = rotated ? w : h;
  const sy = img.naturalHeight - (y + sh);
  if (!rotation) {
    ctx.drawImage(img, x, sy, sw, sh, dx, dy, dw, dh);
    return;
  }
  const boxW = rotated ? dh : dw;
  const boxH = rotated ? dw : dh;
  ctx.save();
  ctx.translate(dx + dw * 0.5, dy + dh * 0.5);
  if (rotated) {
    ctx.rotate(-Math.PI * 0.5);
  } else {
    ctx.scale(rotation === 2 ? 1 : -1, rotation === 1 ? 1 : -1);
  }
  ctx.drawImage(img, x, sy, sw, sh, -boxW * 0.5, -boxH * 0.5, boxW, boxH);
  ctx.restore();
}

export class UguiRenderer extends BaseRenderer {
  constructor(isExport = false) {
    super(isExport);
    this.rendererType = 'ugui';
    this.canvas = document.createElement('canvas');
    this.canvas.style.display = 'none';
    this.canvas.style.verticalAlign = 'top';
    this.canvas.style.opacity = '0';
    this.ctx = this.canvas.getContext('2d');
    this.meta = null;
    this.images = {};
    this.metaDir = "";
    this.currentFaceKey = null;
    this._time = 0;
    this._speed = 1;
    this._paused = false;
    this._frame = 0;
    this._lastTick = 0;
    this._shownFaceKey = null;
    this.isLoaded = false;
    this.width = typeof window !== 'undefined' ? window.innerWidth : 1200;
    this.height = typeof window !== 'undefined' ? window.innerHeight : 800;
    this._textureFilter = 'linear';
  }

  getCanvas() {
    return this.canvas;
  }

  async getTexture(filename, dirName) {
    if (!filename) return null;
    if (this.images[filename]) return this.images[filename];
    const rawUrl = `${dirName}${filename}`;
    const url = isWebUrl(rawUrl) ? rawUrl : convertFileSrc(rawUrl);
    const img = await this.loadImage(url);
    this.images[filename] = img;
    return img;
  }

  async load(dirName, scene) {
    try {
      const slash = scene.name.lastIndexOf('/');
      if (slash >= 0) {
        dirName = `${dirName}${scene.name.substring(0, slash + 1)}`;
        scene = { ...scene, name: scene.name.substring(slash + 1) };
      }
      this.dispose();
      this.canvas.style.display = 'block';
      const rawUrl = `${dirName}${scene.name}${scene.mainExt}`;
      const url = isWebUrl(rawUrl) ? rawUrl : convertFileSrc(rawUrl);
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP error ${response.status}`);
      this.meta = await response.json();
      this.metaDir = dirName;
      if (this.meta.bodySpriteRect && this.meta.bodySpriteRect.texture) {
        await this.getTexture(this.meta.bodySpriteRect.texture, dirName);
      } else if (this.meta.atlas) {
        await this.getTexture(this.meta.atlas, dirName);
      }
      if (this.meta.faces) {
        this.currentFaceKey = this._defaultFaceKey();
        await this._loadFaceTextures();
      }
      this._time = 0;
      this._startTicker();
      this.isLoaded = true;
      this.resize(this.width, this.height);
      this.render();
      requestAnimationFrame(() => {
        this.canvas.style.opacity = '1';
      });
    } catch (err) {
      showNotification("UguiRenderer Error: " + (err.message || err), 'error');
      console.error(err);
      throw err;
    }
  }

  loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = (e) => reject(new Error(`Failed to load image: ${src}`));
      img.src = src;
    });
  }

  dispose() {
    this._stopTicker();
    this.isLoaded = false;
    this.images = {};
    this.meta = null;
    this.canvas.style.display = 'none';
    this.canvas.style.opacity = '0';
  }

  resize(width, height) {
    this.width = width;
    this.height = height;
    if (this.isExport) {
      this.canvas.width = width;
      this.canvas.height = height;
    } else {
      const dpr = window.devicePixelRatio || 1;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
    }
    this.render();
  }

  setTextureFilter(filter) {
    this._textureFilter = filter;
    if (this.canvas) {
      if (filter === 'nearest') {
        this.canvas.style.imageRendering = 'pixelated';
      } else {
        this.canvas.style.imageRendering = 'auto';
      }
    }
    this.render();
  }

  applyTransform(scale, moveX, moveY, rotate) {
    super.applyTransform(scale, moveX, moveY, rotate);
    this.render();
  }

  getOriginalSize() {
    if (!this.meta || !this.meta.bodySpriteRect) return { width: 0, height: 0 };
    return {
      width: this.meta.bodySpriteRect.w,
      height: this.meta.bodySpriteRect.h
    };
  }

  _defaultFaceKey() {
    const keys = Object.keys(this.meta?.faces || {});
    if (keys.includes(this.meta.defaultFace)) return this.meta.defaultFace;
    if (keys.includes('normal')) return 'normal';
    return keys[0] ?? null;
  }

  getExpressions() {
    if (!this.meta || !this.meta.faces) return null;
    return Object.keys(this.meta.faces).map(key => ({ name: key, value: key }));
  }

  async setExpression(value) {
    if (value === '') {
      this.currentFaceKey = this._defaultFaceKey();
    } else {
      this.currentFaceKey = value;
    }
    try {
      await this._loadFaceTextures();
    } catch (err) {
      console.error("Failed to load expression texture:", err);
    }
    this.render();
  }

  _faceAnimation() {
    const anim = this.meta?.faceAnimations?.[this.currentFaceKey];
    return anim?.duration > 0 && anim.keys?.length ? anim : null;
  }

  _displayFaceKey() {
    const anim = this._faceAnimation();
    if (!anim) return this.currentFaceKey;
    const t = this._time % anim.duration;
    let face = anim.keys[0].face;
    for (const key of anim.keys) {
      if (key.time > t) break;
      face = key.face;
    }
    return this.meta.faces[face] ? face : this.currentFaceKey;
  }

  async _loadFaceTextures() {
    const anim = this._faceAnimation();
    const keys = [this.currentFaceKey, ...(anim ? anim.keys.map(k => k.face) : [])];
    for (const key of keys) {
      const faceMeta = key && this.meta.faces?.[key];
      const texName = faceMeta && (faceMeta.texture || this.meta.atlas);
      if (texName && !this.images[texName]) await this.getTexture(texName, this.metaDir);
    }
  }

  _startTicker() {
    if (this.isExport || this._frame || typeof requestAnimationFrame === 'undefined') return;
    this._lastTick = performance.now();
    const tick = (now) => {
      const dt = Math.min((now - this._lastTick) / 1000, 0.25);
      this._lastTick = now;
      if (!this._paused && this._faceAnimation()) {
        this._time += dt * this._speed;
        if (this._displayFaceKey() !== this._shownFaceKey) this.render();
      }
      this._frame = requestAnimationFrame(tick);
    };
    this._frame = requestAnimationFrame(tick);
  }

  _stopTicker() {
    if (this._frame) cancelAnimationFrame(this._frame);
    this._frame = 0;
  }

  getAnimationDuration() {
    return this._faceAnimation()?.duration ?? 0;
  }

  getCurrentTime() {
    const anim = this._faceAnimation();
    return anim ? this._time % anim.duration : 0;
  }

  seekAnimation(progress) {
    const anim = this._faceAnimation();
    if (!anim) return;
    this._time = Math.max(0, Math.min(progress, 1)) * anim.duration;
    if (progress >= 1) this._time -= 1e-6;
    this.render();
  }

  setPaused(paused) {
    this._paused = paused;
  }

  setSpeed(speed) {
    this._speed = speed;
  }

  _bodyImage() {
    return this.images[this.meta.bodySpriteRect?.texture || this.meta.atlas];
  }

  _bodySize(bodyImg) {
    const rect = this.meta.bodySpriteRect;
    return { bw: rect ? rect.w : bodyImg.naturalWidth, bh: rect ? rect.h : bodyImg.naturalHeight };
  }

  _applyTextureFilter(ctx) {
    const isNearest = this._textureFilter === 'nearest';
    ctx.imageSmoothingEnabled = !isNearest;
    if (!isNearest) {
      ctx.imageSmoothingQuality = this._textureFilter === 'lanczos' ? 'high' : (this._textureFilter === 'bicubic' ? 'medium' : 'low');
    }
  }

  _drawSprites(ctx, bodyImg, faceKey) {
    const bodySpriteRect = this.meta.bodySpriteRect;
    const { bw, bh } = this._bodySize(bodyImg);
    const bx = bodySpriteRect ? bodySpriteRect.x : 0;
    const by = bodySpriteRect ? bodySpriteRect.y : 0;
    const bow = (bodySpriteRect && bodySpriteRect.ow) || bw;
    const boh = (bodySpriteRect && bodySpriteRect.oh) || bh;
    const bwRect = (this.meta.bodyRect && this.meta.bodyRect.sizeDelta.x) || bow;
    const bhRect = (this.meta.bodyRect && this.meta.bodyRect.sizeDelta.y) || boh;
    const scaleFactorX = bow / bwRect;
    const scaleFactorY = boh / bhRect;
    drawPackedSprite(ctx, bodyImg, bx, by, bw, bh, -bw * 0.5, -bh * 0.5, bw, bh, bodySpriteRect?.rotation);
    if (faceKey && this.meta.faces && this.meta.faces[faceKey]) {
      const faceMeta = this.meta.faces[faceKey];
      const faceTexName = faceMeta.texture || this.meta.atlas;
      const faceImg = this.images[faceTexName];
      if (faceImg) {
        const rect = faceMeta.textureRect;
        const fw = faceMeta.w || rect.w;
        const fh = faceMeta.h || rect.h;
        const fxRect = (this.meta.faceContentRect && this.meta.faceContentRect.anchoredPosition.x) || 0;
        const fyRect = (this.meta.faceContentRect && this.meta.faceContentRect.anchoredPosition.y) || 0;
        const faceCenterX = fxRect * scaleFactorX;
        const faceCenterY = -fyRect * scaleFactorY;
        const tw = rect.w;
        const th = rect.h;
        const offset = faceMeta.textureRectOffset || { x: 0, y: 0 };
        const dw = tw * scaleFactorX;
        const dh = th * scaleFactorY;
        const dx_orig = faceCenterX - (fw * 0.5 - offset.x) * scaleFactorX;
        const dy_orig = faceCenterY + (fh * 0.5 - offset.y) * scaleFactorY - dh;
        const bodyOffset = (bodySpriteRect && bodySpriteRect.textureRectOffset) || { x: 0, y: 0 };
        const cropCenterX = -bow * 0.5 + bodyOffset.x + bw * 0.5;
        const cropCenterY = boh * 0.5 - (bodyOffset.y + bh) + bh * 0.5;
        const dx = dx_orig - cropCenterX;
        const dy = dy_orig - cropCenterY;
        drawPackedSprite(ctx, faceImg, rect.x, rect.y, tw, th, dx, dy, dw, dh, faceMeta.rotation);
      }
    }
  }

  render() {
    if (!this.isLoaded || !this.meta) return;
    const bodyImg = this._bodyImage();
    if (!bodyImg) return;
    const dpr = this.isExport ? 1 : (window.devicePixelRatio || 1);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.save();
    this._applyTextureFilter(this.ctx);
    this.ctx.scale(dpr, dpr);
    this.ctx.translate(this.width * 0.5 + this._moveX, this.height * 0.5 + this._moveY);
    this.ctx.rotate((this._rotate * Math.PI) / 180);
    const { bw, bh } = this._bodySize(bodyImg);
    const baseScale = Math.min(
      this.width / bw,
      this.height / bh
    );
    const scale = baseScale * this._scale;
    this.ctx.scale(scale, scale);
    this._shownFaceKey = this._displayFaceKey();
    this._drawSprites(this.ctx, bodyImg, this._shownFaceKey);
    this.ctx.restore();
  }

  captureFrame(width, height, options = {}) {
    if (!this.isLoaded || !this.meta) return null;
    const bodyImg = this._bodyImage();
    if (!bodyImg) return null;
    const capCanvas = document.createElement('canvas');
    capCanvas.width = width;
    capCanvas.height = height;
    const capCtx = capCanvas.getContext('2d');
    capCtx.save();
    this._applyTextureFilter(capCtx);
    const marginX = options.marginX || 0;
    const marginY = options.marginY || 0;
    const { bw, bh } = this._bodySize(bodyImg);
    let scale, moveX, moveY, rotate;
    if (options.ignoreTransform) {
      scale = Math.min(
        (width - 2 * marginX) / bw,
        (height - 2 * marginY) / bh
      );
      moveX = 0;
      moveY = 0;
      rotate = 0;
    } else {
      const userScale = this._scale || 1;
      const userMoveX = this._moveX || 0;
      const userMoveY = this._moveY || 0;
      const userRotate = this._rotate || 0;
      const baseScale = Math.min(
        (width - 2 * marginX) / bw,
        (height - 2 * marginY) / bh
      );
      const screenBaseScale = Math.min(window.innerWidth / bw, window.innerHeight / bh);
      const scaleFactor = baseScale / screenBaseScale;
      scale = baseScale * userScale;
      moveX = userMoveX * scaleFactor;
      moveY = userMoveY * scaleFactor;
      rotate = userRotate;
    }
    capCtx.translate(width * 0.5 + moveX, height * 0.5 + moveY);
    capCtx.rotate((rotate * Math.PI) / 180);
    capCtx.scale(scale, scale);
    this._drawSprites(capCtx, bodyImg, this._displayFaceKey());
    capCtx.restore();
    return capCanvas;
  }
}
