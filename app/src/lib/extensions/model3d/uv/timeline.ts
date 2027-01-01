import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Node } from "@babylonjs/core/node";
import type { Scene } from "@babylonjs/core/scene";
import { readEuler } from "./euler_order";
import { interpolate } from "./animation_interpolator";
import { buildAnimationData, createScope, type AnimationScope } from "./animation_system";
import { chainOf, type MaterialTrack, type PropertyBinding } from "./property_tracks";
import { blendPoses, poseOfRig, type Aim, type CameraPose, type CameraRig, type Follow } from "./shot_camera";
import { state } from "./state";
import type { SpriteTrack } from "./sprites";
import type { AnimationBoneData, AnimationCurveKey, AnimationData, UnityObject } from "./types";

type Offset = { position: number[]; euler: number[] };
type Mix = { duration: number; curve?: { m_Curve?: Array<{ time: number; value: number; inSlope: number | null; outSlope: number | null }> } };
export type TimelineSlot = {
  cab: string;
  pathId: string;
  start: number;
  duration: number | null;
  clipIn: number;
  timeScale: number;
  mixIn: Mix;
  mixOut: Mix;
  before: number;
  after: number;
  looping: number;
  removesStart: boolean;
  offset: Offset;
  weight?: number;
};
export type AnimationTrackInfo = { kind: "animation"; target: string; layer: number; offset: Offset; keepsSceneOffset: boolean; clips: TimelineSlot[] };
export type ActivationTrackInfo = { kind: "activation"; target: string; spans: Array<[number, number]>; after: number };
export type ControlSlot = { start: number; duration: number; clipIn: number; timeScale: number; switches: boolean };
export type ControlTrackInfo = { kind: "control"; target: string; slots: ControlSlot[]; after: number };
export type CameraShot = { camera: string; start: number; duration: number; mixIn: Mix; fov: number; roll: number; near: number; far: number; follow?: Omit<Follow, "node"> & { target: string }; aim?: Omit<Aim, "node"> & { target: string } };
export type CameraTrackInfo = { kind: "camera"; shots: CameraShot[] };
export type ChildTimeline = { slot: ControlSlot; loops: boolean; timeline: TimelinePart };
export type TimelinePart = {
  director: string;
  frameRate: number;
  duration: number;
  isFixed: boolean;
  tracks: Array<AnimationTrackInfo | ActivationTrackInfo | ControlTrackInfo | CameraTrackInfo>;
  children?: ChildTimeline[];
};
export type TimelineInfo = { fileIndex: number; name: string; parts: TimelinePart[] };
export type BuiltClips = Map<TransformNode, { scope: AnimationScope; built: Map<string, AnimationData> }>;
export type LoadedTimeline = { info: TimelineInfo; clips: Map<string, UnityObject>; memory?: BuiltClips };

type Curve = AnimationCurveKey[];
type Read = (frame: number) => Array<number | null> | null;
type Source = { time: SlotTime; read: Read };
type Slot = { time: SlotTime; data: AnimationData; slot: TimelineSlot; track: AnimationTrackInfo };
type Layer = Slot[];
type Lenses = Map<Node, LensCurves>;
type Switches = { active: Map<Node, Curve>; enabled: Map<Node, Curve> };
type Pose = { position: Vector3; rotation: Quaternion };
type Moment = { time: number; isLive: boolean };
type Clock = (seconds: number) => Moment | null;
type Toggle = { clock: Clock; spans: Array<[number, number]>; after: number; length: number };
type LensCurves = { fov?: Curve; roll?: Curve };
type Reel = { clock: Clock; length: number; shots: Array<Omit<CameraShot, "follow" | "aim"> & CameraRig> };
type Group = { scope: AnimationScope; built: Map<string, AnimationData>; held: Layer[]; own: Layer[]; nested: Layer[] };
type ClipLength = { start: number; length: number; rate: number; loops: boolean };

