import { describe, expect, test } from 'bun:test';
import { hasUrlAuthority, hasUrlScheme, isLocalAssetUrl, isRemoteUrl, isWebUrl, withTrailingSlash } from '../src/lib/base/url.js';
import { createSorter, filterSceneIndices, findIdleAnimation, getSortableKey, initialHiddenCategories, lastPathName, parseBackgroundImageUrl, relaxedSceneFilter, sanitizeFilename, sanitizeInputUrl } from '../src/lib/base/utils.js';
import { sceneKind } from '../src/lib/base/sceneIcons.js';

describe('url', () => {
  test('classifies urls', () => {
    expect(isWebUrl('https://example.com/a')).toBe(true);
    expect(isWebUrl('C:/a/b')).toBe(false);
    expect(hasUrlScheme('data:image/png;base64,')).toBe(true);
    expect(hasUrlAuthority('data:image/png;base64,')).toBe(false);
    expect(isLocalAssetUrl('http://asset.localhost/C%3A/a.png')).toBe(true);
    expect(isLocalAssetUrl('asset://localhost/a.png')).toBe(true);
    expect(isRemoteUrl('http://asset.localhost/a.png')).toBe(false);
    expect(isRemoteUrl('https://example.com/a.png')).toBe(true);
    expect(withTrailingSlash('a')).toBe('a/');
    expect(withTrailingSlash('a/')).toBe('a/');
  });
});

describe('utils', () => {
  test('keeps only the last name of a path', () => {
    expect(['a/b/c', 'c', 'a/b/', 'body / arm', 'a/body / arm', '/', undefined].map(lastPathName)).toEqual(['c', 'c', 'b/', 'body / arm', 'body / arm', '/', '']);
  });

  test('sorts numbers naturally', () => {
    const names = ['a10', 'a2', 'a1'];
    expect(names.sort(createSorter(n => n))).toEqual(['a1', 'a2', 'a10']);
    expect(getSortableKey('x1', 3)).toBe('x001');
  });

  test('filters scenes by text and hidden kind', () => {
    const scenes = [{ name: 'Alpha', icon: 'spine' }, { name: 'beta', icon: 'live2d' }, { name: 'Alphabet', mainExt: '.moc3' }];
    expect(filterSceneIndices(scenes, 'alpha')).toEqual([0, 2]);
    expect(filterSceneIndices(scenes, '', ['live2d'])).toEqual([0]);
    expect(sceneKind(scenes[2])).toBe('live2d');
    expect(sceneKind({ mainExt: '.skel' })).toBe('spine');
  });

  test('shows only the first present kind initially', () => {
    const scenes = [{ name: 'a', icon: 'image' }, { name: 'b', icon: 'spine' }, { name: 'c', icon: 'image' }, { name: 'd', icon: 'live2d' }];
    const hidden = initialHiddenCategories(scenes);
    expect(hidden).toEqual(['live2d', 'image']);
    expect(filterSceneIndices(scenes, '', hidden)).toEqual([1]);
    expect(initialHiddenCategories([{ name: 'a', icon: 'image' }])).toEqual([]);
    expect(initialHiddenCategories([])).toEqual([]);
  });

  test('drops only the conditions that would leave a chosen kind empty', () => {
    const scenes = [{ name: 'alpha', icon: 'character', diffStatus: 'changed' }, { name: 'beta', icon: 'image' }, { name: 'gamma', icon: 'spine', diffStatus: 'added' }];
    const relaxed = (text, hidden) => Object.values(relaxedSceneFilter(scenes, text, hidden));
    expect(relaxed('bet', ['character', 'spine'])).toEqual(['bet', ['character', 'spine']]);
    expect(relaxed('alp', ['character', 'spine'])).toEqual(['', ['character', 'spine']]);
    expect(relaxed('alp', ['character', 'image', 'unchanged'])).toEqual(['', ['character', 'image', 'unchanged']]);
    expect(relaxed('bet', ['character', 'spine', 'unchanged'])).toEqual(['bet', ['character', 'spine']]);
    expect(relaxed('alp', ['character', 'spine', 'unchanged'])).toEqual(['', ['character', 'spine']]);
  });

  test('finds idle animations', () => {
    expect(findIdleAnimation([{ name: 'run' }, { name: 'Wait_01.motion3' }])?.name).toBe('Wait_01.motion3');
    expect(findIdleAnimation([{ name: 'x', value: 'idle,0' }, { name: 'idle' }])?.name).toBe('x');
    expect(findIdleAnimation([{ name: 'run' }])).toBeNull();
  });

  test('sanitizes names and urls', () => {
    expect(sanitizeFilename('a/b:c*?')).toBe('a_b_c__');
    const long = sanitizeFilename(Array.from({ length: 60 }, (_, i) => `Recorded (${i})`).join(', '));
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.startsWith('Recorded (0), Recorded (1)')).toBe(true);
    expect(sanitizeFilename(`${'a'.repeat(100)}.glb`)).toBe(`${'a'.repeat(76)}.glb`);
    expect(parseBackgroundImageUrl('url("x.png")')).toBe('x.png');
    expect(parseBackgroundImageUrl('none')).toBeNull();
    expect(sanitizeInputUrl('https://github.com/o/r/blob/main/a/b.json')).toBe('https://raw.githubusercontent.com/o/r/main/a/b.json');
    expect(sanitizeInputUrl('C:/a')).toBe('C:/a');
  });
});
