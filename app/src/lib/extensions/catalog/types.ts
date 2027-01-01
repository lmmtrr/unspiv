import type { CatalogEntry } from '../../workbench/services/sceneTypes';

export type { BinaryFile, CatalogEntry, CatalogScene } from '../../workbench/services/sceneTypes';

export interface ScanStats {
  files: number;
  scanned: number;
  cached: number;
  errors: number;
  keyErrors: number;
  millis: number;
}

export interface OpenResult {
  root: string;
  folders: string[];
  entries: CatalogEntry[];
  stats: ScanStats;
}

export interface StageResult {
  dir: string;
  scenes: Array<{ name: string; mainExt: string; atlasExt: string; files: string[]; isMerged: boolean }>;
}
