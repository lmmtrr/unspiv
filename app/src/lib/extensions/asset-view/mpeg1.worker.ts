import { Mpeg1Video, frameToRgba, type Mpeg1Frame } from './mpeg1';

let video: Mpeg1Video | null = null;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let image: ImageData | null = null;
let frame: Mpeg1Frame | null = null;
let index = -1;

const post = (message: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(message, transfer);

function open(data: ArrayBuffer) {
  try {
    video = new Mpeg1Video(new Uint8Array(data));
  } catch (e) {
    post({ type: 'error', message: String(e) });
    return;
  }
  canvas = new OffscreenCanvas(video.width, video.height);
  ctx = canvas.getContext('2d')!;
  image = ctx.createImageData(video.width, video.height);
  post({ type: 'info', width: video.width, height: video.height, fps: video.fps, frameCount: video.frameCount });
}

function render(target: number) {
  if (!video || !canvas || !ctx || !image) return;
  if (target < index || !frame) {
    video.reset();
    index = -1;
    frame = null;
  }
  let end = false;
  while (index < target) {
    const next = video.nextFrame();
    if (!next) {
      end = true;
      break;
    }
    frame = next;
    index++;
  }
  if (!frame) {
    post({ type: 'error', message: 'no video frames' });
    return;
  }
  frameToRgba(video, frame, image.data);
  ctx.putImageData(image, 0, 0);
  const bitmap = canvas.transferToImageBitmap();
  post({ type: 'frame', index, end, bitmap }, [bitmap]);
}

self.onmessage = (e: MessageEvent) => {
  if (e.data.type === 'open') open(e.data.data);
  else if (e.data.type === 'frame') render(e.data.index);
};
