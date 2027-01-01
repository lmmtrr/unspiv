import { expect, test } from 'bun:test';

globalThis.$state = /** @type {any} */ ((value) => value);
const { activeTool, dragTool, resetTarget, selectTool } = await import('../src/lib/extensions/viewer/viewTool.svelte.js');

test('an aim tool always turns on a drag, whichever tool was used before it', () => {
  const both = { aimTools: ['shower', 'light'] };
  for (const id of ['move', 'zoom', 'rotate', 'pick']) {
    selectTool(id);
    expect(dragTool(id)).toBe(id);
    for (const aim of ['shower', 'light', 'light']) {
      selectTool(aim);
      expect(activeTool(both)).toBe(aim);
      expect(dragTool(aim)).toBe('rotate');
    }
    expect(activeTool({ aimTools: [] })).toBe(id);
  }
});

test('the active aim tool can be reset, and a placed light with any tool', () => {
  const renderer = { aimTools: ['shower', 'light'], isAimPlaced: () => false };
  const placed = { ...renderer, isAimPlaced: () => true };
  selectTool('shower');
  expect(resetTarget(placed)).toBe('shower');
  selectTool('light');
  expect(resetTarget(renderer)).toBe('light');
  selectTool('move');
  expect(resetTarget(renderer)).toBeNull();
  expect(resetTarget(placed)).toBe('light');
  expect(resetTarget({})).toBeNull();
});
