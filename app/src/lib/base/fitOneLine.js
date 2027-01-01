const MIN_FONT_SIZE = 9;
const STEP = 0.5;
const nodes = new Set();
let frame = 0;

function overflows(node) {
  return node.clientWidth > 0 && node.scrollWidth > node.clientWidth;
}

function fitAll() {
  frame = 0;
  for (const node of nodes) node.style.fontSize = '';
  let size = Infinity;
  for (const node of nodes) {
    const base = parseFloat(getComputedStyle(node).fontSize);
    size = Math.min(size, base);
    if (overflows(node)) size = Math.min(size, Math.floor((base * node.clientWidth) / node.scrollWidth / STEP) * STEP);
  }
  if (!Number.isFinite(size)) return;
  size = Math.max(MIN_FONT_SIZE, size);
  const apply = () => {
    for (const node of nodes) node.style.fontSize = `${size}px`;
  };
  apply();
  while (size > MIN_FONT_SIZE && [...nodes].some(overflows)) {
    size = Math.max(MIN_FONT_SIZE, size - STEP);
    apply();
  }
}

function schedule() {
  if (frame) return;
  frame = requestAnimationFrame(fitAll);
}

export function fitOneLine(node, _key) {
  nodes.add(node);
  let width = -1;
  const observer = new ResizeObserver((entries) => {
    const next = entries[0]?.contentRect.width ?? 0;
    if (next === width) return;
    width = next;
    schedule();
  });
  observer.observe(node);
  schedule();
  return {
    update: schedule,
    destroy() {
      observer.disconnect();
      nodes.delete(node);
      schedule();
    },
  };
}
