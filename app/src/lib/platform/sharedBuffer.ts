import { invoke } from '@tauri-apps/api/core';

interface WebView2Bridge {
  addEventListener(type: 'sharedbufferreceived', listener: (e: { getBuffer(): ArrayBuffer; additionalData: { requestId?: number } }) => void): void;
  releaseBuffer(buffer: ArrayBuffer): void;
}

const webview2 = (globalThis as { chrome?: { webview?: WebView2Bridge } }).chrome?.webview;
const sharedRequests = new Map<number, (buffer: ArrayBuffer) => void>();
let nextSharedRequest = 1;
let sharedAvailable = !!webview2;

webview2?.addEventListener('sharedbufferreceived', (e) => {
  const resolve = sharedRequests.get(e.additionalData?.requestId ?? -1);
  const shared = e.getBuffer();
  if (!resolve) {
    webview2.releaseBuffer(shared);
    return;
  }
  sharedRequests.delete(e.additionalData.requestId!);
  resolve(shared);
});

export const toBuffer = (res: unknown): ArrayBuffer =>
  res instanceof ArrayBuffer ? res : new Uint8Array(res as number[]).buffer;

export async function invokeBuffer(command: string, args: Record<string, unknown>): Promise<{ buffer: ArrayBuffer; release(): void }> {
  const release = () => {};
  if (!sharedAvailable) return { buffer: toBuffer(await invoke(command, args)), release };
  const requestId = nextSharedRequest++;
  const received = new Promise<ArrayBuffer>((resolve) => sharedRequests.set(requestId, resolve));
  let direct: ArrayBuffer;
  try {
    direct = toBuffer(await invoke(command, { ...args, requestId }));
  } catch (e) {
    sharedRequests.delete(requestId);
    throw e;
  }
  if (direct.byteLength > 0) {
    sharedRequests.delete(requestId);
    return { buffer: direct, release };
  }
  const buffer = await received;
  return { buffer, release: () => webview2!.releaseBuffer(buffer) };
}

export async function invokePacket(command: string, args: Record<string, unknown>): Promise<ArrayBuffer> {
  const t = performance.now();
  const { buffer } = await invokeBuffer(command, args);
  console.info(`[model3d] ${command} ${(buffer.byteLength / 1024) | 0} KB in ${(performance.now() - t) | 0} ms`);
  return buffer;
}

export async function invokeShared(command: string, args: Record<string, unknown>, fallback: () => Promise<ArrayBuffer>): Promise<ArrayBuffer> {
  if (!sharedAvailable) return fallback();
  const requestId = nextSharedRequest++;
  const received = new Promise<ArrayBuffer>((resolve) => sharedRequests.set(requestId, resolve));
  try {
    const size = await invoke<number>(command, { ...args, requestId });
    if (size === 0) {
      sharedRequests.delete(requestId);
      return new ArrayBuffer(0);
    }
  } catch (e) {
    sharedRequests.delete(requestId);
    console.warn(`[model3d] ${command} unavailable, falling back to IPC`, e);
    sharedAvailable = false;
    return fallback();
  }
  const shared = await received;
  const copy = shared.slice(0);
  webview2!.releaseBuffer(shared);
  return copy;
}
