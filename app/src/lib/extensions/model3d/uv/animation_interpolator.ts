type CurveKey = { frame: number; value: number; cubic?: [number, number, number]; bezier?: [number, number, number, number] };

const bezier = (p1: number, p2: number, u: number): number => {
  const v = 1 - u;
  return 3 * v * v * u * p1 + 3 * v * u * u * p2 + u * u * u;
};

const evaluateBezier = (k: CurveKey, next: CurveKey, frame: number, [x1, y1, x2, y2]: [number, number, number, number]): number => {
  const s = (frame - k.frame) / (next.frame - k.frame);
  let lo = 0;
  let hi = 1;
  let u = s;
  for (let i = 0; i < 24; i++) {
    const x = bezier(x1, x2, u) - s;
    if (Math.abs(x) < 1e-6) break;
    if (x > 0) hi = u;
    else lo = u;
    const v = 1 - u;
    const dx = 3 * v * v * x1 + 6 * v * u * (x2 - x1) + 3 * u * u * (1 - x2);
    const step = u - x / dx;
    u = dx > 1e-6 && step > lo && step < hi ? step : (lo + hi) / 2;
  }
  const v = 1 - u;
  return v * v * v * k.value + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * next.value;
};

const evaluateSegment = (k: CurveKey, next: CurveKey, frame: number): number => {
  if (k.bezier) {
    const value = evaluateBezier(k, next, frame, k.bezier);
    return Number.isFinite(value) ? value : k.value;
  }
  const cubic = k.cubic;
  if (cubic) {
    const d = frame - k.frame;
    const value = ((cubic[0] * d + cubic[1]) * d + cubic[2]) * d + k.value;
    return Number.isFinite(value) ? value : k.value;
  }
  const t = (frame - k.frame) / (next.frame - k.frame);
  return k.value + t * (next.value - k.value);
};

export const interpolate = (
  keys: Array<CurveKey> & { _lastIdx?: number; sample?: (frame: number) => number | null },
  frame: number,
): number | null => {
  if (!keys || keys.length === 0) return null;
  if (keys.sample) return keys.sample(frame);
  if (frame <= keys[0].frame) return keys[0].value;
  const last = keys.length - 1;
  if (frame >= keys[last].frame) return keys[last].value;
  let idx = keys._lastIdx || 0;
  if (idx < last) {
    const k = keys[idx];
    const next = keys[idx + 1];
    if (k.frame <= frame && next.frame > frame) {
      return evaluateSegment(k, next, frame);
    }
    if (idx + 1 < last) {
      const kNext = keys[idx + 1];
      const kNext2 = keys[idx + 2];
      if (kNext.frame <= frame && kNext2.frame > frame) {
        keys._lastIdx = idx + 1;
        return evaluateSegment(kNext, kNext2, frame);
      }
    }
  }
  let low = 0;
  let high = last;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const k = keys[mid];
    if (k.frame <= frame) {
      if (keys[mid + 1].frame > frame) {
        keys._lastIdx = mid;
        return evaluateSegment(k, keys[mid + 1], frame);
      }
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return keys[0].value;
};
