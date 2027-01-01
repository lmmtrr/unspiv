export interface ClipInfo {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
}

const FRAME_ROUNDING = 1e-3;

export function frameIndex(time: number, fps: number, count: number) {
  return Math.min(count - 1, Math.floor(time * fps + FRAME_ROUNDING));
}

export abstract class FrameClip {
  readonly canvas = document.createElement('canvas');
  paused = false;
  speed = 1;
  protected destroyed = false;
  private frameCount: number;
  private shown = -1;
  private pending = false;
  private time = 0;
  private last = 0;
  private raf = 0;
  private waiters: Array<{ index: number; resolve: () => void }> = [];
  private audio: HTMLAudioElement | null = null;
  private volume = 1;
  private muted = false;
  audioUrl = '';

  protected constructor(protected info: ClipInfo) {
    this.canvas.width = info.width;
    this.canvas.height = info.height;
    this.frameCount = Math.max(1, info.frameCount);
  }

  protected abstract draw(index: number): Promise<{ index: number; end: boolean } | null>;

  protected abstract close(): void;

  get duration() {
    return this.frameCount / this.info.fps;
  }

  get currentTime() {
    return this.time;
  }

  get fps() {
    return this.info.fps;
  }

  show(index: number) {
    return new Promise<void>((resolve) => {
      this.waiters.push({ index, resolve });
      if (!this.pending) this.request(index, true);
    });
  }

  start() {
    this.last = performance.now();
    const loop = (now: number) => {
      this.tick(now);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  attachAudio(data: ArrayBuffer) {
    this.audioUrl = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
    this.audio = new Audio(this.audioUrl);
    this.audio.loop = true;
    this.setVolume(this.volume, this.muted);
  }

  setVolume(volume: number, muted: boolean) {
    this.volume = volume;
    this.muted = muted;
    if (!this.audio) return;
    this.audio.volume = volume;
    this.audio.muted = muted;
  }

  seek(progress: number) {
    this.time = Math.max(0, Math.min(1, progress)) * this.duration;
    if (this.audio) this.syncAudio(true);
    return this.show(this.frameAt(this.time));
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.audio?.pause();
    this.audio = null;
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    this.audioUrl = '';
    this.close();
    for (const waiter of this.waiters.splice(0)) waiter.resolve();
  }

  private frameAt(time: number) {
    return frameIndex(time, this.info.fps, this.frameCount);
  }

  private tick(now: number) {
    if (!this.paused) {
      this.time += ((now - this.last) / 1000) * this.speed;
      if (this.time >= this.duration) this.time %= this.duration;
    }
    this.last = now;
    if (this.audio) this.syncAudio(false);
    this.request(this.frameAt(this.time));
  }

  private syncAudio(force: boolean) {
    const audio = this.audio!;
    if (audio.playbackRate !== this.speed) audio.playbackRate = this.speed;
    const drift = Math.abs(audio.currentTime - this.time);
    if ((force || drift > 0.25) && this.time < (audio.duration || Infinity)) audio.currentTime = this.time;
    if (this.paused) {
      if (!audio.paused) audio.pause();
    } else if (audio.paused) {
      audio.play().catch(() => {});
    }
  }

  private async request(index: number, force = false) {
    if (this.pending || this.destroyed || (index === this.shown && !force)) return;
    this.pending = true;
    const drawn = await this.draw(index).catch(() => null);
    this.pending = false;
    if (this.destroyed) return;
    if (drawn) {
      this.shown = drawn.index;
      if (drawn.end) this.frameCount = drawn.index + 1;
    } else {
      this.shown = index;
    }
    const waiters = this.waiters.splice(0);
    const target = waiters[waiters.length - 1];
    if (target && drawn && !drawn.end && target.index !== this.shown) {
      this.waiters.push(waiters.pop()!);
      this.request(target.index, true);
    }
    for (const waiter of waiters) waiter.resolve();
  }
}
