import { scrollAssist } from '../../base/scrollAssist.js';
import { spive } from '../../workbench/api.js';

export interface ByteSource {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

type Column = 'hex' | 'ascii';

const ROW = 16;
const ROW_H = 18;
const CHUNK = 64 * 1024;
const CACHE_CHUNKS = 32;
const MAX_SCROLL_PX = 8_000_000;
const COPY_MAX = 16 * 1024 * 1024;
const COPY_PIECE = 1 << 20;

export function memorySource(bytes: Uint8Array): ByteSource {
  return { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) };
}

const hex2 = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const ascii = Array.from({ length: 256 }, (_, i) => (i >= 32 && i < 127 ? String.fromCharCode(i) : '.'));
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class HexView {
  readonly el: HTMLDivElement;
  private scroller: HTMLDivElement;
  private body: HTMLDivElement;
  private offsetCol: HTMLPreElement;
  private hexCol: HTMLPreElement;
  private asciiCol: HTMLPreElement;
  private spacer: HTMLDivElement;
  private rows: number;
  private digits: number;
  private top = 0;
  private visible = 0;
  private chunks = new Map<number, Uint8Array | Promise<Uint8Array>>();
  private render = 0;
  private settingScroll = false;
  private resize: ResizeObserver;
  private scroll: { destroy(): void };
  private destroyed = false;
  private column: Column = 'hex';
  private selection: { anchor: number; focus: number } | null = null;
  private drag: { pointerId: number; x: number; y: number } | null = null;
  private autoFrame = 0;
  private autoLast = 0;
  private autoAcc = 0;

  constructor(private source: ByteSource) {
    this.rows = Math.ceil(source.size / ROW);
    this.digits = Math.max(8, Math.max(0, source.size - 1).toString(16).length);
    this.el = document.createElement('div');
    this.el.className = 'unspiv-hex';
    this.el.dataset.noTransform = '';
    const widths = [this.digits, ROW * 3 - 1, ROW];
    const head = document.createElement('div');
    head.className = 'unspiv-hex-head';
    const labels = ['Offset', Array.from({ length: ROW }, (_, i) => hex2[i]).join(' '), `${source.size.toLocaleString()} bytes`];
    head.append(...labels.map((text, i) => {
      const span = document.createElement('span');
      span.textContent = text;
      span.style.width = `${widths[i]}ch`;
      return span;
    }));
    this.scroller = document.createElement('div');
    this.scroller.className = 'unspiv-hex-scroll';
    this.body = document.createElement('div');
    this.body.className = 'unspiv-hex-body';
    this.body.tabIndex = 0;
    const col = (name: string, width: number) => {
      const pre = document.createElement('pre');
      pre.className = `unspiv-hex-${name}`;
      pre.style.width = `${width}ch`;
      return pre;
    };
    this.offsetCol = col('offset', widths[0]);
    this.hexCol = col('hex', widths[1]);
    this.asciiCol = col('ascii', widths[2]);
    this.body.append(this.offsetCol, this.hexCol, this.asciiCol);
    this.spacer = document.createElement('div');
    this.scroller.append(this.body, this.spacer);
    this.el.append(head, this.scroller);
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.scroller.addEventListener('wheel', this.onWheel, { passive: false });
    this.body.addEventListener('keydown', this.onKey);
    this.body.addEventListener('pointerdown', this.onPointerDown);
    this.body.addEventListener('pointermove', this.onPointerMove);
    this.body.addEventListener('pointerup', this.endDrag);
    this.body.addEventListener('lostpointercapture', this.endDrag);
    this.resize = new ResizeObserver(() => this.layout());
    this.resize.observe(this.scroller);
    this.scroll = scrollAssist(this.scroller);
  }

  private get maxTop() {
    return Math.max(0, this.rows - this.visible);
  }

  private layout() {
    const visible = Math.max(1, Math.floor(this.scroller.clientHeight / ROW_H));
    this.visible = visible;
    this.body.style.height = `${visible * ROW_H}px`;
    const total = Math.min(MAX_SCROLL_PX, this.rows * ROW_H);
    this.spacer.style.height = `${Math.max(0, total - visible * ROW_H)}px`;
    this.scrollTo(this.top);
  }

  private scrollRange() {
    return this.scroller.scrollHeight - this.scroller.clientHeight;
  }

  private scrollTo(row: number) {
    this.top = Math.min(this.maxTop, Math.max(0, Math.round(row)));
    const range = this.scrollRange();
    const want = this.maxTop > 0 && range > 0 ? (this.top / this.maxTop) * range : 0;
    if (Math.abs(this.scroller.scrollTop - want) >= 1) {
      this.settingScroll = true;
      this.scroller.scrollTop = want;
    }
    this.afterScroll();
  }

  private onScroll = () => {
    if (this.settingScroll) {
      this.settingScroll = false;
      return;
    }
    const range = this.scrollRange();
    this.top = range > 0 ? Math.round((this.scroller.scrollTop / range) * this.maxTop) : 0;
    this.afterScroll();
  };

  private afterScroll() {
    if (this.drag && this.selection) this.selection.focus = this.hit(this.drag.x, this.drag.y);
    this.draw();
  }

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rows = e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * this.visible : e.deltaY / ROW_H;
    this.scrollTo(this.top + (rows > 0 ? Math.max(1, Math.round(rows)) : Math.min(-1, Math.round(rows))));
  };

  private hit(x: number, y: number): number {
    const col = this.column === 'hex' ? this.hexCol : this.asciiCol;
    const rect = col.getBoundingClientRect();
    const charW = rect.width / (this.column === 'hex' ? ROW * 3 - 1 : ROW);
    const row = this.top + Math.min(this.visible - 1, Math.max(0, Math.floor((y - rect.top) / ROW_H)));
    const c = Math.floor((x - rect.left) / charW);
    const i = Math.min(ROW - 1, Math.max(0, this.column === 'hex' ? Math.floor(c / 3) : c));
    return Math.max(0, Math.min(this.source.size - 1, row * ROW + i));
  }

  private columnAt(x: number): Column | null {
    const inside = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x < r.right;
    };
    if (inside(this.hexCol)) return 'hex';
    if (inside(this.asciiCol)) return 'ascii';
    return null;
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || this.source.size === 0) return;
    e.preventDefault();
    this.body.focus({ preventScroll: true });
    const column = e.shiftKey && this.selection ? this.column : this.columnAt(e.clientX);
    if (!column) return;
    this.column = column;
    const at = this.hit(e.clientX, e.clientY);
    this.selection = e.shiftKey && this.selection ? { anchor: this.selection.anchor, focus: at } : { anchor: at, focus: at };
    this.drag = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
    this.body.setPointerCapture(e.pointerId);
    this.draw();
  };

  private onPointerMove = (e: PointerEvent) => {
    if (!this.drag || e.pointerId !== this.drag.pointerId || !this.selection) return;
    this.drag.x = e.clientX;
    this.drag.y = e.clientY;
    this.startAutoScroll();
    const focus = this.hit(e.clientX, e.clientY);
    if (focus === this.selection.focus) return;
    this.selection.focus = focus;
    this.draw();
  };

  private endDrag = () => {
    this.drag = null;
    this.stopAutoScroll();
  };

  private edgeDistance(): number {
    if (!this.drag) return 0;
    const rect = this.body.getBoundingClientRect();
    if (this.drag.y < rect.top + ROW_H) return this.drag.y - (rect.top + ROW_H);
    if (this.drag.y > rect.bottom - ROW_H) return this.drag.y - (rect.bottom - ROW_H);
    return 0;
  }

  private startAutoScroll() {
    if (this.autoFrame || this.edgeDistance() === 0) return;
    this.autoLast = performance.now();
    this.autoAcc = 0;
    this.autoFrame = requestAnimationFrame(this.autoStep);
  }

  private stopAutoScroll() {
    if (this.autoFrame) cancelAnimationFrame(this.autoFrame);
    this.autoFrame = 0;
  }

  private autoStep = (now: number) => {
    const d = this.edgeDistance();
    if (!this.drag || d === 0 || this.destroyed) {
      this.autoFrame = 0;
      return;
    }
    const rowsPerSec = Math.min(300, 3 + Math.abs(d) * 0.5);
    this.autoAcc += (rowsPerSec * (now - this.autoLast)) / 1000;
    this.autoLast = now;
    const n = Math.floor(this.autoAcc);
    if (n > 0) {
      this.autoAcc -= n;
      this.scrollTo(this.top + Math.sign(d) * n);
    }
    this.autoFrame = requestAnimationFrame(this.autoStep);
  };

  private range(): [number, number] | null {
    if (!this.selection) return null;
    const { anchor, focus } = this.selection;
    return [Math.min(anchor, focus), Math.max(anchor, focus) + 1];
  }

  private async copySelection() {
    const range = this.range();
    if (!range) return;
    const [start, end] = range;
    if (end - start > COPY_MAX) {
      spive.notifications.show(spive.i18n.t('hexCopyTooLarge', { max: `${COPY_MAX >> 20} MB` }), 'info');
      return;
    }
    const parts: string[] = [];
    for (let offset = start; offset < end; offset += COPY_PIECE) {
      const bytes = await this.source.read(offset, Math.min(COPY_PIECE, end - offset));
      const map = this.column === 'hex' ? hex2 : ascii;
      parts.push(Array.from(bytes, (b) => map[b]).join(this.column === 'hex' ? ' ' : ''));
    }
    const text = parts.join(this.column === 'hex' ? ' ' : '');
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      this.body.focus({ preventScroll: true });
    }
  }

  private onKey = (e: KeyboardEvent) => {
    const page = Math.max(1, this.visible - 1);
    const moves: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, PageUp: -page, PageDown: page };
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && key === 'a') {
      if (this.source.size > 0) this.selection = { anchor: 0, focus: this.source.size - 1 };
      this.draw();
    } else if ((e.ctrlKey || e.metaKey) && key === 'c') {
      this.copySelection();
    } else if (e.key === 'Escape' && this.selection) {
      this.selection = null;
      this.draw();
    } else if (e.key === 'Home') {
      this.scrollTo(0);
    } else if (e.key === 'End') {
      this.scrollTo(this.maxTop);
    } else if (e.key in moves) {
      this.scrollTo(this.top + moves[e.key]);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  private chunk(index: number): Uint8Array | Promise<Uint8Array> {
    const hit = this.chunks.get(index);
    if (hit) {
      this.chunks.delete(index);
      this.chunks.set(index, hit);
      return hit;
    }
    const pending = this.source.read(index * CHUNK, CHUNK).then((bytes) => {
      if (this.chunks.get(index) === pending) this.chunks.set(index, bytes);
      return bytes;
    });
    pending.catch(() => this.chunks.delete(index));
    this.chunks.set(index, pending);
    while (this.chunks.size > CACHE_CHUNKS) this.chunks.delete(this.chunks.keys().next().value!);
    return pending;
  }

  private async draw() {
    const id = ++this.render;
    const start = this.top * ROW;
    const end = Math.min(this.source.size, (this.top + this.visible) * ROW);
    const parts = [];
    for (let c = Math.floor(start / CHUNK); c * CHUNK < end; c++) parts.push(this.chunk(c));
    const loaded = parts.some((p) => p instanceof Promise) ? await Promise.all(parts).catch(() => null) : (parts as Uint8Array[]);
    if (!loaded || id !== this.render || this.destroyed) return;
    const base = Math.floor(start / CHUNK) * CHUNK;
    const at = (offset: number) => {
      const bytes = loaded[Math.floor((offset - base) / CHUNK)];
      const i = (offset - base) % CHUNK;
      return bytes && i < bytes.length ? bytes[i] : -1;
    };
    const [selStart, selEnd] = this.range() ?? [0, 0];
    const cls = (column: Column) => (column === this.column ? 'sel' : 'sel-dim');
    const offsets: string[] = [];
    const hexLines: string[] = [];
    const asciiLines: string[] = [];
    for (let offset = start; offset < end; offset += ROW) {
      const h: string[] = [];
      const a: string[] = [];
      for (let i = 0; i < ROW && offset + i < end; i++) {
        const b = at(offset + i);
        if (b < 0) break;
        h.push(hex2[b]);
        a.push(escapeHtml(ascii[b]));
      }
      const s = Math.min(h.length, Math.max(0, selStart - offset));
      const e = Math.min(h.length, Math.max(0, selEnd - offset));
      offsets.push(offset.toString(16).padStart(this.digits, '0'));
      if (s < e) {
        const hexParts = [h.slice(0, s).join(' '), `<span class="${cls('hex')}">${h.slice(s, e).join(' ')}</span>`, h.slice(e).join(' ')];
        hexLines.push(hexParts.filter(Boolean).join(' '));
        asciiLines.push(`${a.slice(0, s).join('')}<span class="${cls('ascii')}">${a.slice(s, e).join('')}</span>${a.slice(e).join('')}`);
      } else {
        hexLines.push(h.join(' '));
        asciiLines.push(a.join(''));
      }
    }
    this.offsetCol.textContent = offsets.join('\n');
    this.hexCol.innerHTML = hexLines.join('\n');
    this.asciiCol.innerHTML = asciiLines.join('\n');
  }

  destroy() {
    this.destroyed = true;
    this.stopAutoScroll();
    this.resize.disconnect();
    this.scroll.destroy();
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.scroller.removeEventListener('wheel', this.onWheel);
    this.body.removeEventListener('keydown', this.onKey);
    this.body.removeEventListener('pointerdown', this.onPointerDown);
    this.body.removeEventListener('pointermove', this.onPointerMove);
    this.body.removeEventListener('pointerup', this.endDrag);
    this.body.removeEventListener('lostpointercapture', this.endDrag);
    this.chunks.clear();
    this.el.remove();
  }
}
