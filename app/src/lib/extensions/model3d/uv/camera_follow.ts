import type { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import type { Node } from "@babylonjs/core/node";
import type { GenericPartAttachment } from "./bone_system";
import type { Constraint } from "./constraints";
import { loopedFrame } from "./loop_time";
import { createPoser } from "./pose_sampler";
import type { AnimationData } from "./types";

export const FOLLOW_MODES = ["auto", "always", "fixed"] as const;
export type FollowMode = (typeof FOLLOW_MODES)[number];
export type FollowSource = { attachments: GenericPartAttachment[]; constraints: Constraint[]; footIk: boolean };
type Rig = { skeleton: Skeleton; mesh: AbstractMesh };
type Track = { points: Vector3[]; step: number };

const SAMPLE_RATE = 5;
const MIN_SAMPLES = 8;
const MAX_SAMPLES = 120;
const MIN_BODY_SHARE = 0.25;
const NEAR_REST = 0.25;
const WANDER = 0.5;
const SMOOTH_SECONDS = { auto: 1, always: 0.3 };

export const asFollowMode = (value: unknown): FollowMode => FOLLOW_MODES.find((mode) => mode === value) ?? "auto";

const boundsOf = (points: Vector3[]): { min: Vector3; max: Vector3 } => {
  const [min, max] = [points[0].clone(), points[0].clone()];
  points.forEach((point) => {
    min.minimizeInPlace(point);
    max.maximizeInPlace(point);
  });
  return { min, max };
};

const spanOf = (points: Vector3[]): number => {
  const { min, max } = boundsOf(points);
  return Math.max(...max.subtract(min).asArray());
};

const smooth = (points: Vector3[], half: number): Vector3[] =>
  points.map((_, i) => {
    const reach = Math.min(half, i, points.length - 1 - i);
    const sum = new Vector3();
    for (let k = i - reach; k <= i + reach; k++) sum.addInPlace(points[k]);
    return sum.scaleInPlace(1 / (2 * reach + 1));
  });

export const planFollow = ({ points, step }: Track, size: number, mode: FollowMode): Vector3[] => {
  if (mode === "fixed" || points.length === 0) return [Vector3.Zero()];
  if (mode === "auto" && spanOf(points) <= size * WANDER) {
    const { min, max } = boundsOf(points);
    const center = min.add(max).scaleInPlace(0.5);
    return [center.length() < size * NEAR_REST ? Vector3.Zero() : center];
  }
  const half = Math.round(SMOOTH_SECONDS[mode] / 2 / step);
  return smooth(smooth(points, half), half);
};

const refresh = (mesh: AbstractMesh): void => {
  const chain: Node[] = [];
  for (let at: Node | null = mesh; at; at = at.parent) chain.unshift(at);
  chain.forEach((at) => at.computeWorldMatrix(true));
};

const bonePositions = (rigs: Rig[]): Vector3[] =>
  rigs.flatMap(({ skeleton, mesh }) => {
    refresh(mesh);
    skeleton.prepare(true);
    const world = mesh.getWorldMatrix();
    return skeleton.bones.map((bone) => Vector3.TransformCoordinates(bone.getAbsoluteMatrix().getTranslation(), world));
  });

const centerOf = (points: Vector3[]): Vector3 => points.reduce((sum, point) => sum.addInPlace(point), new Vector3()).scaleInPlace(1 / points.length);

export class CameraFollow {
  private track: Track | null = null;
  private plan: Vector3[] = [Vector3.Zero()];
  private data: AnimationData | null = null;
  private mode: FollowMode = "fixed";

  private constructor(private readonly rigs: Rig[], private readonly rest: Vector3, private readonly size: number) {}

  static of(meshes: AbstractMesh[], extent: number): CameraFollow | null {
    const bySkeleton = new Map<Skeleton, AbstractMesh>();
    meshes.forEach((mesh) => {
      if (mesh.skeleton && mesh.isEnabled() && !bySkeleton.has(mesh.skeleton)) bySkeleton.set(mesh.skeleton, mesh);
    });
    const rigs = [...bySkeleton].map(([skeleton, mesh]) => ({ skeleton, mesh }));
    const points = bonePositions(rigs);
    if (points.length === 0) return null;
    const size = spanOf(points);
    return size >= extent * MIN_BODY_SHARE ? new CameraFollow(rigs, centerOf(points), size) : null;
  }

  prepare(data: AnimationData | null, mode: FollowMode, source: FollowSource): void {
    if (data === this.data && mode === this.mode) return;
    if (data !== this.data) this.track = null;
    this.data = data;
    this.mode = mode;
    if (data && mode !== "fixed") this.track ??= this.sample(data, source);
    this.plan = planFollow(this.track ?? { points: [], step: 1 }, this.size, mode);
  }

  offset(loop: boolean): Vector3 {
    const { data, plan } = this;
    if (!data || plan.length === 1) return plan[0];
    const maxFrame = data.maxFrame > 0 ? data.maxFrame : 1;
    const elapsed = (data.accumulatedTime ?? 0) * (data.frameRate || 24);
    const frame = loop ? loopedFrame(elapsed, { maxFrame, loopFrame: data.loopFrame }) : Math.min(elapsed, maxFrame);
    const at = (Math.max(frame, 0) / maxFrame) * (plan.length - 1);
    const i = Math.min(Math.floor(at), plan.length - 2);
    return Vector3.Lerp(plan[i], plan[i + 1], at - i);
  }

  private sample(data: AnimationData, { attachments, constraints, footIk }: FollowSource): Track {
    if (data.bones.size === 0 && data.muscles.size === 0) return { points: [], step: 1 };
    const maxFrame = data.maxFrame > 0 ? data.maxFrame : 1;
    const seconds = maxFrame / (data.frameRate || 24);
    const count = Math.min(Math.max(Math.ceil(seconds * SAMPLE_RATE), MIN_SAMPLES), MAX_SAMPLES);
    const { evaluate } = createPoser(data, attachments, constraints, footIk);
    const points = Array.from({ length: count + 1 }, (_, i) => {
      evaluate((i / count) * maxFrame);
      return centerOf(bonePositions(this.rigs)).subtractInPlace(this.rest);
    });
    return { points, step: seconds / count };
  }
}
