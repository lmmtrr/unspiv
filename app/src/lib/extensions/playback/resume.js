export function resume(model) {
  model.playback.paused = false;
  const renderer = model.renderer;
  if (renderer?.resumeFromProgress) renderer.resumeFromProgress(model.playback.seekProgress);
  else renderer?.setPaused(false);
}
