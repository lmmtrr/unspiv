import { clipKey, type AnimationTrackInfo, type BuiltClips, type LoadedTimeline, type TimelineSlot } from "./timeline";
import type { UnityObject } from "./types";

type ClipRef = { cab: string; pathId: string };
type Place = [number, number];
export type MachineParameter = { name: string; value: number; kind: "float" | "int" | "bool" };
export type MachineCondition = { mode: number; parameter: number | null; threshold: number };
export type MachineBranch = { to: number; conditions: MachineCondition[] };
export type MachineExit = MachineBranch & { at: number; duration: number; fixed: boolean; offset: number };
export type MachineNode = { kind: number; parameters: Array<number | null>; children: number[]; places: Place[]; isNormalized: boolean; clip?: ClipRef; scale: number; offset: number };
export type MachineState = { name: string; speed: number; loops: boolean; nodes: MachineNode[]; exits: MachineExit[] };
export type MachineLayer = { name: string; states: MachineState[]; selectors: MachineBranch[][] };
export type MachineInfo = { fileIndex: number; targets: string[]; name: string; parameters: MachineParameter[]; layers: MachineLayer[] };
export type MachineControl = { name: string; min: number; max: number; value: number; rest: number; isSwitch: boolean };
type Leaf = { clip: ClipRef; weight: number; scale: number; offset: number };
type Segment = { state: number; start: number; end: number; phase: number; length: number; fadeIn: number; fadeOut: number; leaves: Leaf[] };
type Flow = { segments: Segment[]; duration: number; loopFrom: number };
type LengthOf = (clip: ClipRef) => number;

const [IF, IF_NOT, GREATER, LESS, EQUALS, NOT_EQUAL] = [1, 2, 3, 4, 6, 7];
const [LINEAR, SIMPLE_DIRECTIONAL, FREEFORM_DIRECTIONAL, , DIRECT] = [0, 1, 2, 3, 4];
const SELECTORS = 30000;
const LONGEST_CHAIN = 32;
const DEPTH = 16;
const FRAME_RATE = 60;
const SHORTEST = 1 / FRAME_RATE;
const TAIL = 1;
const NEAR = 1e-6;
const DIRECTION_SCALE = 2;
const RAMP = { m_Curve: [0, 1].map((at) => ({ time: at, value: at, inSlope: 1, outSlope: 1 })) };
const FALL = { m_Curve: [0, 1].map((at) => ({ time: at, value: 1 - at, inSlope: -1, outSlope: -1 })) };

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
const dot = (a: Place, b: Place): number => a[0] * b[0] + a[1] * b[1];
const minus = (a: Place, b: Place): Place => [a[0] - b[0], a[1] - b[1]];
const angle = (a: Place, b: Place): number => Math.atan2(a[0] * b[1] - a[1] * b[0], dot(a, b));
const share = (weights: number[]): number[] => {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return total > NEAR ? weights.map((weight) => weight / total) : weights.map(() => 1 / weights.length);
};

const linearWeights = (places: Place[], value: number): number[] => {
  const weights = places.map(() => 0);
  const next = places.findIndex(([at]) => at >= value);
  if (next <= 0) weights[next < 0 ? places.length - 1 : 0] = 1;
  else {
    const [low, high] = [places[next - 1][0], places[next][0]];
    weights[next] = (value - low) / (high - low);
    weights[next - 1] = 1 - weights[next];
  }
  return weights;
};

