import type { Camera } from "@babylonjs/core/Cameras/camera";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Aim } from "./wet/water";

export const cameraAxes = (camera: Camera): Vector3[] => [Vector3.Right(), Vector3.Up(), Vector3.Forward()].map((axis) => camera.getDirection(axis));

export const carryAim = ({ from, target }: Aim, before: Vector3[], after: Vector3[]): Aim => {
  const center = Vector3.FromArray(target);
  const offset = Vector3.FromArray(from).subtractInPlace(center);
  const turned = after.reduce((sum, axis, i) => sum.addInPlace(axis.scale(Vector3.Dot(offset, before[i]))), center);
  return { from: [turned.x, turned.y, turned.z], target };
};
