<script>
  import { spive } from '../../workbench/api.js';
  import { resume } from './resume.js';
  import { formatFrames } from '../../base/utils.js';
  import { isOverSidebar, sidebarWidthPx } from '../../base/sidebarWidth.js';

  const { config, model } = spive;

  let hovered = $state(false);
  const visible = $derived(hovered || config.get('explorer.sidebarPinned'));
  let seekerValue = $state(0);
  let timeDisplay = $state('0 / 0');
  let animRequestId;
  let resumeAfterSeek = false;
  let hasSound = $state(false);
  const volume = $derived(config.get('playback.volume'));
  const silent = $derived(config.get('playback.muted') || volume === 0);

  $effect(() => {
    model.renderer?.setVolume?.(config.get('playback.volume'), config.get('playback.muted'));
  });

  $effect(() => {
    animRequestId = requestAnimationFrame(updateUI);
    return () => {
      if (animRequestId) cancelAnimationFrame(animRequestId);
    };
  });

  $effect(() => {
    const renderer = model.renderer;
    if (renderer?.setPaused) {
      renderer.setPaused(model.playback.paused);
    }
  });

  $effect(() => {
    if (model.playback.paused && !model.playback.seeking) {
      const renderer = model.renderer;
      if (renderer?.seekAnimation) {
        renderer.seekAnimation(model.playback.seekProgress);
      }
    }
  });

  $effect(() => {
    const sidebarWidth = sidebarWidthPx();
    const onMove = (e) => {
      if (e.buttons) return;
      hovered = isOverSidebar(e, sidebarWidth) || window.innerHeight - e.clientY < 80 || model.playback.seeking;
    };
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  });

  function updateUI() {
    const renderer = model.renderer;
    hasSound = !!renderer?.hasSound?.();
    if (renderer?.setSpeed) {
      if (renderer._currentSpeed !== model.playback.speed) {
        renderer.setSpeed(model.playback.speed);
        renderer._currentSpeed = model.playback.speed;
      }
    }
    if (!model.playback.seeking && renderer) {
      const duration = renderer.getAnimationDuration();
      const currentTime = renderer.getCurrentTime();
      if (duration > 0) {
        if (visible) {
          const fps = renderer.getFPS();
          seekerValue = duration * fps <= 1 ? 0 : (currentTime / duration) * 100;
          timeDisplay = formatFrames(currentTime, duration, fps);
        }
        if (!model.playback.paused) {
          model.playback.seekProgress = currentTime / duration;
        }
      } else if (visible) {
        seekerValue = 0;
        timeDisplay = '0 / 0';
      }
    }
    animRequestId = requestAnimationFrame(updateUI);
  }

  function handleSeekerMouseDown() {
    resumeAfterSeek = !model.playback.paused;
    model.playback.seeking = true;
    model.playback.paused = true;
    model.renderer?.setPaused(true);
  }

  function handleSeekerInput(e) {
    const progress = e.target.value / 100;
    seekerValue = e.target.value;
    model.playback.seekProgress = progress;
    const renderer = model.renderer;
    renderer?.seekAnimation(progress);
    const duration = renderer?.getAnimationDuration() || 0;
    if (duration > 0) {
      const fps = renderer?.getFPS() || 60;
      timeDisplay = formatFrames(progress * duration, duration, fps);
    }
  }

  function handleSpeedInput(e) {
    const v = parseFloat(e.target.value);
    const newSpeed = Math.pow(10, v);
    model.playback.speed = newSpeed;
    model.renderer?.setSpeed?.(newSpeed);
  }

  function handleVolumeInput(e) {
    config.set('playback.volume', Number(e.target.value));
    config.set('playback.muted', false);
  }

  function toggleMute() {
    const mute = !silent;
    if (volume === 0) config.set('playback.volume', 1);
    config.set('playback.muted', mute);
  }

  function blurActiveElement() {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }

  function handleGlobalMouseUp() {
    if (model.playback.seeking) {
      model.playback.seeking = false;
      if (resumeAfterSeek) resume(model);
    }
  }

  $effect(() => {
    window.addEventListener('mouseup', handleGlobalMouseUp);
    return () => window.removeEventListener('mouseup', handleGlobalMouseUp);
  });

  function togglePlayPause() {
    spive.commands.executeCommand('playback.togglePause');
  }
