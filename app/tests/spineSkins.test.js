import { describe, expect, test } from 'bun:test';
import { carrySkins, getInitialSkinName, isEmptySkin } from '../src/lib/extensions/spine/SpineCommon.js';

function skin(name, attachments = [], extra = {}) {
  return { name, attachments, bones: [], constraints: [], ...extra };
}

describe('isEmptySkin', () => {
  test('skin without attachments, bones or constraints is empty', () => {
    expect(isEmptySkin(skin('Face_01'))).toBe(true);
    expect(isEmptySkin(skin('Face_02', [undefined, {}]))).toBe(true);
  });
  test('skin with an attachment, bone or constraint is not empty', () => {
    expect(isEmptySkin(skin('a', [{ face: {} }]))).toBe(false);
    expect(isEmptySkin(skin('b', [], { bones: [{}] }))).toBe(false);
    expect(isEmptySkin(skin('c', [], { constraints: [{}] }))).toBe(false);
  });
});

describe('getInitialSkinName', () => {
  test('skips empty appearance skins', () => {
    expect(getInitialSkinName([skin('default', [{ face: {} }]), skin('Face_01'), skin('Face_02')])).toBe('default');
    expect(getInitialSkinName([skin('default'), skin('Face_01'), skin('outfit', [{ body: {} }])])).toBe('outfit');
  });
  test('picks the skin with the most attachments', () => {
    const shadow = skin('A_shadow', [{ shadow: {} }]);
    const body = skin('body', [undefined, { head: {}, face: {} }, { arm: {} }]);
    expect(getInitialSkinName([shadow, body, skin('Z_shadow', [{ shadow: {} }])])).toBe('body');
  });
  test('keeps the first skin when counts are equal', () => {
    expect(getInitialSkinName([skin('red', [{ body: {} }]), skin('blue', [{ body: {} }])])).toBe('red');
  });
});

describe('carrySkins', () => {
  const available = ['shadow', 'owl', 'summer'];
  test('a skin chosen on load is not carried', () => {
    expect(carrySkins({ initial: ['shadow'], checked: ['shadow'] }, ['owl'], available)).toBe(null);
  });
  test('an added skin is shown together with the next model', () => {
    expect(carrySkins({ initial: ['fox'], checked: ['fox', 'shadow'] }, ['owl'], available)).toEqual(['owl', 'shadow']);
  });
  test('a switched skin replaces the one chosen on load', () => {
    expect(carrySkins({ initial: ['fox'], checked: ['summer'] }, ['owl'], available)).toEqual(['summer']);
  });
  test('a skin missing from the next model is ignored', () => {
    expect(carrySkins({ initial: ['fox'], checked: ['winter'] }, ['owl'], available)).toBe(null);
  });
});
