import type { ScanStats } from './types';

export const catalogState = $state<{
  root: string;
  stats: ScanStats | null;
  diffVersion: number;
}>({
  root: '',
  stats: null,
  diffVersion: 0,
});