const [HOLD, LOOP, PING_PONG, CONTINUE] = [1, 2, 3, 4];
const [LOOP_ON, LOOP_OFF] = [1, 2];
const [STAYS_ON, TURNS_OFF, REVERTS] = [0, 1, 2];
const MOMENT = 1e-4;
const SHORTEST = 0.1;
const DEFAULT_RATE = 60;
const SLOWEST_RATE = 10;
const DEGREES = Math.PI / 180;
const XYZ = ["x", "y", "z"];
const XYZW = [...XYZ, "w"];
const BODY_ROTATION = XYZW.map((axis) => `quat_${axis}`);

export const clipKey = (cab: string, pathId: string): string => `${cab.toLowerCase()}|${pathId}`;

export const partsOf = (parts: TimelinePart[]): TimelinePart[] => parts.flatMap((part) => [part, ...partsOf((part.children ?? []).map((child) => child.timeline))]);

const wrap = (value: number, length: number): number => (length > 0 ? ((value % length) + length) % length : 0);

const evaluateMix = ({ curve }: Mix, progress: number): number => {
  const at = Math.max(0, Math.min(1, progress));
  const keys = curve?.m_Curve ?? [];
  if (keys.length === 0) return at * at * (3 - 2 * at);
  const next = keys.findIndex((key) => key.time > at);
  if (next === 0) return keys[0].value;
  if (next < 0) return keys[keys.length - 1].value;
  const [a, b] = [keys[next - 1], keys[next]];
  if (a.outSlope === null || b.inSlope === null) return a.value;
  const span = b.time - a.time;
  const s = (at - a.time) / span;
  return (2 * s ** 3 - 3 * s ** 2 + 1) * a.value + (s ** 3 - 2 * s ** 2 + s) * span * a.outSlope + (3 * s ** 2 - 2 * s ** 3) * b.value + (s ** 3 - s ** 2) * span * b.inSlope;
};

export class SlotTime {
  private time = NaN;
  private result: { weight: number; frame: number } | null = null;
  private readonly duration: number;

  constructor(private readonly slot: TimelineSlot, private readonly clip: ClipLength, private readonly from: number, private readonly until: number, private readonly clock: (seconds: number) => number | null = (seconds) => seconds) {
    this.duration = slot.duration ?? clip.length;
  }

  at(time: number): { weight: number; frame: number } | null {
    if (time !== this.time) {
      this.time = time;
      const own = this.clock(time);
      this.result = own === null ? null : this.evaluate(own);
    }
    return this.result;
  }

  private evaluate(time: number): { weight: number; frame: number } | null {
    const { slot, duration } = this;
    const since = time - slot.start;
    const isBefore = since < 0;
    const isAfter = since > duration + MOMENT;
    const mode = isBefore ? slot.before : isAfter ? slot.after : CONTINUE;
    if (mode === 0 || time >= this.until || (isBefore && time < this.from)) return null;
    const weight = (slot.weight ?? 1) * this.mixIn(isBefore ? 0 : since) * this.mixOut(isAfter ? duration : since);
    return { weight, frame: this.frameOf(this.extrapolate(since, mode) * slot.timeScale + slot.clipIn) };
  }

  private mixIn(since: number): number {
    const { mixIn } = this.slot;
    return mixIn.duration > 0 ? evaluateMix(mixIn, since / mixIn.duration) : 1;
  }

  private mixOut(since: number): number {
    const { mixOut } = this.slot;
    if (mixOut.duration <= 0) return 1;
    const progress = (since - (this.duration - mixOut.duration)) / mixOut.duration;
    return mixOut.curve?.m_Curve?.length ? evaluateMix(mixOut, progress) : 1 - evaluateMix(mixOut, progress);
  }

  private extrapolate(since: number, mode: number): number {
    const { duration } = this;
    if (since >= 0 && since <= duration) return since;
    if (mode === HOLD) return since < 0 ? 0 : duration;
    if (mode === LOOP) return wrap(since, duration);
    if (mode !== PING_PONG) return since;
    const at = wrap(since, duration * 2);
    return at > duration ? duration * 2 - at : at;
  }

  private frameOf(seconds: number): number {
    const { start, length, rate, loops } = this.clip;
    return (start + (loops && seconds !== length ? wrap(seconds, length) : Math.max(0, Math.min(length, seconds)))) * rate;
  }
}

