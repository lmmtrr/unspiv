export interface PartRow {
  name: string;
  depth: number;
  parent?: number;
  part?: number;
  parts: number[];
}

export function buildPartTree<T>(partNames: readonly string[], ownerOf: (part: number) => T, parentOf: (node: T) => T | null, nameOf: (node: T) => string): PartRow[] {
  type Entry = { name: string; part: number } | { name: string; node: T };
  const children = new Map<T | null, Set<T>>();
  const owned = new Map<T, number[]>();
  partNames.forEach((_, p) => {
    const owner = ownerOf(p);
    owned.set(owner, [...(owned.get(owner) ?? []), p]);
    for (let node: T | null = owner; node !== null; ) {
      const parent: T | null = parentOf(node);
      const siblings = children.get(parent) ?? new Set<T>();
      if (siblings.has(node)) break;
      children.set(parent, siblings.add(node));
      node = parent;
    }
  });
  const collator = new Intl.Collator(undefined, { numeric: true });
  const entriesOf = (parent: T | null): Entry[] => {
    const entries: Entry[] = (parent === null ? [] : (owned.get(parent) ?? [])).map((part) => ({ name: partNames[part], part }));
    for (const child of children.get(parent) ?? []) {
      let node = child;
      while (!owned.has(node) && children.get(node)?.size === 1) [node] = children.get(node)!;
      const parts = owned.get(node) ?? [];
      if (parts.length === 1 && !children.has(node)) entries.push({ name: partNames[parts[0]], part: parts[0] });
      else entries.push({ name: nameOf(node), node });
    }
    return entries.sort((a, b) => collator.compare(a.name, b.name));
  };
  let roots = entriesOf(null);
  while (roots.length === 1 && 'node' in roots[0]) roots = entriesOf(roots[0].node);
  const rows: PartRow[] = [];
  const stack = roots.reverse().map((entry) => ({ entry, depth: 0, parent: undefined as number | undefined }));
  while (stack.length > 0) {
    const { entry, depth, parent } = stack.pop()!;
    const index = rows.length;
    if ('part' in entry) {
      rows.push({ name: entry.name, depth, parent, part: entry.part, parts: [entry.part] });
      continue;
    }
    rows.push({ name: entry.name, depth, parent, parts: [] });
    for (const child of entriesOf(entry.node).reverse()) stack.push({ entry: child, depth: depth + 1, parent: index });
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const { parent, parts } = rows[i];
    if (parent !== undefined) rows[parent].parts.push(...parts);
  }
  return rows;
}
