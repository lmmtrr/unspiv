export function createTrimScanner() {
  let canvas = null;
  let ctx = null;
  return {
    bounds(source, width, height) {
      if (!canvas || canvas.width !== width || canvas.height !== height) {
        canvas = typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(width, height)
          : Object.assign(document.createElement('canvas'), { width, height });
        ctx = canvas.getContext('2d', { willReadFrequently: true });
      }
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0);
      return opaqueBounds(ctx.getImageData(0, 0, width, height).data, width, height);
    }
  };
}

function opaqueBounds(data, width, height) {
  const alphaAt = (x, y) => data[(y * width + x) * 4 + 3];
  const rowHasAlpha = (y) => {
    for (let x = 0; x < width; x++) if (alphaAt(x, y)) return true;
    return false;
  };
  let top = 0;
  while (top < height && !rowHasAlpha(top)) top++;
  if (top === height) return null;
  let bottom = height - 1;
  while (!rowHasAlpha(bottom)) bottom--;
  const colHasAlpha = (x) => {
    for (let y = top; y <= bottom; y++) if (alphaAt(x, y)) return true;
    return false;
  };
  let left = 0;
  while (!colHasAlpha(left)) left++;
  let right = width - 1;
  while (!colHasAlpha(right)) right--;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

export function combineBounds(list, mode) {
  const boxes = list.filter(Boolean);
  if (boxes.length === 0) return null;
  return boxes.reduce(mode === 'intersect' ? intersectBounds : unionBounds);
}

export function evenBounds(b, canvasWidth, canvasHeight) {
  const grow = (pos, size, limit) => {
    if (size % 2 === 0 || size >= limit) return [pos, size];
    return [pos + size < limit ? pos : pos - 1, size + 1];
  };
  const [x, width] = grow(b.x, b.width, canvasWidth);
  const [y, height] = grow(b.y, b.height, canvasHeight);
  return { x, y, width, height };
}

function intersectBounds(a, b) {
  if (!a || !b) return null;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

function unionBounds(a, b) {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y
  };
}