const curveOf = (sample: (frame: number) => number | null, keys: Curve = []): Curve => {
  const curve: Curve & { sample?: typeof sample } = keys.length > 0 ? [...keys] : [{ time: 0, frame: 0, value: 0 }];
  curve.sample = sample;
  return curve;
};

const blendLayer = (sources: Source[], time: number, below: Array<number | null>, isRotation: boolean): Array<number | null> => {
  const sum = below.map(() => 0);
  let total = 0;
  for (const source of sources) {
    const at = source.time.at(time);
    if (!at || at.weight <= 0) continue;
    const read = source.read(at.frame);
    const values = below.map((value, i) => read?.[i] ?? value);
    if (values.some((value) => value === null)) continue;
    const facing = isRotation && total > 0 && values.reduce<number>((dot, value, i) => dot + value! * sum[i], 0) < 0 ? -1 : 1;
    values.forEach((value, i) => (sum[i] += value! * at.weight * facing));
    total += at.weight;
  }
  if (total <= 0) return below;
  const size = isRotation ? Math.hypot(...sum) || 1 : total;
  const mixed = sum.map((value) => value / size);
  const share = Math.min(1, total);
  if (share >= 1 || below.some((value) => value === null)) return mixed;
  const facing = isRotation && mixed.reduce((dot, value, i) => dot + value * below[i]!, 0) < 0 ? -1 : 1;
  const result = mixed.map((value, i) => below[i]! * (1 - share) + value * facing * share);
  const length = isRotation ? Math.hypot(...result) || 1 : 1;
  return result.map((value) => value / length);
};

export const blendCurves = (layers: Source[][], rest: Array<number | null>, rate: number, isRotation = false, keys: Curve = []): Curve[] => {
  let last = NaN;
  let values = rest;
  const evaluate = (frame: number): Array<number | null> => {
    if (frame !== last) {
      last = frame;
      values = layers.reduce((below, sources) => blendLayer(sources, frame / rate, below, isRotation), rest);
    }
    return values;
  };
  return rest.map((_, i) => curveOf((frame) => evaluate(frame)[i], keys));
};

const eulerOf = ([x, y, z]: number[]): Quaternion => Quaternion.FromEulerAngles(x * DEGREES, y * DEGREES, z * DEGREES);

const compose = (outer: Pose, inner: Pose): Pose => ({
  position: inner.position.applyRotationQuaternion(outer.rotation).addInPlace(outer.position),
  rotation: outer.rotation.multiply(inner.rotation),
});

const poseOf = ({ position, euler }: Offset): Pose => ({ position: Vector3.FromArray(position), rotation: eulerOf(euler) });

const relativeTo = (start: Pose, pose: Pose): Pose => {
  const back = Quaternion.Inverse(start.rotation);
  return { position: pose.position.subtract(start.position).applyRotationQuaternion(back), rotation: back.multiply(pose.rotation) };
};

const hasAny = (curves: Record<string, Curve>): boolean => Object.values(curves).some((curve) => curve?.length > 0);

const readVector = (curves: Record<string, Curve>): Read | null => (hasAny(curves) ? (frame) => XYZ.map((axis) => interpolate(curves[axis], frame)) : null);

const readRotation = ({ rotation: curves, eulerOrder }: AnimationBoneData): Read | null => {
  if (!hasAny(curves)) return null;
  if (curves.w) return (frame) => XYZW.map((axis) => interpolate(curves[axis], frame));
  return (frame) => readEuler(curves, frame, eulerOrder).asArray();
};

