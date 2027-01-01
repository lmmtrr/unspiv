import type { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import { interpolate } from "./animation_interpolator";
import type { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { AnimationCurveKey, AnimationData } from "./types";

export type Channel = "translation" | "rotation" | "scale" | "weights";
export type Track = { part?: number; node?: number; channel: Channel; width: number; keys: number };
export type Clip = { name: string; frameRate: number; frames: number; tracks: Track[] };
export type Curve = { keys?: AnimationCurveKey[]; rest: number; scale?: number };
export interface PoseRequest<P> {
  pose: P;
  clip: Clip | null;
  values: Float32Array[];
}

export const packKeys = (keys: Array<{ value: Vector3 | Quaternion }>, width: number): Float32Array => {
  const out = new Float32Array(keys.length * width);
  keys.forEach(({ value }, i) => value.toArray(out, i * width));
  return out;
};

export class ClipWriter {
  readonly clip: Clip;
  readonly values: Float32Array[] = [];

  constructor({ name, frameRate, maxFrame }: AnimationData) {
    this.clip = { name: name || "Animation", frameRate: frameRate || 24, frames: (maxFrame || 1) + 1, tracks: [] };
  }

  add(target: { part?: number; node?: number }, channel: Channel, width: number, samples: Float32Array) {
    const constant = samples.every((value, i) => value === samples[i % width]);
    const kept = constant ? samples.slice(0, width) : samples;
    this.clip.tracks.push({ ...target, channel, width, keys: kept.length / width });
    this.values.push(kept);
  }

  addCurves(target: { part?: number; node?: number }, channel: Channel, curves: Curve[]) {
    const width = curves.length;
    const out = new Float32Array(this.clip.frames * width);
    curves.forEach(({ keys, rest, scale = 1 }, c) => {
      for (let f = 0; f < this.clip.frames; f++) {
        const value = keys ? interpolate(keys, f) : null;
        out[f * width + c] = value === null ? rest : value * scale;
      }
    });
    this.add(target, channel, width, out);
  }

  addMorphs(part: number, targets: MorphTarget[], animation: AnimationData, overridden: ReadonlySet<MorphTarget>) {
    const curveOf = (t: MorphTarget) => {
      const keys = overridden.has(t) ? undefined : animation.morphs.get(t);
      return keys?.length ? keys : undefined;
    };
    if (!targets.some(curveOf)) return;
    this.addCurves({ part }, "weights", targets.map((t) => ({ keys: curveOf(t), rest: t.influence, scale: 0.01 })));
  }
}

export const morphTargetsOf = (mesh: Mesh): MorphTarget[] => {
  const manager = mesh.morphTargetManager;
  return manager ? Array.from({ length: manager.numTargets }, (_, i) => manager.getTarget(i)) : [];
};

export const encodePoseRequest = (
  { id, name, dest }: { id: string; name: string; dest: string },
  { pose, clip, values }: PoseRequest<unknown>,
): Uint8Array => {
  const json = new TextEncoder().encode(JSON.stringify({ id, name, dest, pose, clip }));
  const size = values.reduce((sum, v) => sum + v.byteLength, 0);
  const out = new Uint8Array(4 + json.length + size);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  let offset = 4 + json.length;
  for (const v of values) {
    out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), offset);
    offset += v.byteLength;
  }
  return out;
};
