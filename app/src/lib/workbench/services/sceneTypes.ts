export interface CatalogEntry {
  id: string;
  name: string;
  kind: string;
  engine: string;
  folder: number;
  fileCount: number;
  missingCount: number;
  category?: string;
  media?: string;
  subAsset?: boolean;
  scene?: string;
  variants?: string[];
  variant?: number;
  besideModel?: boolean;
}

export interface CatalogScene {
  name: string;
  mainExt: string;
  atlasExt: string;
  files: string[];
  isMerged: boolean;
  kind: string;
  category?: string;
  icon: string;
  catalogEntry: CatalogEntry;
  binaryFile?: BinaryFile;
  diffStatus?: '' | 'added' | 'changed';
  variant?: number;
}

export interface BinaryFile {
  path: string;
  size: number;
  media?: 'image' | 'video' | 'audio' | 'text' | 'model' | 'font' | null;
  container?: 'acb' | 'adx' | 'hca' | 'wem' | 'usm' | 'bk2' | 'dds' | 'tga' | 'tiff' | 'psd' | null;
  textures?: Record<string, string>;
  package?: { path: string; name: string };
  packed?: boolean;
}
