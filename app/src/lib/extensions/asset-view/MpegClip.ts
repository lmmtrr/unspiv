import Mpeg1Worker from './mpeg1.worker?worker';
import { FrameClip, type ClipInfo } from './FrameClip';

export class MpegClip extends FrameClip {
  private ctx: CanvasRenderingContext2D;
  private settle: ((msg: { type: string; index: number; end: boolean; bitmap?: ImageBitmap } | null) => void) | null = null;

  static async open(data: ArrayBuffer): Promise<MpegClip> {
    const worker: Worker = new Mpeg1Worker();
    try {
      const info = await new Promise<ClipInfo>((resolve, reject) => {
        worker.onmessage = (e) => (e.data.type === 'info' ? resolve(e.data) : reject(new Error(e.data.message)));
        worker.onerror = (e) => reject(new Error(e.message));
        worker.postMessage({ type: 'open', data }, [data]);
      });
      return new MpegClip(worker, info);
    } catch (e) {
      worker.terminate();
      throw e;
    }
  }

  private constructor(private worker: Worker, info: ClipInfo) {
    super(info);
    this.ctx = this.canvas.getContext('2d')!;
    const settle = (msg: Parameters<NonNullable<typeof this.settle>>[0] | null) => {
      const cb = this.settle;
      this.settle = null;
      cb?.(msg);
    };
    worker.onmessage = (e) => settle(e.data);
    worker.onerror = () => settle(null);
  }

  protected async draw(index: number) {
    const msg = await new Promise<Parameters<NonNullable<typeof this.settle>>[0]>((resolve) => {
      this.settle = resolve;
      this.worker.postMessage({ type: 'frame', index });
    });
    if (msg?.type !== 'frame' || !msg.bitmap) return null;
    this.ctx.drawImage(msg.bitmap, 0, 0);
    msg.bitmap.close();
    return { index: msg.index, end: msg.end };
  }

  protected close() {
    this.worker.terminate();
    this.settle?.(null);
  }
}