const readRootPose = ({ data, slot, track }: Slot, node: TransformNode, rest: Pose): ((frame: number) => Pose) | null => {
  const bone = data.bones.get(node);
  const [position, rotation] = [bone && readVector(bone.position), bone && readRotation(bone)];
  if (!position && !rotation) return null;
  const read = (frame: number): Pose => ({
    position: position ? Vector3.FromArray(position(frame)!.map((v) => v ?? 0)) : Vector3.Zero(),
    rotation: rotation ? Quaternion.FromArray(rotation(frame)!.map((v) => v ?? 0)).normalize() : Quaternion.Identity(),
  });
  const start = slot.removesStart ? read(Number.NEGATIVE_INFINITY) : null;
  const offset = compose(track.keepsSceneOffset ? rest : poseOf(track.offset), poseOf(slot.offset));
  return (frame) => compose(offset, start ? relativeTo(start, read(frame)) : read(frame));
};

const layersOf = (layers: Layer[], read: (slot: Slot) => Read | null): Source[][] =>
  layers
    .map((layer) => layer.map((slot) => ({ time: slot.time, read: read(slot) })))
    .filter((sources) => sources.some((source) => source.read))
    .map((sources) => sources.map(({ time, read: found }) => ({ time, read: found ?? (() => null) })));

const slotsOf = (layers: Layer[]): Slot[] => layers.flat();

const blendScalar = (layers: Layer[], pick: (data: AnimationData) => Curve | undefined, rest: number | null, rate: number): Curve => {
  const curves = new Map(slotsOf(layers).map((slot) => [slot, pick(slot.data)]));
  const sources = layersOf(layers, (slot) => {
    const curve = curves.get(slot);
    return curve ? (frame) => [interpolate(curve, frame)] : null;
  });
  return blendCurves(sources, [rest], rate, false, [...curves.values()].flatMap((curve) => curve ?? []))[0];
};

const named = (axes: string[], curves: Curve[]): Record<string, Curve> => Object.fromEntries(axes.map((axis, i) => [axis, curves[i]]));

const addBones = (data: AnimationData, layers: Layer[], root: TransformNode, rate: number): void => {
  const bones = new Map<TransformNode, AnimationBoneData>();
  slotsOf(layers).forEach((slot) => slot.data.bones.forEach((bone, node) => bones.set(node as TransformNode, bone)));
  bones.forEach((bone, node) => {
    const { initialPos, initialRot, initialScale, space } = bone;
    const [p, q, s] = [initialPos!, initialRot as Quaternion, initialScale!];
    const rest = { position: new Vector3(p.x, p.y, p.z), rotation: q };
    const poses = new Map(node === root ? slotsOf(layers).map((slot) => [slot, readRootPose(slot, node, rest)]) : []);
    const own = (slot: Slot) => slot.data.bones.get(node);
    const position = layersOf(layers, (slot) => {
      const pose = poses.get(slot);
      const read = own(slot) && readVector(own(slot)!.position);
      return read && pose ? (frame) => pose(frame).position.asArray() : read ?? null;
    });
    const rotation = layersOf(layers, (slot) => {
      const pose = poses.get(slot);
      const read = own(slot) && readRotation(own(slot)!);
      return read && pose ? (frame) => pose(frame).rotation.asArray() : read ?? null;
    });
    const scale = layersOf(layers, (slot) => (own(slot) && readVector(own(slot)!.scale)) ?? null);
    data.bones.set(node, {
      position: position.length > 0 ? named(XYZ, blendCurves(position, [p.x, p.y, p.z], rate)) : {},
      rotation: rotation.length > 0 ? named(XYZW, blendCurves(rotation, q.asArray(), rate, true)) : {},
      scale: scale.length > 0 ? named(XYZ, blendCurves(scale, [s.x, s.y, s.z], rate)) : {},
      initialPos,
      initialRot,
      initialScale,
      space,
    });
  });
};

