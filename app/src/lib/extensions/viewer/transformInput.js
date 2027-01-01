import { isModifierHeld, modifierFromKey } from '../../platform/keybinding/modifierBindings.svelte.js';
import { sidebarWidthPx } from '../../base/sidebarWidth.js';
import { activeTool, dragTool, isAimTool, TOOL_CURSORS, viewTool } from './viewTool.svelte.js';

function getSidebarWidth() {
  return sidebarWidthPx();
}

const CONTROLLER_HEIGHT = 80;
const DRAG_ZOOM_PER_HEIGHT = 4;
const CLICK_SLOP_PX = 4;

const MODE_CURSORS = { ...TOOL_CURSORS, move: 'grabbing' };

function wrapDegrees(deg) {
  return deg - 360 * Math.ceil((deg - 180) / 360);
}

export const isPickModifier = (e) => isModifierHeld('pick', e);

export const isPickActive = (e) => isPickModifier(e) || (viewTool.current === 'pick' && !modifierMode(e));

export const isViewerPoint = (x, y) => x > getSidebarWidth() && (window.innerHeight - y > CONTROLLER_HEIGHT);

function modifierMode(e) {
  if (isModifierHeld('rotate', e)) return 'rotate';
  if (isModifierHeld('zoom', e)) return 'zoom';
  if (isModifierHeld('move', e)) return 'move';
  return null;
}

export const hasModifier = (e) => isPickModifier(e) || modifierMode(e) !== null;

export function createTransformAction(spive) {
  const { model, view, contextKeys } = spive;
  let areaMode = null;
  let inViewer = false;
  let startX = 0;
  let startY = 0;
  let mouseDown = false;
  let click = null;
  let lastX = 0;
  let lastY = 0;
  const dialogOpen = () => !!contextKeys.get('settingsDialogOpen') || !!contextKeys.get('sceneGridOpen');
  const insideNoTransform = (e) => !!e.target?.closest?.('[data-no-transform]');
  const isInViewer = isViewerPoint;
  const currentMode = (e) => (inViewer && modifierMode(e)) || dragTool(areaMode);
  function updateCursor(e) {
    let cursor = 'default';
    if (mouseDown) {
      const mode = currentMode(e);
      if (mode) cursor = MODE_CURSORS[mode];
    } else if (isInViewer(lastX, lastY)) {
      const mode = modifierMode(e) ?? activeTool(model.renderer);
      cursor = isPickActive(e) ? TOOL_CURSORS.pick : mode === 'move' ? 'grab' : MODE_CURSORS[mode];
    }
    document.body.style.cursor = cursor;
  }
  function aim(tool, e) {
    const rect = model.renderer.getCanvas().getBoundingClientRect();
    model.renderer.pointAim(tool, e.clientX - rect.left, e.clientY - rect.top);
  }
  function setScale(scale) {
    const { transform } = view;
    const newScale = Math.min(view.SCALE_MAX, Math.max(view.SCALE_MIN, scale));
    const ratio = newScale / transform.scale;
    view.transform = {
      ...transform,
      scale: newScale,
      moveX: transform.moveX * ratio,
      moveY: transform.moveY * ratio,
    };
  }
  function handleMouseDown(e) {
    if (dialogOpen() || !model.initialized || model.processing || insideNoTransform(e)) return;
    if (e.button === 2) return;
    const viewer = isInViewer(e.clientX, e.clientY);
    if (e.button !== 0 && !viewer) return;
    if (viewer && e.button === 0 && isPickActive(e)) return;
    startX = e.clientX;
    startY = e.clientY;
    mouseDown = true;
    inViewer = viewer;
    if (!inViewer) areaMode = null;
    else if (e.button === 1) areaMode = 'zoom';
    else areaMode = activeTool(model.renderer);
    if (inViewer && (e.button === 1 || modifierMode(e))) e.preventDefault();
    lastX = e.clientX;
    lastY = e.clientY;
    updateCursor(e);
    click = viewer && isAimTool(areaMode) && !modifierMode(e) ? { tool: areaMode, x: e.clientX, y: e.clientY } : null;
  }
  function handleMouseMove(e) {
    lastX = e.clientX;
    lastY = e.clientY;
    updateCursor(e);
    if (!mouseDown) return;
    if (click && Math.hypot(e.clientX - click.x, e.clientY - click.y) < CLICK_SLOP_PX) return;
    click = null;
    const { transform } = view;
    const mode = currentMode(e);
    if (mode === 'move') {
      view.transform = {
        ...transform,
        moveX: transform.moveX + (e.clientX - startX),
        moveY: transform.moveY + (e.clientY - startY),
      };
    } else if (mode === 'rotate' && model.renderer?.orbitControls) {
      const tool = activeTool(model.renderer);
      if (isAimTool(tool)) model.renderer.turnWithAim?.(tool, modifierMode(e) !== 'rotate');
      view.transform = {
        ...transform,
        orbitX: (transform.orbitX ?? 0) + ((e.clientX - startX) / window.innerWidth) * 360.0,
        orbitY: wrapDegrees((transform.orbitY ?? 0) + ((e.clientY - startY) / window.innerHeight) * 180.0),
      };
    } else if (mode === 'rotate') {
      const delta = ((e.clientY - startY) / window.innerHeight) * 180.0;
      view.transform = { ...transform, rotate: transform.rotate + delta };
    } else if (mode === 'zoom') {
      const dy = e.clientY - startY;
      setScale(transform.scale * 2 ** (-dy * DRAG_ZOOM_PER_HEIGHT / window.innerHeight));
    }
    startX = e.clientX;
    startY = e.clientY;
  }
  function handleMouseUp(e) {
    if (click && e.type === 'mouseup' && activeTool(model.renderer) === click.tool) aim(click.tool, e);
    click = null;
    mouseDown = false;
    inViewer = false;
    areaMode = null;
    updateCursor(e);
  }
  function handleMouseOut(e) {
    if (!e.relatedTarget) handleMouseUp(e);
  }
  function handleModifierKey(e) {
    if (modifierFromKey(e.key)) updateCursor(e);
    if (e.key === 'Alt') e.preventDefault();
  }
  function handleWheel(e) {
    if (dialogOpen() || !model.initialized || insideNoTransform(e)) return;
    if (!isInViewer(e.clientX, e.clientY)) return;
    const { transform } = view;
    const baseScaleStep = 0.1;
    const scaleFactor = 0.1;
    const scaleStep = baseScaleStep + Math.abs(transform.scale - 1) * scaleFactor;
    setScale(transform.scale - Math.sign(e.deltaY) * scaleStep);
  }
  return function transformAction(_node) {
    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    window.addEventListener('mouseout', handleMouseOut);
    window.addEventListener('keydown', handleModifierKey);
    window.addEventListener('keyup', handleModifierKey);
    window.addEventListener('wheel', handleWheel, { passive: false });
    return {
      destroy() {
        window.removeEventListener('mousedown', handleMouseDown);
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
        window.removeEventListener('mouseout', handleMouseOut);
        window.removeEventListener('keydown', handleModifierKey);
        window.removeEventListener('keyup', handleModifierKey);
        window.removeEventListener('wheel', handleWheel);
      },
    };
  };
}
