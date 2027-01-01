import { dirPartOf, stripPrefix, readSourceFile, writeExportFile, writeExportJson, copySourceFiles } from '../../base/modelFiles.js';
import { resolveLive2DSettings } from './Live2DCommon.js';

const EXPRESSION_NAME = 'unspiv';

function collectLive2DReferences(settingsJson, isCubism2) {
  const refs = [];
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0) refs.push(value);
  };
  const addMotionGroups = (groups, fileKey, soundKey) => {
    for (const group of Object.values(groups || {})) {
      for (const motion of group || []) {
        add(motion?.[fileKey]);
        add(motion?.[soundKey]);
      }
    }
  };
  if (isCubism2) {
    add(settingsJson.model);
    (settingsJson.textures || []).forEach(add);
    add(settingsJson.physics);
    add(settingsJson.pose);
    (settingsJson.expressions || []).forEach(expression => add(expression?.file));
    addMotionGroups(settingsJson.motions, 'file', 'sound');
  } else {
    const fileReferences = settingsJson.FileReferences || {};
    add(fileReferences.Moc);
    (fileReferences.Textures || []).forEach(add);
    add(fileReferences.Physics);
    add(fileReferences.Pose);
    add(fileReferences.DisplayInfo);
    add(fileReferences.UserData);
    (fileReferences.Expressions || []).forEach(expression => add(expression?.File));
    addMotionGroups(fileReferences.Motions, 'File', 'Sound');
  }
  return refs;
}

function findPatternOffsets(bytes, pattern, limit = 2) {
  const offsets = [];
  const last = bytes.length - pattern.length;
  const first = pattern[0];
  for (let i = 0; i <= last; i++) {
    if (bytes[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < pattern.length; j++) {
      if (bytes[i + j] !== pattern[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      offsets.push(i);
      if (offsets.length >= limit) break;
    }
  }
  return offsets;
}

function patchMocDefaults(bytes, defaults, parameters) {
  if (!Array.isArray(defaults) || defaults.length === 0) return null;
  for (const littleEndian of [true, false]) {
    const pattern = new Uint8Array(defaults.length * 4);
    const patternView = new DataView(pattern.buffer);
    defaults.forEach((value, index) => patternView.setFloat32(index * 4, value, littleEndian));
    const offsets = findPatternOffsets(bytes, pattern);
    if (offsets.length !== 1) continue;
    const patched = bytes.slice();
    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
    for (const parameter of parameters) {
      if (!Number.isInteger(parameter.index) || parameter.index < 0 || parameter.index >= defaults.length) continue;
      view.setFloat32(offsets[0] + parameter.index * 4, parameter.value, littleEndian);
    }
    return patched;
  }
  return null;
}

function buildExpressionFile(parameters, isCubism2) {
  if (isCubism2) {
    return {
      type: 'Live2D Expression',
      fade_in: 0,
      fade_out: 0,
      params: parameters.map(parameter => ({ id: parameter.id, val: parameter.value, calc: 'set' }))
    };
  }
  return {
    Type: 'Live2D Expression',
    FadeInTime: 0,
    FadeOutTime: 0,
    Parameters: parameters.map(parameter => ({ Id: parameter.id, Value: parameter.value, Blend: 'Overwrite' }))
  };
}

function registerExpression(settingsJson, isCubism2, expressionFile) {
  if (isCubism2) {
    const list = Array.isArray(settingsJson.expressions) ? settingsJson.expressions : [];
    settingsJson.expressions = [
      ...list.filter(expression => expression && expression.name !== EXPRESSION_NAME),
      { name: EXPRESSION_NAME, file: expressionFile }
    ];
    return;
  }
  settingsJson.FileReferences = settingsJson.FileReferences || {};
  const list = Array.isArray(settingsJson.FileReferences.Expressions) ? settingsJson.FileReferences.Expressions : [];
  settingsJson.FileReferences.Expressions = [
    ...list.filter(expression => expression && expression.Name !== EXPRESSION_NAME),
    { Name: EXPRESSION_NAME, File: expressionFile }
  ];
}

export async function exportLive2DModel(dirName, scene, renderer, targetDir) {
  const settings = await resolveLive2DSettings(dirName, scene);
  const prefix = dirPartOf(settings.file);
  const settingsName = stripPrefix(settings.file, prefix);
  let settingsJson = settings.json;
  if (!settingsJson) {
    const bytes = await readSourceFile(dirName, settings.file);
    if (bytes) {
      try {
        settingsJson = JSON.parse(new TextDecoder().decode(bytes));
      } catch { }
    }
  }
  if (!settingsJson) return null;
  const isCubism2 = typeof settingsJson.model === 'string';
  const references = collectLive2DReferences(settingsJson, isCubism2);
  const extraMotions = scene.motionFiles || [];
  await copySourceFiles(
    dirName,
    targetDir,
    [...references, ...extraMotions].map(ref => `${prefix}${ref}`),
    prefix
  );
  const edits = renderer.getModelEdits() || {};
  const parameters = edits.parameters || [];
  let settingsModified = false;
  if (parameters.length > 0) {
    const mocFile = isCubism2 ? settingsJson.model : settingsJson.FileReferences?.Moc;
    const mocBytes = mocFile ? await readSourceFile(dirName, `${prefix}${mocFile}`) : null;
    const patchedMoc = mocBytes ? patchMocDefaults(mocBytes, edits.parameterDefaults, parameters) : null;
    if (patchedMoc) {
      await writeExportFile(targetDir, mocFile, patchedMoc);
    } else {
      const base = settingsName
        .replace(/\.model3\.json$/i, '')
        .replace(/\.model\.json$/i, '')
        .replace(/\.json$/i, '') || 'model';
      const expressionFile = `${base}.${EXPRESSION_NAME}.${isCubism2 ? 'exp.json' : 'exp3.json'}`;
      await writeExportJson(targetDir, expressionFile, buildExpressionFile(parameters, isCubism2));
      registerExpression(settingsJson, isCubism2, expressionFile);
      settingsModified = true;
    }
  }
  if (settingsModified) {
    await writeExportJson(targetDir, settingsName, settingsJson);
  } else {
    const bytes = await readSourceFile(dirName, settings.file);
    if (bytes) await writeExportFile(targetDir, settingsName, bytes);
  }
  return true;
}