const addMuscles = (data: AnimationData, layers: Layer[], rate: number): void => {
  const targets = new Set(slotsOf(layers).flatMap((slot) => [...slot.data.muscles.keys()]));
  targets.forEach((target) => {
    const bones = new Map(slotsOf(layers).flatMap((slot) => (slot.data.muscles.get(target) ?? []).map(({ axis, humanBoneIndex }) => [axis, humanBoneIndex] as const)));
    const find = (slot: AnimationData, axis: string) => slot.muscles.get(target)?.find((item) => item.axis === axis)?.curve;
    const turns = BODY_ROTATION.every((axis) => bones.has(axis));
    const body = turns
      ? layersOf(layers, ({ data: slot }) => {
          const curves = BODY_ROTATION.map((axis) => find(slot, axis));
          return curves.every((curve) => curve?.length) ? (frame) => curves.map((curve) => interpolate(curve!, frame)) : null;
        })
      : [];
    const rotation = turns ? blendCurves(body, [null, null, null, null], rate, true) : [];
    data.muscles.set(
      target,
      [...bones].map(([axis, humanBoneIndex]) => {
        const turn = turns ? BODY_ROTATION.indexOf(axis) : -1;
        return { axis, humanBoneIndex, curve: turn >= 0 ? rotation[turn] : blendScalar(layers, (slot) => find(slot, axis), null, rate) };
      }),
    );
  });
};

const addMorphs = (data: AnimationData, layers: Layer[], rate: number): void => {
  const targets = new Set(slotsOf(layers).flatMap((slot) => [...slot.data.morphs.keys()]));
  targets.forEach((target) => {
    const rest = (state.morphRestInfluences.get(target) ?? 0) * 100;
    data.morphs.set(target, blendScalar(layers, (slot) => slot.morphs.get(target), rest, rate));
  });
};

const addMaterials = (data: AnimationData, layers: Layer[], rate: number): void => {
  const materials = new Set(slotsOf(layers).flatMap((slot) => [...(slot.data.materials?.keys() ?? [])]));
  materials.forEach((material) => {
    const blend = (field: "color" | "transform" | "glow"): MaterialTrack["color"] => {
      const curves: MaterialTrack["color"] = [];
      for (let i = 0; i < 4; i++) {
        const pick = (slot: AnimationData) => slot.materials?.get(material)?.[field][i];
        if (slotsOf(layers).some((slot) => pick(slot.data))) curves[i] = blendScalar(layers, pick, null, rate);
      }
      return curves;
    };
    data.materials!.set(material, { material, color: blend("color"), transform: blend("transform"), glow: blend("glow") });
  });
};

const addSprites = (data: AnimationData, layers: Layer[], rate: number): void => {
  const sprites = new Set(slotsOf(layers).flatMap((slot) => [...(slot.data.sprites?.keys() ?? [])]));
  sprites.forEach((sprite) => {
    const blend = (field: "color" | "flip" | "size"): SpriteTrack["color"] => {
      const curves: SpriteTrack["color"] = [];
      sprite.rest[field].forEach((rest, i) => {
        const pick = (slot: AnimationData) => slot.sprites?.get(sprite)?.[field][i];
        if (slotsOf(layers).some((slot) => pick(slot.data))) curves[i] = blendScalar(layers, pick, rest, rate);
      });
      return curves;
    };
    data.sprites!.set(sprite, { color: blend("color"), flip: blend("flip"), size: blend("size") });
  });
};

const addConstraints = (data: AnimationData, layers: Layer[], rate: number): void => {
  const known = new Set<string>();
  slotsOf(layers).flatMap((slot) => slot.data.constraints ?? []).forEach(({ constraint, field }) => {
    const id = `${state.constraints.indexOf(constraint)}|${JSON.stringify(field)}`;
    if (known.has(id)) return;
    known.add(id);
    const pick = (slot: AnimationData) => slot.constraints?.find((track) => track.constraint === constraint && JSON.stringify(track.field) === JSON.stringify(field))?.keys;
    data.constraints!.push({ constraint, field, keys: blendScalar(layers, pick, null, rate) });
  });
};

const addSwitches = (switches: Switches, layers: Layer[], scope: AnimationScope, rate: number): void => {
  const isSwitch = (binding: PropertyBinding) => binding.kind === "active" || binding.kind === "enabled";
  slotsOf(layers).flatMap((slot) => (slot.data.properties ?? []).filter(isSwitch)).forEach(({ kind, path }) => {
    const node = scope.nodes.get(path);
    const found = switches[kind as keyof Switches];
    if (!node || found.has(node)) return;
    const pick = (slot: AnimationData) => slot.properties?.find((binding) => binding.kind === kind && binding.path === path)?.keys;
    found.set(node, blendScalar(layers, pick, kind === "active" && node.metadata?.activeSelf === false ? 0 : 1, rate));
  });
};

