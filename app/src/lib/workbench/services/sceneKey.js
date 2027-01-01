export function sceneKey(scene) {
  return typeof scene === 'string' ? scene : (scene.catalogEntry?.id ?? scene.name);
}
