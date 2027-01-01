import { Material } from '@babylonjs/core/Materials/material';
import { Constants } from '@babylonjs/core/Engines/constants';
import { RenderingGroup } from '@babylonjs/core/Rendering/renderingGroup';
import type { SubMesh } from '@babylonjs/core/Meshes/subMesh';

export interface UnityStencil {
  ref: number;
  compare: number;
  pass: number;
  fail: number;
  depthFail?: number;
  readMask?: number;
  writeMask?: number;
}

export const UNITY_QUEUE = { opaque: 2000, cutout: 2450, transparent: 3000 };

const LESS = 2;
const EQUAL = 3;
const LESS_EQUAL = 4;
const GREATER = 5;
const NOT_EQUAL = 6;
const ALWAYS = 8;
const COMPARISONS = [Constants.ALWAYS, Constants.NEVER, Constants.LESS, Constants.EQUAL, Constants.LEQUAL, Constants.GREATER, Constants.NOTEQUAL, Constants.GEQUAL, Constants.ALWAYS];
const OPERATIONS = [Constants.KEEP, Constants.ZERO, Constants.REPLACE, Constants.INCR, Constants.DECR, Constants.INVERT, Constants.INCR_WRAP, Constants.DECR_WRAP];

const queueOf = (subMesh: SubMesh): number => subMesh.getMaterial()?.metadata?.unityQueue ?? UNITY_QUEUE.transparent;

export function compareUnityQueue(a: SubMesh, b: SubMesh): number {
  return queueOf(a) - queueOf(b) || RenderingGroup.defaultTransparentSortCompare(a, b);
}

function drawInQueue(material: Material) {
  if (material.transparencyMode === Material.MATERIAL_ALPHABLEND) return;
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;
  material.forceDepthWrite = true;
}

export function applyBlending(material: Material, floats: Record<string, number>) {
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;
  material.forceDepthWrite = floats._ZWrite !== 0;
  if (floats._SrcBlend === 2 && floats._DstBlend === 0) material.alphaMode = Constants.ALPHA_MULTIPLY;
  else if (floats._DstBlend === 1) material.alphaMode = Constants.ALPHA_ADD;
}

export function applyCulling(material: Material, cull: number) {
  material.backFaceCulling = cull !== 0;
  material.cullBackFaces = cull !== 1;
}

export function applyStencil(material: Material, { ref, compare, pass, fail, depthFail = 0, readMask = 255, writeMask = 255 }: UnityStencil) {
  const isIdle = compare === ALWAYS && pass === 0 && depthFail === 0;
  if (compare === 0 || isIdle) return;
  const { stencil } = material;
  stencil.enabled = true;
  stencil.funcRef = ref;
  stencil.funcMask = readMask;
  stencil.mask = writeMask;
  stencil.func = stencil.backFunc = COMPARISONS[compare] ?? Constants.ALWAYS;
  stencil.opStencilDepthPass = stencil.backOpStencilDepthPass = OPERATIONS[pass] ?? Constants.KEEP;
  stencil.opStencilFail = stencil.backOpStencilFail = OPERATIONS[fail] ?? Constants.KEEP;
  stencil.opDepthFail = stencil.backOpDepthFail = OPERATIONS[depthFail] ?? Constants.KEEP;
  drawInQueue(material);
}

export function writesStencil({ pass, fail, depthFail = 0, writeMask = 255 }: UnityStencil): boolean {
  return writeMask !== 0 && (pass !== 0 || fail !== 0 || depthFail !== 0);
}

export function needsStencilWriter({ ref, compare, readMask = 255 }: UnityStencil): boolean {
  const isZero = (ref & readMask) === 0;
  return compare === LESS || (isZero ? compare === GREATER || compare === NOT_EQUAL : compare === EQUAL || compare === LESS_EQUAL);
}

export function copyStencil(source: Material, target: Material) {
  if (!source.stencil.enabled) return;
  source.stencil.copyTo(target.stencil);
  target.metadata = { ...target.metadata, unityQueue: source.metadata?.unityQueue };
  drawInQueue(target);
}
