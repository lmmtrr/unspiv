import { expect, test } from 'bun:test';
import { createFramePump } from '../src/lib/extensions/export/framePump.js';

const settle = () => new Promise((r) => setTimeout(r, 30));

function setup({ trim = null, capture, scanBounds = { x: 1, y: 2, width: 3, height: 4 } } = {}) {
  const item = { id: 'a', status: 'processing', progress: 0 };
  const queue = {
    items: [item],
    updateProgress: (_, progress) => { item.progress = progress; },
    updateStatus: (_, status) => { item.status = status; }
  };
  const posted = [];
  const errors = [];
  const counts = { terminated: 0, released: 0, mostInFlight: 0 };
  let inFlight = 0;
  const worker = {
    postMessage(message) {
      posted.push(message);
      if (message.type !== 'RENDER_FRAME') return;
      counts.mostInFlight = Math.max(counts.mostInFlight, ++inFlight);
      setTimeout(() => {
        inFlight--;
        worker.onmessage({ data: message.scan ? { type: 'FRAME_BOUNDS', bounds: scanBounds } : { type: 'FRAME_ADDED' } });
      }, 0);
    },
    terminate: () => { counts.terminated++; }
  };
  const frameCapture = capture && { capture, release: () => { counts.released++; } };
  createFramePump({
    taskId: 'a', worker, frameCapture, queue, fps: 60, speed: 2, maxInFlight: 3, trim,
    size: { finalWidth: 10, finalHeight: 20, marginX: 0, marginY: 0 },
    onFrame: { FRAME_ADDED: (_, pump) => (pump.frameDone() ? pump.complete() : pump.send()) },
    onError: (error) => errors.push(error)
  });
  const ready = () => worker.onmessage({ data: { type: 'READY', duration: 2, fps: 10 } });
  const frames = (scan) => posted.filter((m) => m.type === 'RENDER_FRAME' && m.scan === scan).map((m) => m.sequence);
  return { item, posted, errors, counts, worker, ready, frames };
}

const tenFrames = Array.from({ length: 10 }, (_, i) => i);

test('every frame is sent once, in order, within the limit', async () => {
  const s = setup();
  s.ready();
  await settle();
  expect(s.frames(false)).toEqual(tenFrames);
  expect(s.posted[5]).toMatchObject({ sampleTime: 1, containerTime: 0.5 });
  expect(s.counts.mostInFlight).toBeLessThanOrEqual(3);
  expect(s.item).toMatchObject({ status: 'completed', progress: 100 });
  expect(s.counts.terminated).toBe(1);
});

test('trimming scans all frames, then renders them cropped', async () => {
  const stored = [];
  const s = setup({ trim: { cached: () => null, store: (b) => stored.push(b.length), cropFor: (b) => b[0] } });
  s.ready();
  await settle();
  expect(s.frames(true)).toEqual(tenFrames);
  expect(s.frames(false)).toEqual(tenFrames);
  expect(s.posted[10]).toEqual({ type: 'SET_CROP', id: 'a', crop: { x: 1, y: 2, width: 3, height: 4 } });
  expect(stored).toEqual([10]);
  expect(s.item.status).toBe('completed');
});

test('a known trim range skips the scan', async () => {
  const s = setup({ trim: { cached: (total) => Array(total).fill('box'), store: () => {}, cropFor: (b) => b.length } });
  s.ready();
  await settle();
  expect(s.posted[0]).toEqual({ type: 'SET_CROP', id: 'a', crop: 10 });
  expect(s.frames(true)).toEqual([]);
  expect(s.frames(false)).toEqual(tenFrames);
});

test('a scan on its own ends without rendering', async () => {
  const stored = [];
  const s = setup({ trim: { scanOnly: true, cached: () => { throw new Error('unused'); }, store: (b) => stored.push(b.length) }, capture: async () => ({}) });
  s.ready();
  await settle();
  expect(s.frames(false)).toEqual([]);
  expect(stored).toEqual([10]);
  expect(s.item).toMatchObject({ status: 'completed', progress: 100 });
  expect(s.counts.released).toBeGreaterThan(0);
});

test('cancelling stops the worker and gives the view back', async () => {
  const s = setup({ capture: async () => ({}) });
  s.ready();
  s.item.status = 'cancelled';
  await settle();
  expect(s.frames(false).length).toBeLessThan(10);
  expect(s.counts.released).toBeGreaterThan(0);
  expect(s.counts.terminated).toBeGreaterThan(0);
  expect(s.item.status).toBe('cancelled');
  expect(s.errors).toEqual([]);
});

test('a capture error is reported once and sends nothing more', async () => {
  let captured = 0;
  const s = setup({ capture: async () => { if (++captured > 2) throw new Error('lost'); return {}; } });
  s.ready();
  await settle();
  expect(captured).toBe(3);
  expect(s.frames(false)).toEqual([0, 1]);
  expect(s.errors).toEqual(['lost']);
  expect(s.item.status).toBe('error');
  expect(s.counts.released).toBeGreaterThan(0);
});
