export const VIEW_TOOLS = [
  { id: 'move', titleKey: 'toolMove' },
  { id: 'rotate', titleKey: 'toolRotate' },
  { id: 'zoom', titleKey: 'toolZoom' },
  { id: 'pick', titleKey: 'toolPick' },
  { id: 'light', titleKey: 'toolLight', aims: true, resetKey: 'toolLightReset' },
  { id: 'shower', titleKey: 'toolShower', aims: true, resetKey: 'toolShowerReset' },
];

export const TOOL_ICONS = {
  move: 'M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3',
  rotate: 'M18.5 12A6.5 6.5 0 1 1 12 5.5h3M13 3l2.5 2.5L13 8',
  zoom: 'M10.5 4.5a6 6 0 1 0 0 12a6 6 0 1 0 0-12M15 15l5.5 5.5M8 10.5h5M10.5 8v5',
  pick: 'M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14M12 2v6M12 16v6M2 12h6M16 12h6',
  shower: 'M4 20V7a3 3 0 0 1 6 0v1M6 12a4 4 0 0 1 8 0zM7.5 15v1.5M10 15v3M12.5 15v1.5M16 13l1.5 1.5M16 17l2 2',
  light: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3',
};

const CURSOR_HOTSPOTS = { move: [12, 12], rotate: [12, 12], zoom: [10, 10], pick: [12, 12], shower: [10, 12], light: [12, 9] };
const CURSOR_FALLBACKS = { move: 'move', rotate: 'auto', zoom: 'zoom-in', pick: 'crosshair', shower: 'crosshair', light: 'crosshair' };

function toolCursor(id) {
  const path = TOOL_ICONS[id];
  const stroke = (color, width) => `<path d="${path}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${stroke('#000', 4)}${stroke('#fff', 1.8)}</svg>`;
  const [x, y] = CURSOR_HOTSPOTS[id];
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${x} ${y}, ${CURSOR_FALLBACKS[id]}`;
}

export const TOOL_CURSORS = Object.fromEntries(VIEW_TOOLS.map(({ id }) => [id, toolCursor(id)]));

export const viewTool = $state({ current: 'move', previous: 'move', resets: 0 });

export const isToolAvailable = (tool, renderer) => !tool.aims || !!renderer?.aimTools?.includes(tool.id);

export const activeTool = (renderer) => (VIEW_TOOLS.some((tool) => tool.id === viewTool.current && isToolAvailable(tool, renderer)) ? viewTool.current : viewTool.previous);

export const isAimTool = (id) => VIEW_TOOLS.some((tool) => tool.id === id && tool.aims);

export const dragTool = (id) => (isAimTool(id) ? 'rotate' : id);

export function resetTarget(renderer) {
  const active = activeTool(renderer);
  if (isAimTool(active)) return active;
  return renderer?.aimTools?.includes('light') && renderer.isAimPlaced('light') ? 'light' : null;
}

export function resetTool(renderer, id) {
  renderer?.resetAim?.(id);
  viewTool.resets++;
}

export function selectTool(id) {
  if (!isAimTool(id)) viewTool.previous = id;
  viewTool.current = id;
}
