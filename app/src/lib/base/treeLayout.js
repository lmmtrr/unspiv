/**
 * @template {{ index: number, parent?: number }} T
 * @param {T[]} items
 * @param {(index: number) => boolean} isExpanded
 * @param {Set<number> | null} matching
 * @returns {{ groups: Array<{ head: T, children: T[] }>, open: Set<number> }}
 */
export function layoutTree(items, isExpanded, matching) {
  const groups = [];
  const open = new Set();
  const rows = new Map();
  const aboveMatch = new Set();
  if (matching) {
    const parents = new Map(items.map((item) => [item.index, item.parent]));
    for (const index of matching) {
      for (let p = parents.get(index); p !== undefined && !aboveMatch.has(p); p = parents.get(p)) aboveMatch.add(p);
    }
  }
  for (const item of items) {
    const parent = item.parent === undefined ? undefined : rows.get(item.parent);
    const matched = !matching || matching.has(item.index);
    const inherited = !!parent && (parent.matched || parent.inherited);
    const shown = inherited ? parent.shown && isExpanded(item.parent) : matched || aboveMatch.has(item.index);
    const group = parent?.group ?? { head: item, children: [] };
    if (parent && shown) group.children.push(item);
    if (!parent && shown) groups.push(group);
    if (isExpanded(item.index) || (!matched && !inherited && aboveMatch.has(item.index))) open.add(item.index);
    rows.set(item.index, { matched, inherited, shown, group });
  }
  return { groups, open };
}
