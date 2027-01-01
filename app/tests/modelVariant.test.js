import { expect, test } from 'bun:test';
import { entryIdOf } from '../src/lib/extensions/model3d/variant';

test('entry id carries only a variant other than the default', () => {
  const catalogEntry = { id: 'a/body.uasset', variants: ['x', 'y'], variant: 1 };
  expect(entryIdOf({ catalogEntry })).toBe('a/body.uasset');
  expect(entryIdOf({ catalogEntry, variant: 1 })).toBe('a/body.uasset');
  expect(entryIdOf({ catalogEntry, variant: 0 })).toBe('a/body.uasset?variant=0');
});
