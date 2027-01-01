import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { writeFile } from '@tauri-apps/plugin-fs';
import { join } from '@tauri-apps/api/path';
import { BaseRenderer } from '../../workbench/BaseRenderer.js';
import { spive } from '../../workbench/api.js';
import { scrollAssist } from '../../base/scrollAssist.js';
import { loadImage } from '../../base/utils.js';
import { HexView, memorySource, type ByteSource } from './HexView';
import { BinkClip } from './BinkClip';
import type { FrameClip } from './FrameClip';
import { MpegClip } from './MpegClip';
import type { BinaryFile, CatalogScene } from '../../workbench/services/sceneTypes';

interface CriTrack {
  name: string;
  path: string;
  offset: number;
  size: number;
  subkey?: number;
  mime: string | null;
  ext: string;
}

interface AssetObject {
  file: string;
  pathId: string;
  classId: number;
  type: string;
  name: string;
  size: number;
}

interface PreviewMeta {
  kind: 'image' | 'audio' | 'video' | 'bink' | 'text' | 'binary' | 'json' | 'font' | 'none';
  width?: number;
  height?: number;
  mime?: string;
  path?: string;
  ext?: string;
  message?: string;
  truncated?: boolean;
  encoding?: string;
  hdr?: boolean;
  info?: string[];
  refs?: string[];
}

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const toBuffer = (res: unknown): ArrayBuffer =>
  res instanceof ArrayBuffer ? res : new Uint8Array(res as number[]).buffer;

function fileSource(file: BinaryFile): ByteSource {
  return {
    size: file.size,
    read: async (offset, length) => new Uint8Array(toBuffer(await invoke('binary_read', { path: file.path, offset, len: length }))),
  };
}

function decodedImage(buf: ArrayBuffer): HTMLCanvasElement {
  const view = new DataView(buf);
  const w = view.getUint32(0, true);
  const h = view.getUint32(4, true);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  if (w > 0 && h > 0) canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(buf, 8, w * h * 4), w, h), 0, 0);
  return canvas;
}

async function fileImage(file: BinaryFile): Promise<HTMLCanvasElement | HTMLImageElement> {
  if (file.container) return decodedImage(toBuffer(await invoke('image_decode', { path: file.path })));
  const image = await loadImage(convertFileSrc(file.path)) as HTMLImageElement;
  image.draggable = false;
  return image;
}

const TEXT_MAX = 16 << 20;

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? '';

const stemOf = (path: string) => fileName(path).replace(/\.\w+$/, '');

function textEncoding(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return 'utf-8';
  } catch {
    return 'shift_jis';
  }
}

function looksBinary(bytes: Uint8Array) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return false;
  return bytes.subarray(0, 8192).includes(0);
}

