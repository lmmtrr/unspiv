import type { CatalogScene } from '../../workbench/services/sceneTypes';

export function entryIdOf({ catalogEntry, variant }: Pick<CatalogScene, 'catalogEntry' | 'variant'>): string {
  return variant === undefined || variant === catalogEntry.variant ? catalogEntry.id : `${catalogEntry.id}?variant=${variant}`;
}
