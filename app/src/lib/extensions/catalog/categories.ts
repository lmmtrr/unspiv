import { spive } from '../../workbench/api.js';
import { filterSceneIndices, relaxedSceneFilter } from '../../base/utils.js';

export function setHiddenCategories(hidden: string[]) {
  const { model } = spive;
  model.directories.hiddenCategories = hidden;
  const { files, selectedDir, selectedScene, sceneFilter } = model.directories;
  const scenes = files?.[selectedDir] ?? [];
  if (!scenes[selectedScene]) return;
  const visible = filterSceneIndices(scenes, sceneFilter, hidden);
  if (!visible.includes(selectedScene) && visible[0] !== undefined) model.selectScene(visible[0]);
}

export function showCategory(hidden: string[]) {
  const { directories } = spive.model;
  const scenes = directories.files?.[directories.selectedDir] ?? [];
  const relaxed = relaxedSceneFilter(scenes, directories.sceneFilter, hidden);
  directories.sceneFilter = relaxed.filterText;
  setHiddenCategories(relaxed.hiddenCategories);
}
