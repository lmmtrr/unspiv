import {
  IMAGE_EXTENSIONS, commonDirPrefix, stripPrefix, readSourceFile, writeExportFile,
  copySourceFiles, listDirFiles, filterImages, collectAtlasImages,
} from '../../base/modelFiles.js';

function patchSpineJson(text, edits) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const patchNamed = (list, table) => {
    if (!Array.isArray(list)) return;
    for (const [name, props] of Object.entries(table || {})) {
      const target = list.find(item => item && item.name === name);
      if (!target) continue;
      for (const [prop, value] of Object.entries(props)) {
        target[prop] = value;
      }
    }
  };
  patchNamed(data.bones, edits.bones);
  patchNamed(data.ik, edits.ik);
  patchNamed(data.transform, edits.transform);
  patchNamed(data.path, edits.path);
  const slots = Array.isArray(data.slots) ? data.slots : null;
  const findSlot = ({ slotName, slotIndex }) => slots && ((slotName && slots.find(s => s && s.name === slotName)) || slots[slotIndex]);
  for (const chosen of edits.chosenAttachments || []) {
    const slot = findSlot(chosen);
    if (slot) slot.attachment = chosen.name;
  }
  for (const hidden of edits.hiddenAttachments || []) {
    const slot = findSlot(hidden);
    if (slot && slot.attachment === hidden.name) delete slot.attachment;
  }
  return JSON.stringify(data);
}

function hasSpineEdits(edits) {
  return (edits.skeletons || []).some(skeleton =>
    (skeleton.hiddenAttachments || []).length > 0 ||
    (skeleton.chosenAttachments || []).length > 0 ||
    ['bones', 'ik', 'transform', 'path'].some(kind => Object.keys(skeleton[kind] || {}).length > 0)
  );
}

export async function exportSpineModel(dirName, renderer, targetDir) {
  const edits = renderer.getModelEdits();
  if (!edits) return null;
  const sourceFiles = await renderer.getSourceFiles();
  const baseNames = edits.skeletons.map(skeleton => skeleton.fileName);
  const prefix = commonDirPrefix(baseNames);
  const atlasImages = await collectAtlasImages(dirName, sourceFiles.filter(file => /\.(atlas|txt)$/i.test(file)));
  const dirFiles = await listDirFiles(dirName, prefix);
  const copied = await copySourceFiles(dirName, targetDir, [
    ...sourceFiles,
    ...atlasImages,
    ...filterImages(dirFiles, baseNames)
  ], prefix);
  if (!Array.from(copied).some(file => IMAGE_EXTENSIONS.test(file))) {
    await copySourceFiles(dirName, targetDir, filterImages(dirFiles), prefix);
  }
  if (!edits.isJson) {
    return { warning: hasSpineEdits(edits) ? 'exportModelSkelParamsIgnored' : null };
  }
  for (const skeleton of edits.skeletons) {
    const relPath = `${skeleton.fileName}${edits.mainExt}`;
    const bytes = await readSourceFile(dirName, relPath);
    if (!bytes) continue;
    const patched = patchSpineJson(new TextDecoder().decode(bytes), skeleton);
    if (!patched) continue;
    await writeExportFile(targetDir, stripPrefix(relPath, prefix), new TextEncoder().encode(patched));
  }
  return true;
}
