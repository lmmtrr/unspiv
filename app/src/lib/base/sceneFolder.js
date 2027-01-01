export function sceneFolder(dir, scene) {
  if (!scene) return dir;
  const { binaryFile } = scene;
  const path = (binaryFile?.package?.path ?? binaryFile?.path ?? dir + scene.name).replace(/\\/g, '/');
  return path.slice(0, path.lastIndexOf('/') + 1);
}