const directionalWeights = (places: Place[], point: Place): number[] => {
  const weights = places.map(() => 0);
  const center = places.findIndex((place) => Math.hypot(...place) < NEAR);
  const spread = (rest: number) => (center >= 0 ? (weights[center] += rest) : weights.forEach((_, i) => (weights[i] += rest / weights.length)));
  const around = places.map((place, i) => ({ i, place, turn: angle(point, place) })).filter(({ i }) => i !== center);
  if (Math.hypot(...point) < NEAR || around.length === 0) {
    spread(1);
    return weights;
  }
  const left = around.filter(({ turn }) => turn >= 0).sort((a, b) => a.turn - b.turn)[0];
  const right = around.filter(({ turn }) => turn < 0).sort((a, b) => b.turn - a.turn)[0];
  const cross = left && right ? left.place[0] * right.place[1] - left.place[1] * right.place[0] : 0;
  if (!left || !right || left.turn - right.turn >= Math.PI || Math.abs(cross) < NEAR) {
    const nearest = around.reduce((best, next) => (Math.abs(next.turn) < Math.abs(best.turn) ? next : best));
    const reach = clamp01(dot(point, nearest.place) / dot(nearest.place, nearest.place));
    weights[nearest.i] = reach;
    spread(1 - reach);
    return weights;
  }
  const a = Math.max(0, (point[0] * right.place[1] - point[1] * right.place[0]) / cross);
  const b = Math.max(0, (left.place[0] * point[1] - left.place[1] * point[0]) / cross);
  const total = Math.max(1, a + b);
  weights[left.i] = a / total;
  weights[right.i] = b / total;
  spread(1 - (a + b) / total);
  return weights;
};

const bandWeights = (places: Place[], point: Place, isPolar: boolean): number[] => {
  const between = (from: Place, to: Place, other: Place): Place => {
    if (!isPolar) return minus(to, from);
    const average = (Math.hypot(...from) + Math.hypot(...other)) / 2 || 1;
    const turns = Math.hypot(...from) > NEAR && Math.hypot(...to) > NEAR && Math.hypot(...other) > NEAR;
    return [(Math.hypot(...to) - Math.hypot(...from)) / average, turns ? angle(from, to) * DIRECTION_SCALE : 0];
  };
  const reach = places.map((place, i) =>
    places.reduce((least, other, j) => {
      if (i === j) return least;
      const span = between(place, other, other);
      const size = dot(span, span);
      return size < NEAR ? least : Math.min(least, clamp01(1 - dot(between(place, point, other), span) / size));
    }, 1),
  );
  return share(reach);
};

const weightsOf = (node: MachineNode, values: number[]): number[] => {
  const read = (i: number) => values[node.parameters[i] ?? -1] ?? 0;
  if (node.kind === DIRECT) {
    const weights = node.children.map((_, i) => Math.max(0, read(i)));
    return node.isNormalized && weights.some((weight) => weight > 0) ? share(weights) : weights;
  }
  const places = node.children.map((_, i): Place => node.places[i] ?? [0, 0]);
  if (node.kind === LINEAR) return linearWeights(places, read(0));
  const point: Place = [read(0), read(1)];
  return node.kind === SIMPLE_DIRECTIONAL ? directionalWeights(places, point) : bandWeights(places, point, node.kind === FREEFORM_DIRECTIONAL);
};

export const leavesOf = ({ nodes }: MachineState, values: number[]): Leaf[] => {
  const visit = (index: number, weight: number, depth: number): Leaf[] => {
    const node = nodes[index];
    if (!node || weight <= NEAR || depth > DEPTH) return [];
    if (node.children.length === 0) return node.clip ? [{ clip: node.clip, weight, scale: node.scale || 1, offset: node.offset }] : [];
    const weights = weightsOf(node, values);
    return node.children.flatMap((child, i) => visit(child, weight * weights[i], depth + 1));
  };
  return visit(0, 1, 0);
};

const holds = ({ mode, parameter, threshold }: MachineCondition, values: number[]): boolean => {
  const value = values[parameter ?? -1] ?? 0;
  if (mode === IF) return value !== 0;
  if (mode === IF_NOT) return value === 0;
  if (mode === GREATER) return value > threshold;
  if (mode === LESS) return value < threshold;
  if (mode === EQUALS) return value === threshold;
  return mode === NOT_EQUAL && value !== threshold;
};

const isOpen = ({ conditions }: MachineBranch, values: number[]): boolean => conditions.every((condition) => holds(condition, values));

const arrive = ({ states, selectors }: MachineLayer, to: number, values: number[], depth = 0): number | null => {
  if (to < SELECTORS) return states[to] ? to : null;
  const branch = depth < DEPTH ? selectors[to - SELECTORS]?.find((candidate) => isOpen(candidate, values)) : undefined;
  return branch ? arrive({ states, selectors } as MachineLayer, branch.to, values, depth + 1) : null;
};

