import { Vector3, Quaternion, Matrix } from "@babylonjs/core/Maths/math.vector";
import { Scene } from "@babylonjs/core/scene";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { Node } from "@babylonjs/core/node";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Bone } from "@babylonjs/core/Bones/bone";
import { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import { Observer } from "@babylonjs/core/Misc/observable";
import {
  MUSCLE_TO_BONE,
  getBonePathForHumanBone,
} from "./humanoid_system";
import { computeCRC32, getBindingPath, normalizeHash } from "./utils";
import type { ViewerState, AnimationData, AnimationBoneData, AnimationCurveKey, UnityObject, JSONValue } from "./types";
import {
  preprocessAnimationClip,
  resolveAvatarForAnimation,
  StreamedFrame
} from "./animation_parser";
import { interpolate } from "./animation_interpolator";
import { applyBoneCurves } from "./bone_curves";
import { avatarPathOf, bindCurve, findBone, getBoneHash, isRootPath, restingBone, rootNodeOf } from "./bone_binding";
import { applyCurveSpaces } from "./curve_space";
import { applyMuscles } from "./humanoid_pose";
import { applyTwinFollowers } from "./twin_follow";
import { state } from "./state";
import type { GenericPartAttachment } from "./bone_system";
import { applyConstraintTracks } from "./constraints";
import { applyPropertyTracks, buildConstraintTracks, buildPropertyTracks, buildSpriteTracks, hasPropertyTracks, readHashedBinding, readNamedBinding, SCENE_ROOTS, type PropertyBinding } from "./property_tracks";
import { loopedFrame } from "./loop_time";

type SkeletonWithAvatar = {
  avatar?: UnityObject;
  avatarIsGenuine?: boolean;
  bones?: Bone[];
};

export type AnimationScope = { root: TransformNode; nodes: Map<number, TransformNode> };

export const createScope = (root: TransformNode): AnimationScope => {
  const nodes = new Map<number, TransformNode>([[0, root]]);
  const paths = new Map<TransformNode, string>([[root, ""]]);
  const visit = (parent: TransformNode, prefix: string) => {
    for (const child of parent.getChildTransformNodes(true)) {
      if (child instanceof Mesh) continue;
      const path = prefix + child.name;
      const hash = computeCRC32(path);
      if (!nodes.has(hash)) nodes.set(hash, child);
      paths.set(child, path);
      visit(child, `${path}/`);
    }
  };
  visit(root, "");
  const moved = [...paths.keys()].filter((node) => paths.has(node.metadata?.sourceParent));
  for (const node of moved) {
    const above = paths.get(node.metadata.sourceParent);
    nodes.set(computeCRC32(above ? `${above}/${node.name}` : node.name), node);
  }
  return { root, nodes };
};

const boundPaths = (clip: Record<string, JSONValue>): Set<number> => {
  const bindings = ((clip.m_ClipBindingConstant as Record<string, JSONValue> | undefined)?.genericBindings ?? []) as Array<Record<string, JSONValue>>;
  const curves = [clip.m_RotationCurves, clip.m_EulerCurves, clip.m_PositionCurves, clip.m_ScaleCurves].flatMap((list) => (Array.isArray(list) ? (list as Array<Record<string, JSONValue>>) : []));
  const paths = [...bindings.map((b) => Number(b.path_ ?? b.path ?? 0) >>> 0), ...curves.map((c) => (typeof c.path === "string" && c.path ? computeCRC32(c.path) : 0))];
  return new Set(paths.filter((path) => path !== 0));
};

const rigidScopes = (meshes: Mesh[], clip: Record<string, JSONValue>): AnimationScope[] => {
  if (meshes.length === 0 || meshes.some((mesh) => mesh.skeleton)) return [];
  const nodes = [...state.transformNodesByPathId.values()];
  const animated = nodes.filter((node) => state.animatorsByGameObjectId.has(node.metadata?.gameObjectId));
  const roots = animated.length > 0 ? animated : nodes.filter((node) => !node.parent || SCENE_ROOTS.has(node.parent.name));
  const paths = boundPaths(clip);
  const scopes = roots.map(createScope).map((scope) => ({ scope, matched: [...paths].filter((path) => scope.nodes.has(path)).length }));
  const best = Math.max(0, ...scopes.map(({ matched }) => matched));
  if (best > 0) return scopes.filter(({ matched }) => matched === best).map(({ scope }) => scope);
  return paths.size === 0 && scopes.length === 1 ? [scopes[0].scope] : [];
};

const bindScoped = (data: AnimationData, { nodes }: AnimationScope, path: unknown, base: string, component: string, curve: AnimationCurveKey[], eulerOrder?: number): void => {
  const node = nodes.get(Number(path ?? 0) >>> 0);
  if (!node) return;
  bindCurve(data, node, null, { base, component, curve, eulerOrder });
};

export const buildAnimationData = (
  clip: UnityObject,
  allObjectHash: Map<string, string>,
  createdMeshes: Mesh[],
  scene: Scene,
  scope?: AnimationScope,
): AnimationData => {
  window._missingBones = new Set<string | number>();
  const clipData = clip.clipData as Record<string, JSONValue> | undefined;
  if (!clipData) {
    return {
      name: String(clip.name || ""),
      startTime: performance.now(),
      frameRate: 24,
      maxFrame: 0,
      curvesData: {},
      bones: new Map<Bone | TransformNode, AnimationBoneData>(),
      muscles: new Map<Bone | TransformNode, Array<{ axis: string; curve: { time: number; frame: number; value: number }[]; humanBoneIndex: number }>>(),
      morphs: new Map<MorphTarget, { time: number; frame: number; value: number }[]>(),
      avatar: null,
    };
  }
  preprocessAnimationClip(clipData);
  const frameRate = Number(clipData.m_SampleRate ?? 24);
  const curvesData: Record<number, AnimationCurveKey[]> = {};
  const mMuscleClip = clipData.m_MuscleClip as Record<string, JSONValue> | undefined;
  const mmClip = mMuscleClip?.m_Clip as Record<string, JSONValue> | undefined;
  const streamedColumns = mmClip?.m_StreamedClip as { keys?: Float32Array; curves?: Uint32Array } | undefined;
  if (streamedColumns?.keys && streamedColumns.curves) {
    const { keys, curves } = streamedColumns;
    const fr2 = frameRate * frameRate;
    const fr3 = fr2 * frameRate;
    for (let c = 0; c + 2 < curves.length; c += 3) {
      const list: AnimationCurveKey[] = (curvesData[curves[c]] ??= []);
      for (let k = curves[c + 1], end = k + curves[c + 2]; k < end; k++) {
        const o = k * 5;
        list.push({
          time: keys[o],
          frame: keys[o] * frameRate,
          value: keys[o + 4],
          cubic: [keys[o + 1] / fr3, keys[o + 2] / fr2, keys[o + 3] / frameRate],
        });
      }
    }
  }
  let streamedFrames: StreamedFrame[] = (clipData.m_StreamedFrames as never as StreamedFrame[]) || [];
  for (let i = 1; i < streamedFrames.length - 1; i++) {
    const frame = streamedFrames[i];
    if (!frame || !frame.keyList) continue;
    for (const key of frame.keyList) {
      if (!curvesData[key.index]) curvesData[key.index] = [];
      const [c0, c1, c2] = key.coeff;
      curvesData[key.index].push({
        time: frame.time,
        frame: frame.time * frameRate,
        value: key.value,
        cubic: [
          c0 / (frameRate * frameRate * frameRate),
          c1 / (frameRate * frameRate),
          c2 / frameRate,
        ],
      });
    }
  }
  const dense = mmClip?.m_DenseClip as Record<string, JSONValue> | undefined;
  if (dense) {
    const streamCurveCount = mmClip?.m_StreamedClip
      ? Number(
          (mmClip.m_StreamedClip as Record<string, JSONValue>).curveCount ||
          (mmClip.m_StreamedClip as Record<string, JSONValue>).m_CurveCount ||
          0
        )
      : 0;
    const frameCount = Number(dense.m_FrameCount ?? 0);
    const beginTime = Number(dense.m_BeginTime ?? 0);
    const sampleRate = Number(dense.m_SampleRate) || 1;
    const curveCount = Number(dense.m_CurveCount ?? 0);
    const sampleArray = (dense.m_SampleArray as number[]) || [];
    for (let f = 0; f < frameCount; f++) {
      const time = beginTime + f / sampleRate;
      const frameIdx = Math.round(time * frameRate);
      for (let c = 0; c < curveCount; c++) {
        const curveIdx = streamCurveCount + c;
        const val = sampleArray[f * curveCount + c];
        if (!curvesData[curveIdx]) curvesData[curveIdx] = [];
        curvesData[curveIdx].push({
          time: time,
          frame: frameIdx,
          value: val,
        });
      }
    }
  }
  const constant = mmClip?.m_ConstantClip as Record<string, JSONValue> | undefined;
  if (constant) {
    const streamCurveCount = mmClip?.m_StreamedClip
      ? Number(
          (mmClip.m_StreamedClip as Record<string, JSONValue>).curveCount ||
          (mmClip.m_StreamedClip as Record<string, JSONValue>).m_CurveCount ||
          0
        )
      : 0;
    const denseCurveCount = dense ? Number(dense.m_CurveCount ?? 0) : 0;
    const constantData = (constant.data as number[]) || [];
    const stopTime = mMuscleClip ? Number(mMuscleClip.m_StopTime ?? 0) : 0.0;
    const times = [0.0, stopTime];
    for (const time of times) {
      const frameIdx = Math.round(time * frameRate);
      for (let c = 0; c < constantData.length; c++) {
        const curveIdx = streamCurveCount + denseCurveCount + c;
        const val = constantData[c];
        if (!curvesData[curveIdx]) curvesData[curveIdx] = [];
        curvesData[curveIdx].push({
          time: time,
          frame: frameIdx,
          value: val,
        });
      }
    }
  }
  let maxFrame = 0;
  for (const index in curvesData) {
    const curve = curvesData[index];
    curve.sort((a, b) => a.time - b.time);
    if (curve.length > 0) {
      const lastFrame = curve[curve.length - 1].frame;
      if (lastFrame > maxFrame) maxFrame = lastFrame;
    }
  }
  maxFrame = Math.round(maxFrame);
  const bindingMap = new Map<number, { binding: Record<string, JSONValue>; componentIdx: number }>();
  let curves = 0;
  const bindingConstant = clipData.m_ClipBindingConstant as Record<string, JSONValue> | undefined;
  const genericBindings = bindingConstant?.genericBindings as Array<Record<string, JSONValue>> | undefined;
  if (genericBindings) {
    for (const b of genericBindings) {
      const startIdx = curves;
      const rawTypeID = b.typeID;
      const isTransform = rawTypeID === 4 || rawTypeID === "Transform" || String(rawTypeID) === "4";
      const attribute = Number(b.attribute ?? 0);
      if (isTransform) {
        switch (attribute) {
          case 1:
          case 3:
          case 4:
            curves += 3;
            break;
          case 2:
            curves += 4;
            break;
          default:
            curves += 1;
            break;
        }
      } else {
        curves += 1;
      }
      for (let i = startIdx; i < curves; i++) {
        bindingMap.set(i, { binding: b, componentIdx: i - startIdx });
      }
    }
  }
  const animationData: AnimationData = {
    name: String(clip.name || ""),
    startTime: performance.now(),
    frameRate: frameRate,
    maxFrame: maxFrame,
    curvesData: curvesData,
    bones: new Map<Bone | TransformNode, AnimationBoneData>(),
    muscles: new Map<Bone | TransformNode, Array<{ axis: string; curve: { time: number; frame: number; value: number }[]; humanBoneIndex: number }>>(),
    morphs: new Map<MorphTarget, { time: number; frame: number; value: number }[]>(),
    avatar: resolveAvatarForAnimation(createdMeshes, null),
  };
  const attributeToProperty: Record<
    number,
    { base: string; components: Array<"x" | "y" | "z" | "w"> }
  > = {
    1: { base: "position", components: ["x", "y", "z"] },
    2: { base: "rotationQuaternion", components: ["x", "y", "z", "w"] },
    3: { base: "scaling", components: ["x", "y", "z"] },
    4: { base: "rotation", components: ["x", "y", "z"] },
  };
  const bonePathCache = new Map<string, string | null>();
  const getCachedBonePath = (
    avatar: UnityObject,
    boneIdx: number,
  ): string | null => {
    const avatarPathId = String(avatar.path_id || "");
    const cacheKey = `${avatarPathId}_${boneIdx}`;
    if (!bonePathCache.has(cacheKey)) {
      const path = getBonePathForHumanBone(avatar, boneIdx);
      bonePathCache.set(cacheKey, path);
    }
    return bonePathCache.get(cacheKey)!;
  };
  const properties: PropertyBinding[] = [];
  const scopes = scope ? [scope] : rigidScopes(createdMeshes, clipData);
  const curveIndices = Object.keys(curvesData);
  for (const curveIndexStr of curveIndices) {
    const curveIndex = parseInt(curveIndexStr);
    const mappingData = bindingMap.get(curveIndex);
    if (!mappingData) continue;
    const binding = mappingData.binding;
    const typeID = binding.typeID;
    const attribute = Number(binding.attribute ?? 0);
    const property = readHashedBinding(
      { typeID, attribute, customType: binding.customType, path: binding.path_ ?? binding.path },
      curvesData[curveIndex],
    );
    if (property) {
      properties.push(property);
      continue;
    }
    if (typeID === 95 || typeID === "Animator") {
      const muscleIdx = attribute;
      const mapping = MUSCLE_TO_BONE[muscleIdx];
      if (mapping) {
        for (const mesh of createdMeshes) {
          if (mesh.skeleton && mesh.metadata?.hashToBoneMap) {
            if (!(mesh.skeleton as SkeletonWithAvatar).avatarIsGenuine) {
              continue;
            }
            const skeletonAvatar =
              (mesh.skeleton as SkeletonWithAvatar).avatar ||
              animationData.avatar;
            if (!skeletonAvatar) {
              continue;
            }
            const bonePath = getCachedBonePath(skeletonAvatar, mapping.bone);
            if (bonePath) {
              const boneHash = computeCRC32(bonePath);
              const normBoneHashStr = normalizeHash(boneHash);
              const targetBone =
                mesh.metadata.hashToBoneMap.get(normBoneHashStr) ||
                mesh.metadata.hashToBoneMap.get(boneHash) ||
                mesh.skeleton.bones.find((b) => {
                  const shortName = bonePath.split("/").pop();
                  return (
                    b.name === bonePath ||
                    b.name === shortName ||
                    b.name.endsWith("/" + shortName)
                  );
                });
              if (targetBone) {
                (targetBone as { avatar?: UnityObject }).avatar = skeletonAvatar;
                if (!animationData.muscles.has(targetBone)) {
                  animationData.muscles.set(targetBone, []);
                }
                const _m = animationData.muscles.get(targetBone)!;
                _m.push({
                  axis: mapping.axis,
                  curve: curvesData[curveIndex] || [],
                  humanBoneIndex: mapping.bone,
                });
              }
            }
          }
        }
      }
    } else if (typeID === 4 || typeID === "Transform") {
      const propInfo = attributeToProperty[attribute];
      const eulerOrder = propInfo?.base === "rotation" ? Number(binding.customType ?? 4) : undefined;
      if (propInfo && scopes.length > 0) {
        scopes.forEach((at) => bindScoped(animationData, at, binding.path_ ?? binding.path, propInfo.base, propInfo.components[mappingData.componentIdx], curvesData[curveIndex], eulerOrder));
      } else if (propInfo) {
        const globalBonePath = getBindingPath(binding as never as UnityObject, allObjectHash);
        const pathHash = (binding.path_ !== undefined ? binding.path_ : binding.path) as string | number | null | undefined;
        let foundInAny = false;
        for (const mesh of createdMeshes) {
          if (!mesh.skeleton) continue;
          const bonePath = globalBonePath || avatarPathOf(mesh, animationData.avatar, pathHash);
          const hash = getBoneHash(bonePath) || (binding.path_ as string | number | undefined);
          if (hash === undefined || hash === null) continue;
          const found = findBone(mesh, scene, bonePath, hash);
          const isRoot = !found && isRootPath(bonePath);
          const bone = isRoot ? rootNodeOf(mesh) : found;
          if (!bone) continue;
          foundInAny = true;
          bindCurve(animationData, bone, bonePath, {
            base: propInfo.base,
            component: propInfo.components[mappingData.componentIdx],
            curve: curvesData[curveIndex] || [],
            eulerOrder,
            isRoot,
          });
        }
        const bindingPathVal = binding.path_ as string | number | undefined;
        if (!foundInAny && (globalBonePath || bindingPathVal !== undefined)) {
          const lookupHash =
            getBoneHash(globalBonePath) ||
            bindingPathVal;
          if (lookupHash !== undefined && lookupHash !== null) {
            if (!window._missingBones)
              window._missingBones = new Set<string | number>();
            if (!window._missingBones.has(lookupHash)) {
              console.warn(
                `[Animation Debug] Bone not found for hash ${lookupHash} (path: "${globalBonePath}")`,
                {
                  binding,
                  typeID,
                  attribute,
                  lookupHash,
                  resolvedPath: globalBonePath
                }
              );
              window._missingBones.add(lookupHash);
            }
          }
        }
      }
    } else if (
      typeID === 137 ||
      typeID === "SkinnedMeshRenderer"
    ) {
      const targetHash = attribute;
      for (const mesh of createdMeshes) {
        if (mesh.morphTargetManager) {
          for (let i = 0; i < mesh.morphTargetManager.numTargets; i++) {
            const target = mesh.morphTargetManager.getTarget(i);
            if (
              computeCRC32("blendShape." + target.name) === targetHash ||
              computeCRC32(target.name) === targetHash
            ) {
              animationData.morphs.set(target, curvesData[curveIndex] || []);
              break;
            }
          }
        }
      }
    } else if (typeID === 114 || typeID === "MonoBehaviour") {
      const name = state.morphFieldNames.get(attribute);
      if (name === undefined) continue;
      for (const mesh of createdMeshes) {
        const manager = mesh.morphTargetManager;
        if (!manager) continue;
        for (let i = 0; i < manager.numTargets; i++) {
          const target = manager.getTarget(i);
          if (target.name === name) {
            animationData.morphs.set(target, curvesData[curveIndex] || []);
            break;
          }
        }
      }
    } else if (typeID === 212 || typeID === "SpriteRenderer") {
      const globalBonePath = getBindingPath(binding as never as UnityObject, allObjectHash);
      const pathHash = (binding.path_ !== undefined ? binding.path_ : binding.path) as string | number | null | undefined;
      for (const mesh of createdMeshes) {
        const bonePath = globalBonePath || avatarPathOf(mesh, animationData.avatar, pathHash);
        const bone = findBone(mesh, scene, bonePath, getBoneHash(bonePath) || null) ?? (isRootPath(bonePath) ? mesh : undefined);
        if (bone && !animationData.bones.has(bone)) animationData.bones.set(bone, restingBone(bone));
      }
    } else {
      const hashStr = normalizeHash(attribute);
      const resolvedAttr = allObjectHash.get(hashStr) || attribute;
      const pathHashStr = normalizeHash((binding.path_ !== undefined ? binding.path_ : binding.path) as string | number | null | undefined);
      const resolvedPath = allObjectHash.get(pathHashStr) || binding.path || binding.path_;
      console.warn(`[Animation Debug] Unsupported typeID ${typeID} for binding.`, {
        binding,
        typeID,
        attribute,
        resolvedAttributeName: resolvedAttr,
        resolvedPath: resolvedPath,
        curvesCount: curvesData[curveIndex]?.length ?? 0
      });
    }
  }
  const prepareKeys = (
    mCurve: Array<Record<string, JSONValue>>,
    read: (k: Record<string, JSONValue>, field: string) => number,
  ): AnimationCurveKey[] => {
    const keys: AnimationCurveKey[] = mCurve.map((k) => {
      const time = Number(k.time ?? 0);
      const frameIdx = Math.round(time * frameRate);
      if (frameIdx > animationData.maxFrame) {
        animationData.maxFrame = frameIdx;
      }
      return {
        time,
        frame: time * frameRate,
        value: read(k, "value"),
      };
    });
    for (let i = 0; i + 1 < keys.length; i++) {
      const span = keys[i + 1].frame - keys[i].frame;
      if (!(span > 0)) continue;
      if (mCurve[i].outSlope === undefined || mCurve[i + 1].inSlope === undefined) continue;
      const dt = keys[i + 1].time - keys[i].time;
      const v0 = keys[i].value;
      const v1 = keys[i + 1].value;
      const m0 = read(mCurve[i], "outSlope") * dt;
      const m1 = read(mCurve[i + 1], "inSlope") * dt;
      if (!Number.isFinite(m0) || !Number.isFinite(m1)) {
        keys[i].cubic = [NaN, 0, 0];
        continue;
      }
      const weightedOut = (Number(mCurve[i].weightedMode ?? 0) & 2) !== 0;
      const weightedIn = (Number(mCurve[i + 1].weightedMode ?? 0) & 1) !== 0;
      if (weightedOut || weightedIn) {
        const wOut = weightedOut ? read(mCurve[i], "outWeight") : 1 / 3;
        const wIn = weightedIn ? read(mCurve[i + 1], "inWeight") : 1 / 3;
        if (Number.isFinite(wOut) && Number.isFinite(wIn)) {
          keys[i].bezier = [wOut, v0 + wOut * m0, 1 - wIn, v1 - wIn * m1];
          continue;
        }
      }
      const a = 2 * (v0 - v1) + m0 + m1;
      const b = 3 * (v1 - v0) - 2 * m0 - m1;
      keys[i].cubic = [a / (span * span * span), b / (span * span), m0 / span];
    }
    return keys;
  };
  const processBlendShapeCurves = (floatCurves: UnityObject[] | undefined) => {
    if (!floatCurves) return;
    for (const fCurve of floatCurves) {
      const attribute = String(fCurve.attribute || fCurve.m_Attribute || "");
      const classID = Number(fCurve.classID ?? fCurve.m_ClassID ?? 0);
      if (classID !== 137 || !attribute.startsWith("blendShape.")) continue;
      const mCurve = (fCurve.curve as Record<string, JSONValue> | undefined)?.m_Curve as
        | Array<Record<string, JSONValue>>
        | undefined;
      if (!mCurve || mCurve.length === 0) continue;
      const shapeName = attribute.slice("blendShape.".length);
      const path = String(fCurve.path || fCurve.m_Path || "");
      const targetName = path.split("/").pop() || "";
      const candidates = createdMeshes.filter((mesh) => mesh.morphTargetManager);
      const named = targetName ? candidates.filter((mesh) => mesh.name === targetName) : [];
      const keys = prepareKeys(mCurve, (k, field) => Number(k[field]));
      for (const mesh of named.length > 0 ? named : candidates) {
        const manager = mesh.morphTargetManager!;
        for (let i = 0; i < manager.numTargets; i++) {
          const target = manager.getTarget(i);
          if (target.name === shapeName) {
            animationData.morphs.set(target, keys);
            break;
          }
        }
      }
    }
  };
  const processUncompressedCurve = (
    uncompressedCurves: UnityObject[] | undefined,
    type: string,
  ) => {
    if (!uncompressedCurves) return;
    for (const uCurve of uncompressedCurves) {
      const path = String(uCurve.path || uCurve.m_Path || "");
      const attribute = uCurve.attribute || uCurve.m_Attribute;
      const globalBonePath =
        path ||
        (attribute
          ? getBindingPath(
              { path_: uCurve.path_ as never, typeID: (uCurve.typeID || 4) as never },
              allObjectHash,
            )
          : null);
      const components =
        type === "rotation" ? ["x", "y", "z", "w"] : ["x", "y", "z"];
      const propBase =
        type === "rotation" || type === "euler"
          ? "rotation"
          : type === "position"
            ? "position"
            : "scaling";
      const preparedCurves: Record<string, { time: number; frame: number; value: number }[]> = {};
      const uCurveData = uCurve.curve as Record<string, JSONValue> | undefined;
      const eulerOrder = type === "euler" ? Number(uCurveData?.m_RotationOrder ?? 4) : undefined;
      const mCurve = uCurveData?.m_Curve as Array<Record<string, JSONValue>> | undefined;
      if (!mCurve) continue;
      components.forEach((comp) => {
        const read = (k: Record<string, JSONValue>, field: string) => {
          const raw = k[field];
          return typeof raw === "object" && raw !== null
            ? Number((raw as Record<string, number>)[comp])
            : Number(raw);
        };
        preparedCurves[comp] = prepareKeys(mCurve, read);
      });
      if (scopes.length > 0) {
        const at = path ? computeCRC32(path) : uCurve.path_;
        Object.entries(preparedCurves).forEach(([comp, curve]) => scopes.forEach((within) => bindScoped(animationData, within, at, propBase, comp, curve, eulerOrder)));
        continue;
      }
      for (const mesh of createdMeshes) {
        if (!mesh.skeleton) continue;
        const bonePath = globalBonePath || avatarPathOf(mesh, animationData.avatar, uCurve.path_ as string | number | undefined);
        if (!bonePath) continue;
        const bone = findBone(mesh, scene, bonePath, getBoneHash(bonePath)) ?? (isRootPath(bonePath) ? rootNodeOf(mesh) : undefined);
        if (!bone) continue;
        components.forEach((component) => bindCurve(animationData, bone, bonePath, { base: propBase, component, curve: preparedCurves[component], eulerOrder }));
      }
    }
  };
  processUncompressedCurve(clipData.m_RotationCurves as UnityObject[] | undefined, "rotation");
  processUncompressedCurve(clipData.m_PositionCurves as UnityObject[] | undefined, "position");
  processUncompressedCurve(clipData.m_ScaleCurves as UnityObject[] | undefined, "scaling");
  processUncompressedCurve(clipData.m_EulerCurves as UnityObject[] | undefined, "euler");
  processBlendShapeCurves(clipData.m_FloatCurves as UnityObject[] | undefined);
  for (const curve of (clipData.m_FloatCurves as UnityObject[] | undefined) ?? []) {
    const keys = (curve.curve as Record<string, JSONValue> | undefined)?.m_Curve as Array<Record<string, JSONValue>> | undefined;
    if (!keys?.length) continue;
    const property = readNamedBinding(
      Number(curve.classID ?? curve.m_ClassID ?? 0),
      String(curve.attribute || curve.m_Attribute || ""),
      String(curve.path || curve.m_Path || ""),
      [],
    );
    if (property) properties.push({ ...property, keys: prepareKeys(keys, (k, field) => Number(k[field])) });
  }
  const ownerOf = (mesh: Mesh) => state.transformNodesByPathId.get(mesh.metadata?.transformPathId);
  if (scope) {
    const isRoot = (node: Node) => node === scope.root;
    const within = state.constraints.filter(({ node }) => node === scope.root || node.isDescendantOf(scope.root));
    animationData.properties = properties;
    animationData.constraints = buildConstraintTracks(properties, within, isRoot);
    animationData.materials = buildPropertyTracks(properties, createdMeshes, ownerOf, isRoot).materials;
    animationData.sprites = buildSpriteTracks(properties, state.sprites.filter(({ mesh }) => createdMeshes.includes(mesh)), isRoot, clipData);
    return animationData;
  }
  const isAnimated = (node: Node) => state.animatorsByGameObjectId.has(node.metadata?.gameObjectId);
  animationData.constraints = buildConstraintTracks(properties, state.constraints, isAnimated);
  animationData.sprites = buildSpriteTracks(properties, state.sprites, isAnimated, clipData);
  Object.assign(
    animationData,
    buildPropertyTracks(
      properties,
      createdMeshes,
      ownerOf,
      isAnimated,
    ),
  );
  return animationData;
};

export const followingAttachments = (
  attachments: GenericPartAttachment[],
  data: Pick<AnimationData, "bones" | "muscles">,
): GenericPartAttachment[] => {
  if (attachments.length === 0 || data.muscles.size > 0) return attachments;
  const driven = new Set<TransformNode | null>();
  data.bones.forEach((_, bone) => {
    driven.add("getTransformNode" in bone ? (bone as Bone).getTransformNode() : (bone as TransformNode));
  });
  return attachments.filter((a) => !driven.has(a.partNode));
};

const attachTempMat1 = new Matrix();
const attachTempMat2 = new Matrix();
const attachTempMat3 = new Matrix();
const attachTempScale = new Vector3();
const attachTempPos = new Vector3();
const attachTempRot = new Quaternion();
const attachPreparedSkeletons = new Set<unknown>();

export const createAnimationObserver = (
  scene: Scene,
  state: ViewerState,
): Observer<Scene> | null => {
  let followed: AnimationData | null = null;
  let following: GenericPartAttachment[] = [];
  return scene.onBeforeRenderObservable.add(() => {
    if (!state.currentAnimationData) return;
    if (followed !== state.currentAnimationData) {
      followed = state.currentAnimationData;
      following = followingAttachments(state.genericPartAttachments ?? [], followed);
    }
    if (
      state.currentAnimationData.bones.size === 0 &&
      state.currentAnimationData.muscles.size === 0 &&
      state.currentAnimationData.morphs.size === 0 &&
      !hasPropertyTracks(state.currentAnimationData)
    ) {
      if (!state._warnedEmptyAnim) {
        state._warnedEmptyAnim = true;
      }
      return;
    }
    if (state.currentAnimationData.accumulatedTime === undefined) {
      state.currentAnimationData.accumulatedTime = 0;
    }
    const now = performance.now();
    const speed = state.animationSpeed !== undefined ? state.animationSpeed : 1.0;
    if (state.animationPlaying) {
      const delta = ((now - (state.currentAnimationData.lastUpdateTime || now)) / 1000) * speed;
      state.currentAnimationData.accumulatedTime += delta;
    }
    state.currentAnimationData.lastUpdateTime = now;
    const frameRate = state.currentAnimationData.frameRate || 24;
    const maxFrame =
      state.currentAnimationData.maxFrame > 0
        ? state.currentAnimationData.maxFrame
        : 1;
    let frame = state.currentAnimationData.accumulatedTime * frameRate;
    if (state.animationLoop === false) {
      if (frame >= maxFrame) {
        frame = maxFrame;
        state.animationPlaying = false;
        state.currentAnimationData.accumulatedTime = maxFrame / frameRate;
      }
    } else {
      frame = loopedFrame(frame, { maxFrame, loopFrame: state.currentAnimationData.loopFrame });
    }
    state.currentAnimationData.bones.forEach(
      (boneData: AnimationBoneData, bone: Bone | TransformNode) => {
        if (boneData.space) return;
        const node = "getTransformNode" in bone ? (bone as Bone).getTransformNode() : (bone as TransformNode);
        applyBoneCurves(bone, boneData, frame);
        const customCurves = (boneData as any).customCurves;
        if (customCurves) {
          const alphaCurve = customCurves[304273561];
          if (alphaCurve) {
            const alphaVal = interpolate(alphaCurve, frame);
            if (alphaVal !== null) {
              if (bone instanceof Mesh) {
                bone.visibility = alphaVal;
                if (bone.material) {
                  bone.material.alpha = alphaVal;
                }
              } else if (node) {
                const sceneMeshes = scene.meshes;
                for (const m of sceneMeshes) {
                  if (m.parent === node || m === node) {
                    m.visibility = alphaVal;
                    if (m.material) {
                      m.material.alpha = alphaVal;
                    }
                  }
                }
              }
            }
          }
        }
      },
    );
    applyMuscles(state.currentAnimationData, frame, state.footIk);
    applyCurveSpaces(state.currentAnimationData, frame);
    if (following.length > 0) {
      attachPreparedSkeletons.clear();
      following.forEach((attachment) => {
        const { partNode, humanBone, partBindAbsolute, humanBoneBindAbsolute } =
          attachment;
        const humanSkeleton = humanBone.getSkeleton();
        if (!attachPreparedSkeletons.has(humanSkeleton)) {
          humanSkeleton.prepare(true);
          attachPreparedSkeletons.add(humanSkeleton);
        }
        const humanBoneCurrentAbsolute = humanBone.getAbsoluteMatrix();
        humanBoneBindAbsolute.invertToRef(attachTempMat1);
        partBindAbsolute.multiplyToRef(attachTempMat1, attachTempMat2);
        attachTempMat2.multiplyToRef(humanBoneCurrentAbsolute, attachTempMat3);
        attachTempMat3.decompose(attachTempScale, attachTempRot, attachTempPos);
        partNode.position.copyFrom(attachTempPos);
        if (!partNode.rotationQuaternion) {
          partNode.rotationQuaternion = attachTempRot.clone();
        } else {
          partNode.rotationQuaternion.copyFrom(attachTempRot);
        }
      });
    }
    applyTwinFollowers(state.currentAnimationData);
    state.currentAnimationData.morphs.forEach((curve: { time: number; frame: number; value: number }[], target: MorphTarget) => {
      if (state.morphOverrides.has(target)) return;
      const val = interpolate(curve, frame);
      if (val !== null) {
        target.influence = val / 100.0;
      }
    });
    applyPropertyTracks(state.currentAnimationData, frame);
    applyConstraintTracks(state.currentAnimationData, frame);
  });
};
