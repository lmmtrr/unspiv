export function createFramePump({ taskId, worker, frameCapture, queue, fps: initialFps, speed, size, maxInFlight, trim = null, onFrame = {}, onError }) {
  const { finalWidth, finalHeight, marginX, marginY } = size;
  const frameBounds = [];
  let fps = initialFps;
  let totalFrames = 0;
  let nextFrame = 0;
  let framesInFlight = 0;
  let framesDone = 0;
  let scanning = !!trim;
  let progressBase = trim ? 50 : 0;
  let isSending = false;
  const isActive = () => queue.items.find(i => i.id === taskId)?.status === 'processing';
  const stop = () => {
    frameCapture?.release();
    worker.terminate();
  };
  const fail = (error) => {
    if (isActive()) {
      queue.updateStatus(taskId, 'error');
      onError(error?.message || String(error));
    }
    stop();
  };
  const complete = () => {
    queue.updateProgress(taskId, 100);
    queue.updateStatus(taskId, 'completed');
    stop();
  };
  const send = async () => {
    if (isSending) return;
    isSending = true;
    try {
      while (framesInFlight < maxInFlight && nextFrame < totalFrames) {
        if (!isActive()) {
          frameCapture?.release();
          return;
        }
        const sequence = nextFrame++;
        framesInFlight++;
        const containerTime = sequence / fps;
        const message = { type: 'RENDER_FRAME', id: taskId, sampleTime: containerTime * speed, containerTime, sequence, scan: scanning };
        if (frameCapture) {
          const bitmap = await frameCapture.capture(message.sampleTime, finalWidth, finalHeight, marginX, marginY);
          worker.postMessage({ ...message, bitmap }, [bitmap]);
        } else {
          worker.postMessage(message);
        }
        if (sequence % 5 === 0) await new Promise(r => setTimeout(r, 0));
      }
      if ((!scanning || trim.scanOnly) && nextFrame >= totalFrames) frameCapture?.release();
    } catch (err) {
      fail(err);
    } finally {
      isSending = false;
    }
  };
  const startCropped = () => {
    worker.postMessage({ type: 'SET_CROP', id: taskId, crop: trim.cropFor(frameBounds) });
    scanning = false;
    nextFrame = 0;
  };
  const frameDone = () => {
    framesInFlight--;
    framesDone++;
    queue.updateProgress(taskId, progressBase + (framesDone / totalFrames) * (100 - progressBase));
    return framesDone >= totalFrames;
  };
  const pump = { send, frameDone, complete, fail };
  const handlers = {
    READY: async ({ duration, fps: workerFps }) => {
      fps = workerFps;
      totalFrames = Math.ceil((duration / speed) * fps);
      if (!Number.isFinite(totalFrames) || totalFrames <= 0) {
        fail('Invalid duration or speed');
        return;
      }
      const cached = trim && !trim.scanOnly && trim.cached(totalFrames);
      if (cached) {
        frameBounds.push(...cached);
        progressBase = 0;
        startCropped();
      }
      await send();
    },
    FRAME_BOUNDS: async ({ bounds }) => {
      framesInFlight--;
      frameBounds.push(bounds);
      queue.updateProgress(taskId, (frameBounds.length / totalFrames) * (trim.scanOnly ? 100 : progressBase));
      if (frameBounds.length >= totalFrames) {
        trim.store(frameBounds);
        if (trim.scanOnly) {
          complete();
          return;
        }
        startCropped();
      }
      await send();
    },
    ERROR: ({ error }) => fail(error),
    ...onFrame
  };
  const receive = async (data) => {
    if (!isActive()) {
      stop();
      return;
    }
    try {
      await handlers[data.type]?.(data, pump);
    } catch (err) {
      fail(err);
    }
  };
  worker.onmessage = (e) => receive(e.data);
  return { ...pump, receive };
}