</script>

<div id="animationController" class={{ show: visible }}>
  <button class="icon-button" onclick={togglePlayPause}>
    {#if model.playback.paused}
      <svg viewBox="0 0 24 24" width="24" height="24" fill="#ccc">
        <path d="M8 5v14l11-7z" />
      </svg>
    {:else}
      <svg viewBox="0 0 24 24" width="24" height="24" fill="#ccc">
        <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
      </svg>
    {/if}
  </button>
  <input
    type="range"
    id="animationSeeker"
    min="0"
    max="100"
    value={seekerValue}
    onmousedown={handleSeekerMouseDown}
    oninput={handleSeekerInput}
    onchange={blurActiveElement}
  />
  <div id="animationTimeDisplay">{timeDisplay}</div>
  {#if hasSound}
    <div class="divider"></div>
    <div class="volume-control">
      <button class="icon-button" onclick={toggleMute}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="#ccc">
          {#if silent}
            <path d="M3 9v6h4l5 5V4L7 9H3z" />
            <path d="M15 9l6 6M21 9l-6 6" fill="none" stroke="#ccc" stroke-width="2" />
          {:else}
            <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05A4.5 4.5 0 0 0 16.5 12z" />
          {/if}
        </svg>
      </button>
      <input
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={silent ? 0 : volume}
        oninput={handleVolumeInput}
        onchange={blurActiveElement}
        class="speed-slider"
      />
    </div>
  {/if}
  <div class="divider"></div>
  <div class="speed-control">
    <span class="speed-label">Speed: {model.playback.speed.toFixed(1)}x</span>
    <input
      type="range"
      min="-1"
      max="1"
      step="0.01"
      value={Math.log10(model.playback.speed)}
      oninput={handleSpeedInput}
      onchange={blurActiveElement}
      class="speed-slider"
    />
  </div>
</div>
<style>
  #animationController {
    position: fixed;
    bottom: -60px;
    left: var(--sidebar-width);
    right: var(--sidebar-width);
    background: var(--sidebar-color);
    padding: 10px 20px;
    border-radius: 12px 12px 0 0;
    border: var(--border-color);
    border-bottom: none;
    display: flex;
    align-items: center;
    gap: 15px;
    z-index: 2000;
    min-width: fit-content;
  }

  #animationController.show {
    bottom: 0;
  }

  .icon-button {
    background: transparent;
    border: none;
    cursor: pointer;
    padding: 5px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    transition: background-color 0.2s;
  }

  .icon-button:hover {
    background-color: rgba(255, 255, 255, 0.1);
  }

  .icon-button svg {
    display: block;
  }

  #animationSeeker {
    flex-grow: 1;
    -webkit-appearance: none;
    appearance: none;
    background: var(--sidebar-color);
    border: var(--border-color);
    height: 8px;
    border-radius: 4px;
    outline: none;
  }

  #animationSeeker::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 16px;
    height: 16px;
    background: #ccc;
    border-radius: 50%;
    cursor: pointer;
    box-shadow: 0 0 5px rgba(0, 0, 0, 0.5);
  }

  #animationTimeDisplay {
    font-family: monospace;
    font-size: 14px;
    min-width: 100px;
    text-align: right;
    text-shadow: var(--text-shadow);
  }

  .divider {
    width: 1px;
    height: 24px;
    background: rgba(255, 255, 255, 0.2);
    margin: 0 5px;
  }

  .speed-control {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 150px;
  }

  .volume-control {
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .speed-label {
    font-family: monospace;
    font-size: 14px;
    text-shadow: var(--text-shadow);
    white-space: nowrap;
    width: 90px;
  }

  .speed-slider {
    flex-grow: 1;
    -webkit-appearance: none;
    appearance: none;
    background: var(--sidebar-color);
    border: var(--border-color);
    height: 8px;
    border-radius: 4px;
    outline: none;
    width: 80px;
  }

  .speed-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 14px;
    height: 14px;
    background: #ccc;
    border-radius: 50%;
    cursor: pointer;
    box-shadow: 0 0 5px rgba(0, 0, 0, 0.5);
  }
</style>