const addLenses = (lenses: Lenses, layers: Layer[], scope: AnimationScope, rate: number): void => {
  slotsOf(layers).flatMap((slot) => (slot.data.properties ?? []).filter((binding) => binding.lens)).forEach(({ lens, path }) => {
    const node = scope.nodes.get(path);
    const found = node && (lenses.get(node) ?? {});
    if (!found || found[lens!]) return;
    const pick = (slot: AnimationData) => slot.properties?.find((binding) => binding.lens === lens && binding.path === path)?.keys;
    found[lens!] = blendScalar(layers, pick, null, rate);
    lenses.set(node, found);
  });
};

const curvesFor = (owner: Node, switches: Switches, opened: Set<Node>, isDisabled: boolean, enabled: Curve | undefined): { curves: Curve[]; isTouched: boolean } | null => {
  const chain = chainOf(owner);
  const curves = chain.map((node) => switches.active.get(node)).filter((curve) => curve !== undefined);
  const off = chain.filter((node) => node.metadata?.activeSelf === false && !switches.active.has(node));
  if (off.some((node) => !opened.has(node) && node !== chain[0]) || (isDisabled && !enabled)) return null;
  if (enabled) curves.push(enabled);
  return { curves, isTouched: curves.length > 0 || off.some((node) => opened.has(node)) };
};

const addVisibility = (data: AnimationData, meshes: Mesh[], switches: Switches, opened: Set<Node>): void => {
  for (const mesh of meshes) {
    const owner = ownerOf(mesh);
    if (!owner || mesh.metadata?.isBest === false || mesh.metadata?.isOutlineHull) continue;
    const found = curvesFor(owner, switches, opened, !!mesh.metadata?.rendererDisabled, switches.enabled.get(owner));
    if (found?.isTouched) data.visibility!.set(mesh, { curves: found.curves });
  }
};

const ownerOf = (mesh: Mesh): TransformNode | undefined => state.transformNodesByPathId.get(mesh.metadata?.transformPathId);

const isWithin = (node: Node | undefined, root: Node): boolean => {
  for (let at: Node | null = node ?? null; at; at = at.parent) if (at === root) return true;
  return false;
};

const lengthOf = (clip: UnityObject, { frameRate, maxFrame }: AnimationData, looping: number): ClipLength => {
  const data = clip as Record<string, any>;
  const settings = { ...data.m_AnimationClipSettings, ...data.m_MuscleClip };
  const rate = frameRate || DEFAULT_RATE;
  const start = Number(settings.m_StartTime ?? 0);
  const length = Number(settings.m_StopTime ?? 0) - start;
  const loops = looping === LOOP_ON || (looping !== LOOP_OFF && !!settings.m_LoopTime);
  return length > 0 ? { start, length, rate, loops } : { start: 0, length: maxFrame / rate, rate, loops };
};

const childClock = (parent: Clock, parentLength: number, { slot, loops }: ChildTimeline, length: number): Clock => {
  const end = slot.start + slot.duration;
  return (seconds) => {
    const at = parent(seconds);
    if (!at || at.time < slot.start - MOMENT) return null;
    const isOver = at.time >= end - MOMENT && end < parentLength - MOMENT;
    const local = Math.max(0, Math.min(at.time - slot.start, slot.duration)) * slot.timeScale + slot.clipIn;
    return { time: loops && local > length ? wrap(local, length) : Math.max(0, Math.min(local, length)), isLive: at.isLive && !isOver };
  };
};

const phaseOf = (clock: Clock, isLive: boolean) => (seconds: number): number | null => {
  const at = clock(seconds);
  return at?.isLive === isLive ? at.time : null;
};

const isWithinSpans = ({ spans, length }: Toggle, time: number, rate: number): boolean =>
  spans.some(([start, end]) => time >= start - MOMENT && (time < end - MOMENT || end >= length - 1 / rate));

