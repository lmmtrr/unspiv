import type { Camera } from "@babylonjs/core/Cameras/camera";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Scene } from "@babylonjs/core/scene";

export interface KeyLight {
  from: Vector3;
  target: Vector3;
}

export const KEY_LIGHT_SPREAD = 1.1;
const EDGE_START = 0.85;
const DEFAULT_DISTANCE = 1.5;

let placedLight: KeyLight | null = null;

export const keyLightOf = (scene: Scene | null | undefined): KeyLight | null => (scene ? placedLight : null);

export const placeKeyLight = (light: KeyLight | null): boolean => {
  const toggled = (placedLight !== null) !== (light !== null);
  placedLight = light;
  return toggled;
};

export const computeToonLightDir = (camera: Camera | null, out: Vector3, lift = 0.6): Vector3 => {
  const placed = keyLightOf(camera?.getScene());
  if (placed) return placed.from.subtractToRef(placed.target, out).normalize();
  if (!camera) return out.set(0, 0.5, -1).normalize();
  const forward = camera.getDirection(Vector3.Forward());
  const right = camera.getDirection(Vector3.Right());
  const up = camera.getDirection(Vector3.Up());
  return out.copyFrom(forward).scaleInPlace(-1).addInPlace(up.scale(lift)).addInPlace(right.scale(-0.4)).normalize();
};

export const defaultKeyLight = (camera: Camera | null, center: Vector3, radius: number): KeyLight => ({
  from: center.add(computeToonLightDir(camera, new Vector3()).scale(radius * DEFAULT_DISTANCE)),
  target: center.clone(),
});

const direction = new Vector3();

export const bindKeyLight = (buffer: UniformBuffer, camera: Camera | null, at: string, axis: string, lift?: number): void => {
  const placed = keyLightOf(camera?.getScene());
  const { x, y, z } = computeToonLightDir(camera, direction, lift);
  const { x: px, y: py, z: pz } = placed?.from ?? direction;
  buffer.updateFloat4(at, px, py, pz, 0);
  buffer.updateFloat4(axis, -x, -y, -z, placed ? KEY_LIGHT_SPREAD : 0);
};

export const keyLightGlsl = (out: string, at: string, axis: string, normal: string): string => `
vec3 ${out} = ${at}.xyz;
if (${axis}.w > 0.0) {
vec3 keyRay = vPositionW - ${at}.xyz;
float keyAhead = dot(keyRay, ${axis}.xyz);
float keyOff = length(keyRay - ${axis}.xyz * keyAhead) / max(keyAhead * ${axis}.w, 1e-5);
float keyOut = keyAhead <= 0.0 ? 1.0 : smoothstep(${EDGE_START.toFixed(2)}, 1.0, keyOff);
${out} = mix(-normalize(keyRay), -${normal}, keyOut) + vec3(0.0011, 0.0017, 0.0013);
}
${out} = normalize(${out});`;
