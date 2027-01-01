export const AUDIO_RATE = 48000;
const AUDIO_CHANNELS = 2;

export async function renderExportAudio(url, duration, speed) {
  if (!url || typeof AudioEncoder === 'undefined') return null;
  const data = await (await fetch(url)).arrayBuffer();
  const context = new OfflineAudioContext(AUDIO_CHANNELS, Math.max(1, Math.round(duration * AUDIO_RATE)), AUDIO_RATE);
  const decoded = await context.decodeAudioData(data).catch(() => null);
  if (!decoded) return null;
  const source = context.createBufferSource();
  source.buffer = decoded;
  source.playbackRate.value = speed;
  source.connect(context.destination);
  source.start();
  const mixed = await context.startRendering();
  return Array.from({ length: AUDIO_CHANNELS }, (_, i) => mixed.getChannelData(i).slice());
}

export function* audioChunks(channels, size) {
  const total = channels[0].length;
  for (let start = 0; start < total; start += size) {
    const frames = Math.min(size, total - start);
    const data = new Float32Array(frames * channels.length);
    channels.forEach((channel, i) => data.set(channel.subarray(start, start + frames), i * frames));
    yield { data, start };
  }
}
