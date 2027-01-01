import { expect, test } from 'bun:test';
import { sceneFolder } from '../src/lib/base/sceneFolder.js';

test('the folder of the selected scene is opened', () => {
  expect(sceneFolder('D:/data/', { name: 'chara/a.skel' })).toBe('D:/data/chara/');
  expect(sceneFolder('D:/data/', { name: 'a' })).toBe('D:/data/');
});

test('the root is opened when no scene is selected', () => {
  expect(sceneFolder('D:/data/', null)).toBe('D:/data/');
});

test('a file scene uses its own path, or the archive that holds it', () => {
  expect(sceneFolder('D:/data/', { name: 'x', binaryFile: { path: 'E:\\raw\\x.bin' } })).toBe('E:/raw/');
  expect(sceneFolder('D:/data/', { name: 'x', binaryFile: { path: 'x', package: { path: 'E:\\raw\\p.zip', name: 'x' } } })).toBe('E:/raw/');
});