async function readText(file: BinaryFile) {
  const res = await fetch(convertFileSrc(file.path), { headers: { Range: `bytes=0-${TEXT_MAX - 1}` } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer()).subarray(0, TEXT_MAX);
}

async function readBytes(file: BinaryFile) {
  const res = await fetch(convertFileSrc(file.path));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const readUsm = async (file: BinaryFile) => toBuffer(await invoke('usm_video', { path: file.path }));

function videoMime(data: ArrayBuffer) {
  if (data.byteLength < 8) return null;
  const view = new DataView(data);
  if (view.getUint32(0) === 0x1a45dfa3) return 'video/webm';
  return view.getUint32(4) === 0x66747970 ? 'video/mp4' : null;
}

async function videoFrame(data: ArrayBuffer, mime: string): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const video = document.createElement('video');
  try {
    video.muted = true;
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve());
      video.addEventListener('error', () => reject(new Error('video cannot be decoded')));
      video.preload = 'auto';
      video.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    return canvas;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function usmFrame(file: BinaryFile): Promise<HTMLCanvasElement> {
  const data = await readUsm(file);
  const mime = videoMime(data);
  if (mime) return videoFrame(data, mime);
  const clip = await MpegClip.open(data);
  await clip.show(0);
  clip.destroy();
  return clip.canvas;
}

async function binkFrame(file: BinaryFile): Promise<HTMLCanvasElement> {
  const clip = await BinkClip.open(file.path);
  await clip.show(0);
  const canvas = document.createElement('canvas');
  canvas.width = clip.canvas.width;
  canvas.height = clip.canvas.height;
  canvas.getContext('2d')!.drawImage(clip.canvas, 0, 0);
  clip.destroy();
  return canvas;
}

function followVideo(video: HTMLMediaElement, url: string): () => void {
  const audio = new Audio(url);
  const sync = () => {
    audio.volume = video.volume;
    audio.muted = video.muted;
    audio.playbackRate = video.playbackRate;
    const inRange = video.currentTime < (audio.duration || Infinity);
    if (inRange && Math.abs(audio.currentTime - video.currentTime) > 0.25) audio.currentTime = video.currentTime;
    if (video.paused || !inRange) audio.pause();
    else if (audio.paused) audio.play().catch(() => {});
  };
  const events = ['play', 'pause', 'seeked', 'timeupdate', 'ratechange', 'volumechange'];
  for (const event of events) video.addEventListener(event, sync);
  return () => {
    for (const event of events) video.removeEventListener(event, sync);
    audio.pause();
    URL.revokeObjectURL(url);
  };
}

type FrameSource = HTMLCanvasElement | HTMLImageElement | HTMLVideoElement;

const imageSize = (image: FrameSource) => {
  if (image instanceof HTMLImageElement) return { width: image.naturalWidth, height: image.naturalHeight };
  if (image instanceof HTMLVideoElement) return { width: image.videoWidth, height: image.videoHeight };
  return { width: image.width, height: image.height };
};

const FONT_SAMPLE = [
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'abcdefghijklmnopqrstuvwxyz',
  '0123456789 !?&@#$%()[]{}<>+-=*/',
  'あいうえお カキクケコ 漢字の表示テスト',
  'The quick brown fox jumps over the lazy dog.',
];

function imageCanvas(meta: PreviewMeta, rgba: Uint8Array): HTMLCanvasElement {
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  const raw = document.createElement('canvas');
  raw.width = w;
  raw.height = h;
  raw.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, w * h * 4), w, h), 0, 0);
  const out = document.createElement('canvas');
  out.width = Math.max(1, w);
  out.height = Math.max(1, h);
  const ctx = out.getContext('2d')!;
  ctx.translate(0, out.height);
  ctx.scale(1, -1);
  ctx.drawImage(raw, 0, 0);
  return out;
}

export class AssetsRenderer extends BaseRenderer {
  rendererType = 'assets';
  hasSetupPose = false;
  private root: HTMLDivElement;
  private view: HTMLDivElement;
  private stage: HTMLDivElement;
  private handle = 0;
  private objects: AssetObject[] = [];
  private current = -1;
  private request = 0;
  private media: HTMLMediaElement | null = null;
  private image: HTMLCanvasElement | HTMLImageElement | null = null;
  private payload: { bytes: Uint8Array; ext: string; name: string; refs?: string[] } | null = null;
  private hdrObject: AssetObject | null = null;
  private info: HTMLDivElement;
  private url = '';
  private paused = false;
  private speed = 1;
  private volume = spive.config.get('playback.volume') ?? 1;
  private muted = spive.config.get('playback.muted') ?? false;
  private disposed = false;
  private textScroll: { destroy(): void } | null = null;
  private hex: HexView | null = null;
  private binaryFile: BinaryFile | null = null;
  private font: FontFace | null = null;
  private tracks: CriTrack[] = [];
  private clip: FrameClip | null = null;
  private clipPath = '';
  private stopAudio: (() => void) | null = null;
  private audioUrl = '';

  constructor(isExport = false) {
    super(isExport);
    this.root = document.createElement('div');
    this.root.className = 'unspiv-assets';
    this.root.style.opacity = '0';
    this.view = document.createElement('div');
    this.view.className = 'unspiv-assets-view';
    this.stage = document.createElement('div');
    this.stage.className = 'unspiv-assets-stage';
    this.view.append(this.stage);
    this.info = document.createElement('div');
    this.info.className = 'unspiv-assets-info';
    this.root.append(this.view, this.info);
  }

  getCanvas() {
    return this.root;
  }