const exitPhase = ({ at }: MachineExit, phase: number, loops: boolean): number => (loops && at < 1 ? at + Math.max(at < NEAR ? 1 : 0, Math.ceil(phase - at - NEAR)) : Math.max(at, phase));

export const nextState = (layer: MachineLayer, index: number, phase: number, values: number[]): { exit: MachineExit; to: number; phase: number } | null => {
  const { exits, loops } = layer.states[index];
  const open = exits.flatMap((exit) => {
    const to = isOpen(exit, values) ? arrive(layer, exit.to, values) : null;
    return to === null ? [] : [{ exit, to, phase: exitPhase(exit, phase, loops) }];
  });
  return open.length > 0 ? open.reduce((first, other) => (other.phase < first.phase ? other : first)) : null;
};

const lengthOfState = ({ speed }: MachineState, leaves: Leaf[], lengthOf: LengthOf): number => {
  const total = leaves.reduce((sum, { weight }) => sum + weight, 0);
  const length = total > 0 ? leaves.reduce((sum, { clip, weight, scale }) => sum + lengthOf(clip) * Math.abs(scale) * weight, 0) / total : 0;
  return Math.max(SHORTEST, length / (Math.abs(speed) || 1));
};

export const flowOf = (layer: MachineLayer, first: number, values: number[], lengthOf: LengthOf): Flow => {
  const segments: Segment[] = [];
  let [index, start, phase, fadeIn] = [first, 0, 0, 0];
  for (;;) {
    const state = layer.states[index];
    const leaves = leavesOf(state, values);
    const length = lengthOfState(state, leaves, lengthOf);
    const segment: Segment = { state: index, start, end: start, phase, length, fadeIn, fadeOut: 0, leaves };
    const known = segments.find((other) => other.state === index && Math.abs(other.phase - phase) < NEAR);
    segments.push(segment);
    if (known) {
      const lead = Math.max(NEAR, Math.min(Math.max(known.fadeIn, fadeIn), known.end - known.fadeOut - known.start));
      segment.end = start + Math.max(lead, fadeIn);
      return { segments, duration: segment.end, loopFrom: known.start + segment.end - start };
    }
    const next = segments.length < LONGEST_CHAIN ? nextState(layer, index, phase, values) : null;
    if (!next) {
      segment.end = start + (state.loops ? fadeIn + length : Math.max(fadeIn, (1 - Math.min(1, phase)) * length, SHORTEST));
      return { segments, duration: segment.end, loopFrom: state.loops ? start + fadeIn : 0 };
    }
    const leave = start + Math.max(fadeIn, (next.phase - phase) * length);
    const fade = Math.max(0, next.exit.duration * (next.exit.fixed ? 1 : length));
    segment.end = leave + fade;
    segment.fadeOut = fade;
    [index, start, phase, fadeIn] = [next.to, leave, next.exit.offset, fade];
  }
};

const slotsOf = (segment: Segment, isLast: boolean, state: MachineState, lengthOf: LengthOf): TimelineSlot[] =>
  segment.leaves.map(({ clip, weight, scale, offset }) => {
    const length = lengthOf(clip);
    const direction = state.speed === 0 ? 0 : Math.sign(state.speed) * (Math.sign(scale) || 1);
    const from = (segment.phase + offset) * length;
    return {
      ...clip,
      start: segment.start,
      duration: segment.end - segment.start + (isLast ? TAIL : 0),
      clipIn: direction < 0 ? length - from : from,
      timeScale: (length / segment.length) * direction,
      mixIn: { duration: segment.fadeIn, curve: RAMP },
      mixOut: { duration: segment.fadeOut, curve: FALL },
      before: 0,
      after: 0,
      looping: state.loops ? 1 : 2,
      removesStart: false,
      offset: { position: [0, 0, 0], euler: [0, 0, 0] },
      weight,
    };
  });

const settingsLength = (clip: UnityObject | undefined): number => {
  const data = (clip ?? {}) as Record<string, any>;
  const { m_StartTime: start, m_StopTime: stop } = { ...data.m_AnimationClipSettings, ...data.m_MuscleClip };
  return Math.max(0, Number(stop ?? 0) - Number(start ?? 0)) || 1;
};

export type LoadClips = (clips: ClipRef[]) => Promise<Map<string, UnityObject>>;

