export interface PartName {
  name: string;
  isShown: boolean;
}

interface Member {
  part: number;
  rest: string;
}

const tokensOf = (name: string): string[] => name.toLowerCase().split(/[_ .-]/);

export function hiddenDefaultParts(parts: readonly PartName[]): number[] {
  const names = parts.map((part) => tokensOf(part.name));
  const endings = new Set(names.filter((_, i) => parts[i].isShown).map((tokens) => tokens[tokens.length - 1]));
  if (endings.size === 0) return [];
  const families = new Map<string, { depth: number; isShown: boolean; sets: Map<number, Member[]> }>();
  names.forEach((tokens, part) => {
    tokens.forEach((token, depth) => {
      const match = /^([a-z]+)(\d+)$/.exec(token);
      if (!match || depth === 0 || match[1].startsWith("lod")) return;
      const key = [...tokens.slice(0, depth), match[1]].join("_");
      const family = families.get(key) ?? { depth, isShown: false, sets: new Map<number, Member[]>() };
      families.set(key, family);
      if (parts[part].isShown) {
        family.isShown = true;
        return;
      }
      const number = Number(match[2]);
      family.sets.set(number, [...(family.sets.get(number) ?? []), { part, rest: tokens.slice(depth + 1).join("_") }]);
    });
  });
  const seen = new Set<number>();
  const chosen: number[] = [];
  for (const { isShown, sets } of [...families.values()].sort((a, b) => a.depth - b.depth)) {
    const members = [...sets.values()].flat();
    if (sets.size < 2 || members.some(({ part }) => seen.has(part))) continue;
    members.forEach(({ part }) => seen.add(part));
    const first = sets.get(Math.min(...sets.keys()))!;
    const others = new Set(members.filter((member) => !first.includes(member)).map(({ rest }) => rest));
    if (isShown || !first.some(({ rest }) => others.has(rest))) continue;
    chosen.push(...first.filter(({ part, rest }) => rest !== "" && endings.has(names[part][names[part].length - 1])).map(({ part }) => part));
  }
  return chosen.sort((a, b) => a - b);
}