const switchCurve = (node: Node, toggles: Toggle[], rate: number): Curve => {
  const initial = node.metadata?.activeSelf === false ? 0 : 1;
  const latest = [...toggles].reverse();
  const canShow = initial === 1 || toggles.some(({ spans, after }) => spans.length > 0 || after === STAYS_ON);
  const sample = (frame: number): number => {
    let settled: number | null = null;
    for (const toggle of latest) {
      const at = toggle.clock(frame / rate);
      if (at?.isLive) return isWithinSpans(toggle, at.time, rate) ? 1 : 0;
      if (!at || settled !== null || toggle.after === REVERTS) continue;
      settled = toggle.after === STAYS_ON || (toggle.after !== TURNS_OFF && isWithinSpans(toggle, at.time, rate)) ? 1 : 0;
    }
    return settled ?? initial;
  };
  return curveOf(sample, [{ time: 0, frame: 0, value: canShow ? 1 : 0 }]);
};

const cameraOf = (reels: Reel[], lenses: Lenses, rate: number) => (seconds: number, aspect: number): CameraPose | null => {
  const poseAt = ({ node, follow, aim, fov, roll, near, far }: Reel["shots"][number]): CameraPose => {
    const curves = lenses.get(node);
    const read = (curve: Curve | undefined, rest: number) => (curve && interpolate(curve, seconds * rate)) ?? rest;
    return poseOfRig({ node, follow, aim }, { fov: read(curves?.fov, fov), roll: read(curves?.roll, roll), near, far }, aspect);
  };
  for (const { clock, length, shots } of reels) {
    const at = clock(seconds);
    if (!at?.isLive) continue;
    const isOn = ({ start, duration }: Pick<CameraShot, "start" | "duration">) => at.time >= start - MOMENT && (at.time < start + duration - MOMENT || start + duration >= length - 1 / rate);
    const [first, next] = shots.filter(isOn).slice(-2);
    if (!first) continue;
    if (!next) return poseAt(first);
    const { start, mixIn } = next;
    return blendPoses(poseAt(first), poseAt(next), mixIn.duration > 0 ? evaluateMix(mixIn, (at.time - start) / mixIn.duration) : 1);
  }
  return null;
};