export class StatePlayer {
  readonly values: number[];
  private readonly memory: BuiltClips = new Map();

  constructor(readonly info: MachineInfo, readonly layer: number, readonly state: number, private readonly load: LoadClips) {
    this.values = info.parameters.map(({ value }) => value);
  }

  private get played(): MachineState[] {
    const layer = this.info.layers[this.layer];
    const indices = new Set(flowOf(layer, this.state, this.values, () => 1).segments.map(({ state }) => state));
    return [...indices].map((index) => layer.states[index]);
  }

  get controls(): MachineControl[] {
    const marks = new Map<number, number[]>();
    const mark = (parameter: number | null | undefined, ...at: number[]) => {
      if (parameter !== null && parameter !== undefined) marks.set(parameter, [...(marks.get(parameter) ?? []), ...at]);
    };
    const check = ({ conditions }: MachineBranch) => conditions.forEach(({ parameter, threshold }) => mark(parameter, threshold - Math.max(0.1, Math.abs(threshold) / 10), threshold + Math.max(0.1, Math.abs(threshold) / 10)));
    this.played.forEach(({ nodes, exits }) => {
      nodes.filter(({ children }) => children.length > 0).forEach(({ kind, parameters, places }) => {
        parameters.forEach((parameter, i) => (kind === DIRECT ? mark(parameter, 0, 1) : mark(parameter, ...places.map((place) => place[i]))));
      });
      exits.forEach(check);
    });
    return [...marks].sort(([a], [b]) => a - b).flatMap(([index, at]) => {
      const { name, value, kind } = this.info.parameters[index];
      const [min, max] = [Math.min(value, ...at), Math.max(value, ...at)];
      return max > min || kind === "bool" ? [{ name, min, max, value: this.values[index], rest: value, isSwitch: kind === "bool" }] : [];
    });
  }

  set(name: string, value: number): void {
    const index = this.info.parameters.findIndex((parameter) => parameter.name === name);
    if (index >= 0) this.values[index] = this.info.parameters[index].kind === "int" ? Math.round(value) : value;
  }

  async prepare(): Promise<{ timeline: LoadedTimeline; loopFrom: number }> {
    const { info, played } = this;
    const values = [...this.values];
    const layer = info.layers[this.layer];
    const clips = await this.load(played.flatMap((state) => leavesOf(state, values).map(({ clip }) => clip)));
    const lengthOf = ({ cab, pathId }: ClipRef) => settingsLength(clips.get(clipKey(cab, pathId)));
    const { segments, duration, loopFrom } = flowOf(layer, this.state, values, lengthOf);
    const slots = segments.flatMap((segment, i) => slotsOf(segment, i === segments.length - 1, layer.states[segment.state], lengthOf));
    const still = { position: [0, 0, 0], euler: [0, 0, 0] };
    const tracks = info.targets.map((target): AnimationTrackInfo => ({ kind: "animation", target, layer: 0, offset: still, keepsSceneOffset: false, clips: slots }));
    const part = { director: "", frameRate: FRAME_RATE, duration, isFixed: true, tracks };
    return { timeline: { info: { fileIndex: info.fileIndex, name: layer.states[this.state].name, parts: [part] }, clips, memory: this.memory }, loopFrom };
  }
}

const isWorthListing = (state: MachineState, layer: MachineLayer, index: number, values: number[]): boolean => {
  const clips = new Set(state.nodes.flatMap(({ clip }) => (clip ? [`${clip.cab}|${clip.pathId}`] : [])));
  if (clips.size === 0) return false;
  const next = nextState(layer, index, 0, values);
  return clips.size > 1 || (next !== null && next.to !== index);
};

export const listStates = (machines: MachineInfo[]): Array<{ name: string; info: MachineInfo; layer: number; state: number }> =>
  machines.flatMap((info) => {
    const values = info.parameters.map(({ value }) => value);
    return info.layers.flatMap((layer, l) =>
      layer.states.flatMap((state, s) => {
        if (!isWorthListing(state, layer, s, values)) return [];
        const name = [machines.length > 1 ? info.name : "", info.layers.length > 1 && l > 0 ? layer.name : "", state.name].filter(Boolean).join(" / ");
        return [{ name, info, layer: l, state: s }];
      }),
    );
  });
