export function sidebarWidthPx() {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width')) || 250;
}

export function isOverSidebar(e, width) {
  if (e.clientX < width) return true;
  const strip = document.getElementById('toolPanel')?.getBoundingClientRect();
  return !!strip && e.clientX < strip.right && e.clientY < strip.bottom;
}
