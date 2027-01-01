import { expect, test } from 'bun:test';

globalThis.$state = (value) => value;
const { beginFolderLoad, cancelFolderLoad, folderLoad, setFolderLoadCanceller } =
  await import('../src/lib/workbench/services/folderLoad.svelte.js');

test('a newer folder takes over from the one being read', () => {
  const first = beginFolderLoad();
  first.update(0.6);
  const second = beginFolderLoad();
  first.update(0.9);
  first.end();
  expect(first.current).toBe(false);
  expect(second.current).toBe(true);
  expect(folderLoad.ratio).toBe(0);
  second.update(0.4);
  second.update(0.3);
  expect(folderLoad.ratio).toBe(0.4);
  second.end();
  expect(folderLoad.job).toBe(null);
});

test('cancelling stops the backend once and drops the job', () => {
  let stopped = 0;
  setFolderLoadCanceller(() => stopped++);
  cancelFolderLoad();
  expect(stopped).toBe(0);
  const job = beginFolderLoad();
  cancelFolderLoad();
  cancelFolderLoad();
  expect(stopped).toBe(1);
  expect(job.current).toBe(false);
});