  async load(_dir: string, scene: CatalogScene, options: { thumbnail?: boolean } = {}) {
    if (scene.binaryFile) {
      const file = scene.binaryFile;
      this.binaryFile = file;
      if (file.packed) await invoke('prepare_packed_file', { path: file.path });
      if (options.thumbnail && file.media === 'image') this.image = await fileImage(file);
      else if (options.thumbnail && file.container === 'usm') this.image = await usmFrame(file);
      else if (options.thumbnail && file.container === 'bk2') this.image = await binkFrame(file);
      else if (file.container === 'acb') this.tracks = await invoke<CriTrack[]>('acb_tracks', { path: file.path });
      return;
    }
    const res = JSON.parse(new TextDecoder().decode(toBuffer(await invoke('assets_open', { id: scene.catalogEntry.id }))));
    this.handle = res.handle;
    this.objects = res.objects;
    if (this.disposed) {
      this.close();
      return;
    }
    window.__UNSPIV_LOG__?.('info', `assets ${scene.name}: ${this.objects.length} objects`);
  }

  private label(o: AssetObject) {
    return o.name || `#${o.pathId}`;
  }

  getAnimations() {
    if (this.tracks.length) return this.tracks.map((t, i) => ({ name: t.name, value: String(i) }));
    return this.objects.map((o, i) => ({ name: `${o.type}: ${this.label(o)}`, value: String(i) }));
  }

