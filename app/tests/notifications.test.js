import { expect, test } from 'bun:test';

globalThis.$state = (value) => value;
const { getNotifications, holdNotification, releaseNotification, showNotification } = await import('../src/lib/workbench/services/notifications.svelte.js');

test('a held notification stays until it is released', async () => {
  const shown = getNotifications();
  showNotification('kept', 'error', 20);
  showNotification('gone', 'error', 20);
  const [{ id }] = shown;
  holdNotification(id);
  await Bun.sleep(60);
  expect(shown.map((n) => n.message)).toEqual(['kept']);
  releaseNotification(id);
  await Bun.sleep(60);
  expect(shown).toEqual([]);
});
