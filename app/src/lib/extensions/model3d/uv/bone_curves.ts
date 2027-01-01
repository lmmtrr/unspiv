import type { Bone } from "@babylonjs/core/Bones/bone";
import { Space } from "@babylonjs/core/Maths/math.axis";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { interpolate } from "./animation_interpolator";
import { readEuler } from "./euler_order";
import type { AnimationBoneData } from "./types";

const tempVec = new Vector3();
const tempQuat = new Quaternion();

export const applyBoneCurves = (bone: Bone | TransformNode, boneData: AnimationBoneData, frame: number): void => {
  const node = "getTransformNode" in bone ? (bone as Bone).getTransformNode() : (bone as TransformNode);
  const hasPos =
    boneData.position.x || boneData.position.y || boneData.position.z;
  if (hasPos) {
    const isRootNode = boneData.isRoot === true;
    if (isRootNode) {
      if (boneData.initialPos) {
        tempVec.set(boneData.initialPos.x, boneData.initialPos.y, boneData.initialPos.z);
      } else {
        tempVec.set(0, 0, 0);
      }
    } else {
      const x = interpolate(boneData.position.x, frame);
      const y = interpolate(boneData.position.y, frame);
      const z = interpolate(boneData.position.z, frame);
      tempVec.set(
        x !== null ? x : (boneData.initialPos?.x ?? 0),
        y !== null ? y : (boneData.initialPos?.y ?? 0),
        z !== null ? z : (boneData.initialPos?.z ?? 0),
      );
    }
    if (node) {
      node.position.copyFrom(tempVec);
    } else if ("setPosition" in bone) {
      (bone as Bone).setPosition(tempVec, Space.LOCAL);
    }
  }
  const hasRot =
    boneData.rotation.x ||
    boneData.rotation.y ||
    boneData.rotation.z ||
    boneData.rotation.w;
  if (hasRot) {
    const x = interpolate(boneData.rotation.x, frame);
    const y = interpolate(boneData.rotation.y, frame);
    const z = interpolate(boneData.rotation.z, frame);
    const w = interpolate(boneData.rotation.w, frame);
    if (x !== null && y !== null && z !== null) {
      if (w !== null) {
        tempQuat.set(x, y, z, w);
        tempQuat.normalize();
      } else {
        tempQuat.copyFrom(readEuler(boneData.rotation, frame, boneData.eulerOrder));
      }
      if (node) {
        if (!node.rotationQuaternion) {
          node.rotationQuaternion = tempQuat.clone();
        } else {
          node.rotationQuaternion.copyFrom(tempQuat);
        }
      } else if ("setRotationQuaternion" in bone) {
        (bone as Bone).setRotationQuaternion(tempQuat, Space.LOCAL);
      }
    }
  }
  const hasScale =
    boneData.scale.x || boneData.scale.y || boneData.scale.z;
  if (hasScale) {
    const x = interpolate(boneData.scale.x, frame);
    const y = interpolate(boneData.scale.y, frame);
    const z = interpolate(boneData.scale.z, frame);
    tempVec.set(
      x !== null ? x : (boneData.initialScale?.x ?? 1),
      y !== null ? y : (boneData.initialScale?.y ?? 1),
      z !== null ? z : (boneData.initialScale?.z ?? 1),
    );
    if (node) {
      node.scaling.copyFrom(tempVec);
    } else if ("setScale" in bone) {
      (bone as Bone).setScale(tempVec);
    }
  }
};
