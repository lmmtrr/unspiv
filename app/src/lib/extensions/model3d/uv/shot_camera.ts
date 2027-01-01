import { Camera } from "@babylonjs/core/Cameras/camera";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Observer } from "@babylonjs/core/Misc/observable";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Node } from "@babylonjs/core/node";
import type { Scene } from "@babylonjs/core/scene";
import { phaseOf } from "./loop_time";
import type { AnimationData } from "./types";

export type CameraPose = { position: Vector3; rotation: Quaternion; fov: number; near: number; far: number };
export type CameraLens = { fov: number; roll: number; near: number; far: number };
export type Follow = { node: TransformNode; offset: number[]; binding: number };
export type Aim = { node: TransformNode; offset: number[]; screen: number[] };
export type CameraRig = { node: TransformNode; follow?: Follow; aim?: Aim };
type Place = { position: Vector3; rotation: Quaternion };
export type ShotCameraOptions = { isEnabled: () => boolean; clip: () => AnimationData | null; margin: () => number };

const DEGREES = Math.PI / 180;
const NEAREST = 1e-3;
const CLOSE = 1e-4;
const [WORLD_UP, NO_ROLL, WORLD_SPACE] = [1, 2, 4];

const placeOf = (node: TransformNode): Place => {
  const chain: Node[] = [];
  for (let at: Node | null = node; at; at = at.parent) chain.unshift(at);
  chain.forEach((at) => at.computeWorldMatrix(true));
  const [position, rotation] = [new Vector3(), new Quaternion()];
  node.getWorldMatrix().decompose(undefined, rotation, position);
  return { position, rotation };
};

const turn = (rotation: Quaternion, vector: Vector3): Vector3 => vector.applyRotationQuaternion(rotation);

const uprightOf = (rotation: Quaternion, binding: number): Quaternion => {
  if (binding === WORLD_SPACE) return Quaternion.Identity();
  if (binding === WORLD_UP) return Quaternion.FromUnitVectorsToRef(turn(rotation, Vector3.Up()).normalize(), Vector3.Up(), new Quaternion()).multiply(rotation);
  if (binding !== NO_ROLL) return rotation;
  const { x, y, z } = turn(rotation, Vector3.Forward());
  return Quaternion.FromEulerAngles(-Math.atan2(y, Math.hypot(x, z)), Math.atan2(x, z), 0);
};

const followed = ({ node, offset, binding }: Follow): Vector3 => {
  const { position, rotation } = placeOf(node);
  return position.add(turn(uprightOf(rotation, binding), Vector3.FromArray(offset)));
};

const aimed = ({ node, offset, screen }: Aim, from: Place, fov: number, aspect: number): Quaternion => {
  const target = placeOf(node);
  const toward = target.position.add(turn(target.rotation, Vector3.FromArray(offset))).subtractInPlace(from.position);
  if (toward.length() < CLOSE) return from.rotation;
  toward.normalize();
  const height = Math.tan((fov * DEGREES) / 2);
  const seen = new Vector3((screen[0] * 2 - 1) * height * aspect, (1 - screen[1] * 2) * height, 1).normalize();
  const reach = Math.hypot(seen.y, seen.z);
  const pitch = Math.atan2(seen.y, seen.z) - Math.asin(Math.max(-1, Math.min(1, toward.y / reach)));
  const depth = seen.y * Math.sin(pitch) + seen.z * Math.cos(pitch);
  return Quaternion.FromEulerAngles(pitch, Math.atan2(toward.x, toward.z) - Math.atan2(seen.x, depth), 0);
};

export const poseOfRig = ({ node, follow, aim }: CameraRig, { fov, roll, near, far }: CameraLens, aspect: number): CameraPose => {
  const place = placeOf(node);
  if (follow) place.position = followed(follow);
  if (aim) place.rotation = aimed(aim, place, fov, aspect);
  return { position: place.position, rotation: place.rotation.multiply(Quaternion.FromEulerAngles(0, 0, roll * DEGREES)), fov, near, far };
};

export const blendPoses = (from: CameraPose, to: CameraPose, share: number): CameraPose => {
  const mix = (a: number, b: number) => a + (b - a) * share;
  return {
    position: Vector3.Lerp(from.position, to.position, share),
    rotation: Quaternion.Slerp(from.rotation, to.rotation, share),
    fov: mix(from.fov, to.fov),
    near: mix(from.near, to.near),
    far: mix(from.far, to.far),
  };
};

export class ShotCamera extends Camera {
  private readonly view = Matrix.Identity();

  constructor(scene: Scene) {
    super("shotCamera", Vector3.Zero(), scene, false);
  }

  take({ position, rotation, fov, near, far }: CameraPose, margin: number): void {
    this.position.copyFrom(position);
    Matrix.Compose(Vector3.One(), rotation, position).invertToRef(this.view);
    this.fov = 2 * Math.atan(Math.tan((fov * DEGREES) / 2) * margin);
    this.minZ = Math.max(near, NEAREST);
    this.maxZ = Math.max(far, this.minZ * 2);
    this.getViewMatrix(true);
  }

  override _getViewMatrix(): Matrix {
    return this.view;
  }
}

const aspectOf = (scene: Scene, margin: number): number => {
  const engine = scene.getEngine();
  return (engine.getRenderWidth() / engine.getRenderHeight()) * margin;
};

export const watchShots = (scene: Scene, { isEnabled, clip, margin }: ShotCameraOptions): { take: Observer<Scene>; restore: Observer<Scene> } => {
  let camera: ShotCamera | null = null;
  let viewer: Camera | null = null;
  const take = scene.onBeforeRenderObservable.add(() => {
    const data = isEnabled() ? clip() : null;
    const pose = data?.camera?.(phaseOf(data), aspectOf(scene, margin()));
    if (!pose) return;
    camera ??= new ShotCamera(scene);
    camera.take(pose, margin());
    viewer = scene.activeCamera;
    scene.activeCamera = camera;
  });
  const restore = scene.onAfterRenderObservable.add(() => {
    if (!viewer) return;
    scene.activeCamera = viewer;
    viewer = null;
  });
  return { take, restore };
};
