import { describe, expect, test } from 'bun:test';
import { layoutTree } from '../src/lib/base/treeLayout.js';
import { buildPartTree } from '../src/lib/extensions/model3d/partTree.ts';

const node = (name, parent = null) => ({ name, parent });

const partTree = (owners, names = owners.map((o) => o.name)) =>
  buildPartTree(names, (p) => owners[p], (n) => n.parent, (n) => n.name).map((r) => [r.name, r.depth, r.parent, r.part, r.parts]);

describe('buildPartTree', () => {
  test('groups parts by parent and drops the common root and single-child chains', () => {
    const root = node('root');
    const room = node('room', node('wrapper', root));
    const yard = node('yard', root);
    const owners = [node('chair10', room), node('chair2', room), node('tree', yard), node('lamp', root)];
    expect(partTree(owners)).toEqual([
      ['lamp', 0, undefined, 3, [3]],
      ['room', 0, undefined, undefined, [0, 1]],
      ['chair2', 1, 1, 1, [1]],
      ['chair10', 1, 1, 0, [0]],
      ['tree', 0, undefined, 2, [2]],
    ]);
  });

  test('a node with its own mesh and children lists both', () => {
    const house = node('house', node('root'));
    const other = node('other', house.parent);
    expect(partTree([house, node('door', house), other])).toEqual([
      ['house', 0, undefined, undefined, [0, 1]],
      ['door', 1, 0, 1, [1]],
      ['house', 1, 0, 0, [0]],
      ['other', 0, undefined, 2, [2]],
    ]);
  });

  test('parts under one parent stay a flat list', () => {
    const root = node('root');
    expect(partTree([node('a', root), node('b', root)]).map((r) => r[1])).toEqual([0, 0]);
  });

  test('handles very deep chains', () => {
    let deep = node('n0');
    for (let i = 1; i < 20000; i++) deep = node(`n${i}`, deep);
    expect(partTree([deep, node('x')])).toHaveLength(2);
  });
});

describe('layoutTree', () => {
  const items = [
    { index: 0 },
    { index: 1, parent: 0 },
    { index: 2, parent: 1 },
    { index: 3, parent: 0 },
    { index: 4 },
  ];
  const shown = (expanded, matching = null) => {
    const { groups, open } = layoutTree(items, (i) => expanded.includes(i), matching && new Set(matching));
    return { rows: groups.flatMap((g) => [g.head.index, ...g.children.map((c) => c.index)]), open: [...open] };
  };

  test('shows children only below expanded parents', () => {
    expect(shown([]).rows).toEqual([0, 4]);
    expect(shown([0]).rows).toEqual([0, 1, 3, 4]);
    expect(shown([1]).rows).toEqual([0, 4]);
    expect(shown([0, 1]).rows).toEqual([0, 1, 2, 3, 4]);
  });

  test('a filter reveals the path to each match', () => {
    expect(shown([], [2])).toEqual({ rows: [0, 1, 2], open: [0, 1] });
  });

  test('a matching parent can be expanded to its other children', () => {
    expect(shown([], [0]).rows).toEqual([0]);
    expect(shown([0], [0]).rows).toEqual([0, 1, 3]);
  });
});