export const buildTimelineData = ({ info, clips, memory }: LoadedTimeline, meshes: Mesh[], scene: Scene): AnimationData => {
  const suffix = state.loadedFiles.find((file) => file.fileIndex === info.fileIndex)?.idSuffix ?? "";
  const nodeOf = new Map([...state.transformNodesByPathId.values()].map((node) => [String(node.metadata?.gameObjectId), node]));
  const fastest = Math.max(...partsOf(info.parts).map((part) => part.frameRate));
  const rate = fastest >= SLOWEST_RATE ? fastest : DEFAULT_RATE;
  const data: AnimationData = {
    name: info.name,
    startTime: performance.now(),
    frameRate: rate,
    maxFrame: 1,
    bones: new Map(),
    muscles: new Map(),
    morphs: new Map(),
    visibility: new Map(),
    materials: new Map(),
    sprites: new Map(),
    constraints: [],
    avatar: null,
  };
  const switches: Switches = { active: new Map(), enabled: new Map() };
  const groups = new Map<TransformNode, Group>();
  const toggles = new Map<Node, Toggle[]>();
  const reels: Reel[] = [];
  const lenses: Lenses = new Map();
  const place = (part: TimelinePart, clockFor: (length: number) => Clock, isNested: boolean): number => {
    const tracks = part.tracks.flatMap((track) => {
      const root = track.kind === "animation" ? nodeOf.get(track.target + suffix) : undefined;
      if (!root || track.kind !== "animation") return [];
      const group = groups.get(root) ?? { ...(memory?.get(root) ?? { scope: createScope(root), built: new Map() }), held: [], own: [], nested: [] };
      memory?.set(root, { scope: group.scope, built: group.built });
      groups.set(root, group);
      const own = meshes.filter((mesh) => isWithin(ownerOf(mesh), root));
      const loaded = track.clips.flatMap((slot) => {
        const key = clipKey(slot.cab, slot.pathId);
        const clip = clips.get(key);
        if (!clip) return [];
        const built = group.built.get(key) ?? buildAnimationData({ name: info.name, clipData: clip } as never as UnityObject, state.allObjectHash, own, scene, group.scope);
        group.built.set(key, built);
        return [{ slot, built, length: lengthOf(clip, built, slot.looping) }];
      });
      return loaded.length > 0 ? [{ track, group, loaded }] : [];
    });
    const endless = tracks.flatMap(({ loaded }) => loaded.filter(({ slot }) => slot.duration === null).map(({ length }) => length.length));
    const duration = part.isFixed ? part.duration : Math.max(part.duration, ...endless);
    const clock = clockFor(duration);
    for (const { track, group, loaded } of tracks) {
      const endOf = ({ slot, length }: (typeof loaded)[number]) => slot.start + (slot.duration ?? length.length);
      const layerAt = (seconds: (at: number) => number | null): Layer => loaded.map((entry, i) => {
        const { slot, built, length } = entry;
        const [previous, next] = [loaded[i - 1], loaded[i + 1]];
        const from = !previous ? -Infinity : previous.slot.after === 0 ? endOf(previous) : slot.start;
        const until = next ? Math.max(next.slot.start, endOf(entry)) : Infinity;
        return { time: new SlotTime(slot, length, from, until, seconds), data: built, slot, track };
      });
      (isNested ? group.nested : group.own).push(layerAt(phaseOf(clock, true)));
      if (isNested) group.held.push(layerAt(phaseOf(clock, false)));
    }
    for (const track of part.tracks) {
      if (track.kind === "camera") {
        const shots = track.shots.flatMap((shot) => {
          const node = nodeOf.get(shot.camera + suffix);
          const attach = <T extends { target: string }>(link: T | undefined) => {
            const found = link && nodeOf.get(link.target + suffix);
            return found ? { ...link, node: found } : undefined;
          };
          return node ? [{ ...shot, node, follow: attach(shot.follow), aim: attach(shot.aim) }] : [];
        });
        if (shots.length > 0) reels.unshift({ clock, length: duration, shots });
        continue;
      }
      const node = track.kind === "animation" ? undefined : nodeOf.get(track.target + suffix);
      if (track.kind === "animation" || !node) continue;
      const spans = track.kind === "activation" ? track.spans : track.slots.filter((slot) => slot.switches).map(({ start, duration: length }): [number, number] => [start, start + length]);
      if (track.kind === "activation" || spans.length > 0) toggles.set(node, [...(toggles.get(node) ?? []), { clock, spans, after: track.after, length: duration }]);
    }
    part.children?.forEach((child) => place(child.timeline, (length) => childClock(clock, duration, child, Math.max(length, SHORTEST)), true));
    return duration;
  };
  const lengths = info.parts.map((part) => place(part, (length) => (seconds) => ({ time: Math.min(seconds, length), isLive: true }), false));
  data.maxFrame = Math.max(1, Math.round(Math.max(...lengths) * rate));
  groups.forEach(({ scope, held, own, nested }, root) => {
    const layers = [...held, ...own, ...nested];
    if (layers.length === 0) return;
    addBones(data, layers, root, rate);
    addMuscles(data, layers, rate);
    addMorphs(data, layers, rate);
    addMaterials(data, layers, rate);
    addSprites(data, layers, rate);
    addConstraints(data, layers, rate);
    addSwitches(switches, layers, scope, rate);
    addLenses(lenses, layers, scope, rate);
    data.avatar ??= slotsOf(layers).find((slot) => slot.data.avatar)?.data.avatar ?? null;
  });
  toggles.forEach((list, node) => switches.active.set(node, switchCurve(node, list, rate)));
  const directors = info.parts.flatMap((part) => nodeOf.get(part.director + suffix) ?? []);
  if (reels.length > 0) data.camera = cameraOf(reels, lenses, rate);
  addVisibility(data, meshes, switches, new Set(directors.flatMap(chainOf)));
  return data;
};