  async setAnimation(value: string) {
    const index = value === '' ? -1 : Number(value);
    this.current = index;
    const request = ++this.request;
    this.clearPreview();
    if (this.binaryFile) {
      await this.showFile(this.binaryFile, request, index);
      return;
    }
    const o = this.objects[index];
    if (!o) return;
    let meta: PreviewMeta;
    let body: Uint8Array;
    try {
      const buf = toBuffer(await invoke('assets_preview', { handle: this.handle, file: o.file, pathId: o.pathId }));
      const len = new DataView(buf).getUint32(0, true);
      meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len)));
      body = new Uint8Array(buf, 4 + len);
    } catch (e) {
      console.warn('[assets]', o.type, o.pathId, e);
      window.__UNSPIV_LOG__?.('warn', `asset preview failed ${o.type} ${o.pathId}: ${spive.i18n.describeError(e)}`);
      if (request === this.request) this.showMessage(spive.i18n.describeError(e));
      return;
    }
    if (request !== this.request || this.disposed) return;
    this.showPreview(o, meta, body);
  }

  private async showFile(file: BinaryFile, request: number, index: number) {
    const source = fileSource(file);
    if (file.container === 'acb' || file.container === 'adx' || file.container === 'hca') {
      const track = file.container !== 'acb'
        ? { name: stemOf(file.path), path: file.path, offset: 0, size: file.size, mime: 'audio/wav', ext: 'wav' }
        : this.tracks[index];
      if (!track) {
        this.showHex(source);
        return;
      }
      let body: Uint8Array;
      try {
        body = new Uint8Array(toBuffer(await invoke('cri_read', { path: track.path, offset: track.offset, size: track.size, subkey: track.subkey })));
      } catch (e) {
        window.__UNSPIV_LOG__?.('warn', `cri audio cannot be played: ${spive.i18n.describeError(e)}`);
        if (request === this.request && !this.disposed) this.showMessage(spive.i18n.describeError(e));
        return;
      }
      if (request !== this.request || this.disposed) return;
      const o = { file: '', pathId: '', classId: 0, type: 'Cue', name: track.name, size: track.size };
      this.showPreview(o, { kind: track.mime ? 'audio' : 'binary', mime: track.mime ?? undefined, ext: track.ext }, body);
      return;
    }
    if (file.container === 'wem') {
      const body = await invoke('wem_read', { path: file.path }).then((res) => new Uint8Array(toBuffer(res)), (e) => {
        window.__UNSPIV_LOG__?.('warn', `wem cannot be played: ${spive.i18n.describeError(e)}`);
        return null;
      });
      if (request !== this.request || this.disposed) return;
      if (!body) {
        this.showHex(source);
        return;
      }
      const ext = body[0] === 0x4f ? 'ogg' : 'wav';
      const o = { file: '', pathId: '', classId: 0, type: 'Audio', name: stemOf(file.path), size: file.size };
      this.showPreview(o, { kind: 'audio', mime: `audio/${ext}`, ext }, body);
      return;
    }
    if (file.media === 'text') {
      const body = await readText(file).catch(() => null);
      if (request !== this.request || this.disposed) return;
      if (!body || looksBinary(body)) {
        this.showHex(source);
        return;
      }
      const o = { file: '', pathId: '', classId: 0, type: 'Text', name: fileName(file.path), size: file.size };
      this.showPreview(o, { kind: 'text', encoding: textEncoding(body), truncated: file.size > body.length }, body);
      return;
    }
    if (file.container === 'usm') {
      const [video, audio] = await Promise.all([
        readUsm(file).then(async (data) => (videoMime(data) ? data : await MpegClip.open(data))).catch((e) => {
          window.__UNSPIV_LOG__?.('warn', `usm cannot be played: ${spive.i18n.describeError(e)}`);
          return null;
        }),
        this.isExport ? null : invoke('usm_audio', { path: file.path }).then(toBuffer, () => null),
      ]);
      if (request !== this.request || this.disposed) {
        if (video instanceof MpegClip) video.destroy();
        return;
      }
      if (!video) {
        this.showHex(source);
        return;
      }
      if (!(video instanceof MpegClip)) {
        const mime = videoMime(video) ?? '';
        this.url = URL.createObjectURL(new Blob([video], { type: mime }));
        this.showMedia('video', this.url, source, mime);
        if (audio && this.media) {
          this.audioUrl = URL.createObjectURL(new Blob([audio], { type: 'audio/wav' }));
          this.stopAudio = followVideo(this.media, this.audioUrl);
        }
        return;
      }
      this.showClip(video, audio);
      return;
    }
    if (file.container === 'bk2') {
      await this.showBink(file.path, () => this.showHex(source));
      return;
    }
    if (file.media === 'audio' || file.media === 'video') {
      this.showMedia(file.media, convertFileSrc(file.path), source);
      return;
    }
    if (file.media === 'font') {
      const body = await readBytes(file).catch(() => null);
      if (request !== this.request || this.disposed) return;
      if (!body) {
        this.showHex(source);
        return;
      }
      const o = { file: '', pathId: '', classId: 0, type: 'Font', name: stemOf(file.path), size: file.size };
      this.showPreview(o, { kind: 'font', ext: fileName(file.path).split('.').pop()?.toLowerCase() }, body);
      return;
    }
    if (file.media !== 'image') {
      this.showHex(source);
      return;
    }
    const image = await fileImage(file).catch(() => null);
    if (request !== this.request || this.disposed) return;
    if (image) this.showImage(image);
    else this.showHex(source);
    this.updateExportKey();
  }

  private async showBink(path: string, fail: () => void) {
    const request = this.request;
    const clip = await BinkClip.open(path).catch((e) => {
      window.__UNSPIV_LOG__?.('warn', `bk2 cannot be played: ${spive.i18n.describeError(e)}`);
      return null;
    });
    const audio = this.isExport ? null : await clip?.readAudio().catch((e) => {
      window.__UNSPIV_LOG__?.('warn', `bk2 audio cannot be played: ${spive.i18n.describeError(e)}`);
      return null;
    });
    if (request !== this.request || this.disposed) {
      clip?.destroy();
      return;
    }
    if (clip) {
      this.showClip(clip, audio ?? null);
      this.clipPath = path;
    } else fail();
  }

  private showClip(clip: FrameClip, audio: ArrayBuffer | null) {
    this.clip = clip;
    clip.setVolume(this.volume, this.muted);
    if (audio) clip.attachAudio(audio);
    clip.paused = this.paused;
    clip.speed = this.speed;
    this.showImage(clip.canvas);
    clip.canvas.classList.add('fit');
    clip.start();
    this.updateExportKey();
  }

  private showImage(image: HTMLCanvasElement | HTMLImageElement) {
    this.image = image;
    image.className = 'image';
    this.stage.replaceChildren(image);
    this.root.classList.add('full');
    this.applyImageTransform();
    this.payload = null;
  }

  private showMedia(kind: 'audio' | 'video', src: string, fallback: ByteSource, mime = '') {
    const el = document.createElement(kind) as HTMLMediaElement;
    el.src = src;
    el.controls = kind === 'audio';
    el.loop = true;
    el.playbackRate = this.speed;
    el.volume = this.volume;
    el.muted = this.muted;
    el.className = kind;
    if (kind === 'audio') el.dataset.noTransform = '';
    this.media = el;
    el.addEventListener('play', () => this.syncPaused(el, false));
    el.addEventListener('pause', () => this.syncPaused(el, true));
    el.addEventListener('volumechange', () => this.syncVolume(el));
    el.addEventListener('error', () => {
      if (el !== this.media || this.disposed) return;
      this.media = null;
      window.__UNSPIV_LOG__?.('warn', `${kind} cannot be played (${mime})`);
      this.showHex(fallback);
    });
    this.stage.replaceChildren(el);
    this.root.classList.toggle('full', kind === 'video');
    this.applyImageTransform();
    if (!this.paused) el.play().catch(() => {});
    this.updateExportKey();
  }

  private showMessage(text: string) {
    const p = document.createElement('div');
    p.className = 'message';
    p.dataset.noTransform = '';
    p.textContent = text;
    this.stage.replaceChildren(p);
  }

  private showText(text: string) {
    const pre = document.createElement('pre');
    pre.dataset.noTransform = '';
    const body = document.createElement('div');
    body.textContent = text;
    pre.append(body);
    pre.tabIndex = 0;
    pre.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        e.stopPropagation();
        getSelection()?.selectAllChildren(pre);
      }
    });
    this.stage.replaceChildren(pre);
    this.textScroll = scrollAssist(pre);
  }

  private async showFont(body: Uint8Array, request: number) {
    const face = new FontFace(`unspiv-font-${request}`, body.slice().buffer);
    try {
      await face.load();
    } catch (e) {
      if (request === this.request) this.showHex(memorySource(body));
      window.__UNSPIV_LOG__?.('warn', `font load failed: ${e}`);
      return;
    }
    if (request !== this.request || this.disposed) return;
    document.fonts.add(face);
    this.font = face;
    const box = document.createElement('div');
    box.className = 'font-sample';
    box.dataset.noTransform = '';
    box.style.fontFamily = `"${face.family}"`;
    for (const size of [48, 32, 20, 14]) {
      const block = document.createElement('div');
      block.style.fontSize = `${size}px`;
      for (const line of FONT_SAMPLE) {
        const row = document.createElement('div');
        row.textContent = line;
        block.append(row);
      }
      box.append(block);
    }
    box.contentEditable = 'true';
    box.spellcheck = false;
    box.addEventListener('keydown', (e) => e.stopPropagation());
    this.stage.replaceChildren(box);
    this.textScroll = scrollAssist(box);
  }

  private showHex(source: ByteSource) {
    this.hex = new HexView(source);
    this.stage.replaceChildren(this.hex.el);
    this.root.classList.remove('full');
  }

  private showPreview(o: AssetObject, meta: PreviewMeta, body: Uint8Array) {
    window.__UNSPIV_LOG__?.('info', `asset ${o.type} ${this.label(o)}: ${meta.kind} ${meta.mime ?? ''} ${meta.width ?? ''}x${meta.height ?? ''} ${body.length} bytes${meta.message ? ` (${meta.message})` : ''}`);
    const name = o.name;
    const size = meta.kind === 'image' || meta.kind === 'none' ? [] : [formatBytes(body.length)];
    this.info.textContent = [o.type, ...(meta.info ?? []), ...size].filter(Boolean).join(' · ');
    switch (meta.kind) {
      case 'image': {
        this.hdrObject = meta.hdr ? o : null;
        this.showImage(imageCanvas(meta, body));
        break;
      }
      case 'audio':
      case 'video': {
        this.url = URL.createObjectURL(new Blob([body as Uint8Array<ArrayBuffer>], { type: meta.mime }));
        this.showMedia(meta.kind, this.url, memorySource(body), meta.mime);
        this.payload = { bytes: body, ext: meta.ext ?? 'bin', name };
        break;
      }
      case 'bink': {
        this.showBink(meta.path!, () => this.showMessage('the video cannot be played'));
        this.payload = null;
        break;
      }
      case 'text': {
        this.showText(new TextDecoder(meta.encoding ?? 'utf-8').decode(body.subarray(0, TEXT_MAX)) + (meta.truncated || body.length > TEXT_MAX ? '\n…' : ''));
        this.payload = { bytes: body, ext: meta.ext ?? (/\.\w+$/.test(name) ? '' : 'txt'), name, refs: meta.refs?.length ? meta.refs : undefined };
        break;
      }
      case 'json': {
        this.showText(new TextDecoder().decode(body) + (meta.truncated ? '\n…' : ''));
        this.payload = { bytes: body, ext: 'json', name };
        break;
      }
      case 'font': {
        this.payload = { bytes: body, ext: meta.ext ?? 'ttf', name };
        this.showFont(body, this.request);
        break;
      }
      case 'binary': {
        this.showHex(memorySource(body));
        this.payload = { bytes: body, ext: meta.ext ?? 'bytes', name };
        break;
      }
      default: {
        this.showMessage(meta.message ?? 'no preview');
        this.payload = null;
      }
    }
    this.updateExportKey();
  }

  updateExportKey() {
    if (spive.model.renderer !== this) return;
    spive.contextKeys.set('assetExport', this.image ? 'image' : this.payload || this.capturesFrames ? 'file' : '');
    spive.contextKeys.set('assetFrames', this.capturesFrames);
  }

  private clearPreview() {
    this.textScroll?.destroy();
    this.textScroll = null;
    this.hex?.destroy();
    this.hex = null;
    if (this.font) document.fonts.delete(this.font);
    this.font = null;
    this.stopAudio?.();
    this.stopAudio = null;
    this.audioUrl = '';
    const media = this.media;
    this.media = null;
    media?.pause();
    media?.removeAttribute('src');
    media?.load();
    this.clip?.destroy();
    this.clip = null;
    this.clipPath = '';
    this.image = null;
    this.payload = null;
    this.hdrObject = null;
    this.info.textContent = '';
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = '';
    this.stage.replaceChildren();
    this.root.classList.remove('full');
    this.updateExportKey();
  }

  activate() {
    this.root.style.opacity = '1';
  }

  applyTransform(scale: number, moveX: number, moveY: number, rotate: number) {
    super.applyTransform(scale, moveX, moveY, rotate);
    this.applyImageTransform();
  }

  private applyImageTransform() {
    const target = this.image ?? (this.media instanceof HTMLVideoElement ? this.media : null);
    if (!target) return;
    target.style.transform = `translate(${this._moveX}px, ${this._moveY}px) rotate(${this._rotate}deg) scale(${this._scale})`;
  }

  get capturesFrames() {
    return !!this.clip || this.media instanceof HTMLVideoElement;
  }

  getAudioUrl() {
    if (this.clip) return this.clip.audioUrl;
    return this.media instanceof HTMLVideoElement ? this.audioUrl || this.media.src : '';
  }

  private frameSource(): FrameSource | null {
    if (this.image) return this.image;
    return this.media instanceof HTMLVideoElement && this.media.videoWidth > 0 ? this.media : null;
  }

  getOriginalSize() {
    const source = this.frameSource();
    return source ? imageSize(source) : { width: window.innerWidth, height: window.innerHeight };
  }

  captureFrame(width?: number, height?: number, options: { marginX?: number; marginY?: number } = {}) {
    const source = this.frameSource();
    if (!source) return null;
    const size = imageSize(source);
    const w = Math.max(1, Math.round(width ?? size.width));
    const h = Math.max(1, Math.round(height ?? size.height));
    const mx = options.marginX ?? 0;
    const my = options.marginY ?? 0;
    const fit = Math.min((w - 2 * mx) / size.width, (h - 2 * my) / size.height);
    const dw = size.width * fit;
    const dh = size.height * fit;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d')!.drawImage(source, (w - dw) / 2, (h - dh) / 2, dw, dh);
    return out;
  }

  getAnimationDuration() {
    const d = this.clip ? this.clip.duration : this.media?.duration;
    return d && Number.isFinite(d) ? d : 0;
  }

  getCurrentTime() {
    return this.clip?.currentTime ?? this.media?.currentTime ?? 0;
  }

  getFPS() {
    return this.clip?.fps || super.getFPS();
  }

  seekAnimation(progress: number): Promise<void> | void {
    if (this.clip) return this.clip.seek(progress);
    const media = this.media;
    const d = this.getAnimationDuration();
    if (!media || d <= 0) return;
    const time = Math.max(0, Math.min(1, progress)) * d;
    if (!(media instanceof HTMLVideoElement)) {
      media.currentTime = time;
      return;
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        media.removeEventListener('seeked', done);
        media.removeEventListener('error', done);
        resolve();
      };
      media.addEventListener('seeked', done);
      media.addEventListener('error', done);
      media.currentTime = time;
    });
  }

  private syncPaused(el: HTMLMediaElement, paused: boolean) {
    if (el !== this.media || this.disposed) return;
    this.paused = paused;
    if (spive.model.renderer === this && spive.model.playback.paused !== paused) spive.model.playback.paused = paused;
  }

  private syncVolume(el: HTMLMediaElement) {
    if (el !== this.media || this.disposed || spive.model.renderer !== this) return;
    if (spive.config.get('playback.volume') !== el.volume) spive.config.set('playback.volume', el.volume);
    if (spive.config.get('playback.muted') !== el.muted) spive.config.set('playback.muted', el.muted);
  }

  hasSound() {
    return !!this.media || !!this.clip?.audioUrl;
  }

  setVolume(volume: number, muted: boolean) {
    this.volume = volume;
    this.muted = muted;
    this.clip?.setVolume(volume, muted);
    if (!this.media) return;
    this.media.volume = volume;
    this.media.muted = muted;
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    if (this.clip) this.clip.paused = paused;
    if (!this.media) return;
    if (paused) this.media.pause();
    else this.media.play().catch(() => {});
  }

  setSpeed(speed: number) {
    this.speed = speed;
    if (this.clip) this.clip.speed = speed;
    if (this.media) this.media.playbackRate = speed;
  }

  async exportCurrent(targetDir: string): Promise<string | null> {
    const hdr = this.hdrObject;
    if (hdr && this.handle && spive.config.get('export.textureHdr') === true) {
      return invoke<string>('assets_export_hdr', { handle: this.handle, file: hdr.file, pathId: hdr.pathId, dir: targetDir, name: hdr.name, fallback: `${hdr.type.toLowerCase()}_${hdr.pathId}` });
    }
    const video = this.capturesFrames;
    const source = this.clipPath || this.binaryFile?.path;
    if (video && !this.payload && source) return invoke<string>('export_source_file', { path: source, dir: targetDir });
    const canvas = video ? null : this.captureFrame();
    if (canvas) {
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
      if (!blob) return null;
      const o = this.objects[this.current];
      const name = o ? o.name : this.binaryFile ? stemOf(this.binaryFile.path) : 'image';
      return this.writeUnique(targetDir, name, 'png', new Uint8Array(await blob.arrayBuffer()));
    }
    if (!this.payload) return null;
    const { bytes, ext, name, refs } = this.payload;
    const file = await this.writeUnique(targetDir, name, ext, bytes);
    if (refs) await writeFile(await join(targetDir, `${file.replace(/\.[^.]*$/, '')}.pptr.txt`), new TextEncoder().encode(`${refs.join('\n')}\n`));
    return file;
  }

  private async writeUnique(dir: string, name: string, ext: string, bytes: Uint8Array): Promise<string> {
    const o = this.objects[this.current];
    const fallback = o ? `${o.type.toLowerCase()}_${o.pathId || 'asset'}` : 'asset';
    const file = await invoke<string>('assets_reserve_file', { dir, name, fallback, ext });
    await writeFile(await join(dir, file), bytes);
    return file;
  }

  private close() {
    if (this.handle) invoke('assets_close', { handle: this.handle }).catch(() => {});
    this.handle = 0;
  }

  dispose() {
    this.disposed = true;
    this.clearPreview();
    this.close();
    this.root.remove();
  }
}
