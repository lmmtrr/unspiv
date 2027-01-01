const PROBE_TIMEOUT_MS = 500;
const PROBE_WORKER_SOURCE = `self.onmessage = async (e) => {
  try {
    const res = await fetch(e.data);
    const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none' });
    self.postMessage({ bitmap }, [bitmap]);
  } catch (err) {
    self.postMessage({ error: String(err?.message || err) });
  }
};`;
let support = null;

function createProbeImage() {
  const canvas = document.createElement('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 2, 2);
  return { canvas, url: canvas.toDataURL('image/png') };
}

function readTexturePixel(source) {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const gl = canvas.getContext('webgl');
  if (!gl) return null;
  try {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
    const pixel = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return pixel;
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function isProbeColor(pixel) {
  return !!pixel && pixel[0] > 200 && pixel[1] < 55 && pixel[2] < 55 && pixel[3] > 200;
}

function decodeInProbeWorker(url) {
  const workerUrl = URL.createObjectURL(new Blob([PROBE_WORKER_SOURCE], { type: 'text/javascript' }));
  const worker = new Worker(workerUrl);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), PROBE_TIMEOUT_MS);
    worker.onmessage = (e) => {
      clearTimeout(timer);
      if (e.data?.bitmap) resolve(e.data.bitmap);
      else reject(new Error(e.data?.error || 'decode failed'));
    };
    worker.onerror = () => {
      clearTimeout(timer);
      reject(new Error('probe worker failed'));
    };
    worker.postMessage(url);
  }).finally(() => {
    worker.terminate();
    URL.revokeObjectURL(workerUrl);
  });
}

async function probe() {
  if (typeof Worker === 'undefined' || typeof createImageBitmap !== 'function') return false;
  const { canvas, url } = createProbeImage();
  if (!isProbeColor(readTexturePixel(canvas))) return true;
  const bitmap = await decodeInProbeWorker(url);
  try {
    return isProbeColor(readTexturePixel(bitmap));
  } finally {
    bitmap.close();
  }
}

export function ensureWorkerBitmapSupport() {
  if (support) return support;
  support = probe().catch(() => false).then((ok) => {
    if (!ok) console.warn('[workerBitmapProbe] worker-decoded textures are unusable; decoding on main thread');
    return ok;
  });
  return support;
}
