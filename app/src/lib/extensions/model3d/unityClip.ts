import type { Scene } from '@babylonjs/core/scene';
import type { Observer } from '@babylonjs/core/Misc/observable';
import type { Node } from '@babylonjs/core/node';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { Bone } from '@babylonjs/core/Bones/bone';
import type { Skeleton } from '@babylonjs/core/Bones/skeleton';
import type { MorphTarget } from '@babylonjs/core/Morph/morphTarget';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { FileMotion } from './fileMotion';
import { eulerRotation } from './uv/euler_order';

export interface UnityKey {
  time: number;
  value: number[];
  incoming: Array<number | null>;
  outgoing: Array<number | null>;
}

export interface UnityCurveTarget {
  kind: 'morph' | 'active' | 'rotation' | 'euler' | 'position';
  path: string;
  name: string;
}

export interface UnityCurve extends UnityCurveTarget {
  order?: number;
  keys: UnityKey[];
}

export interface UnityClipTarget {
  meshes: Mesh[];
  skeletons: Skeleton[];
  unitScale: number;
  isOverridden?: (target: MorphTarget) => boolean;
}

interface Binding {
  apply(time: number): void;
  capture(): void;
  reset(): void;
}


export function sampleUnityKeys(keys: UnityKey[], time: number): number[] {
  const last = keys[keys.length - 1];
  if (time <= keys[0].time) return keys[0].value;
  if (time >= last.time) return last.value;
  const next = keys.findIndex((key) => key.time > time);
  const a = keys[next - 1];
  const b = keys[next];
  const span = b.time - a.time;
  const t = (time - a.time) / span;
  const t2 = t * t;
  const t3 = t2 * t;
  return a.value.map((from, i) => {
    const out = a.outgoing[i];
    const into = b.incoming[i];
    if (out === null || into === null) return from;
    return (2 * t3 - 3 * t2 + 1) * from + (t3 - 2 * t2 + t) * span * out + (3 * t2 - 2 * t3) * b.value[i] + (t3 - t2) * span * into;
  });
}

export function nodeChain(node: Node | null): string[] {
  const chain: string[] = [];
  for (let at = node; at && at.name !== 'fileRoot'; at = at.parent) if (!at.name.startsWith('__fbx_')) chain.unshift(at.name);
  return chain;
}

function boneChain(bone: Bone): string[] {
  const chain: string[] = [];
  for (let at: Bone | null = bone; at; at = at.getParent()) if (!at.name.endsWith('__fbx_scaleCompensation')) chain.unshift(at.name);
  return chain;
}

export function isSamePath(chain: string[], path: string): boolean {
  const names = path.split('/');
  const shared = Math.min(chain.length, names.length);
  for (let i = 1; i <= shared; i++) if (chain[chain.length - i] !== names[names.length - i]) return false;
  return shared > 0;
}

function bindMorph(curve: UnityCurve, target: UnityClipTarget): Binding[] {
  const targets = target.meshes
    .filter((mesh) => isSamePath(nodeChain(mesh), curve.path))
    .flatMap((mesh) => {
      const manager = mesh.morphTargetManager;
      return manager ? Array.from({ length: manager.numTargets }, (_, i) => manager.getTarget(i)) : [];
    })
    .filter((morph) => morph.name === curve.name);
  return targets.map((morph) => {
    let initial = morph.influence;
    return {
      apply: (time) => {
        if (!target.isOverridden?.(morph)) morph.influence = Math.max(0, Math.min(1, sampleUnityKeys(curve.keys, time)[0] / 100));
      },
      capture: () => {
        initial = morph.influence;
      },
      reset: () => {
        if (!target.isOverridden?.(morph)) morph.influence = initial;
      },
    };
  });
}

function bindActive(curve: UnityCurve, target: UnityClipTarget): Binding[] {
  const isWithin = (mesh: Mesh) => {
    const chain = nodeChain(mesh);
    return chain.some((_, i) => isSamePath(chain.slice(0, i + 1), curve.path));
  };
  return target.meshes.filter(isWithin).map((mesh) => {
    let initial = mesh.isEnabled(false);
    return {
      apply: (time) => mesh.setEnabled(sampleUnityKeys(curve.keys, time)[0] > 0.5),
      capture: () => {
        initial = mesh.isEnabled(false);
      },
      reset: () => mesh.setEnabled(initial),
    };
  });
}

function bindTransform(curve: UnityCurve, target: UnityClipTarget): Binding[] {
  const bones = target.skeletons.flatMap((skeleton) => skeleton.bones).filter((bone) => bone.getParent() && isSamePath(boneChain(bone), curve.path));
  return bones.map((bone) => {
    const node = bone.getTransformNode() ?? bone;
    if (curve.kind === 'position') {
      let initial = node.position.clone();
      return {
        apply: (time) => {
          const [x, y, z] = sampleUnityKeys(curve.keys, time);
          node.position = new Vector3(-x, y, z).scaleInPlace(target.unitScale);
        },
        capture: () => {
          initial = node.position.clone();
        },
        reset: () => {
          node.position = initial.clone();
        },
      };
    }
    const current = () => node.rotationQuaternion?.clone() ?? Quaternion.FromEulerVector(node.rotation);
    let initial = current();
    return {
      apply: (time) => {
        const value = sampleUnityKeys(curve.keys, time);
        const q = curve.kind === 'euler'
          ? eulerRotation(value, curve.order)
          : new Quaternion(value[0], value[1], value[2], value[3]).normalize();
        node.rotationQuaternion = new Quaternion(q.x, -q.y, -q.z, q.w);
      },
      capture: () => {
        initial = current();
      },
      reset: () => {
        node.rotationQuaternion = initial.clone();
      },
    };
  });
}

const BINDERS = { morph: bindMorph, active: bindActive, rotation: bindTransform, euler: bindTransform, position: bindTransform };

export function canPlay(curves: UnityCurveTarget[], target: UnityClipTarget): boolean {
  return curves.some((curve) => BINDERS[curve.kind]({ ...curve, keys: [] }, target).length > 0);
}

export class UnityClipMotion implements FileMotion {
  readonly fps = 60;
  readonly duration: number;
  time = 0;
  private bindings: Binding[];
  private observer: Observer<Scene> | null = null;
  private paused = false;
  private speed = 1;

  constructor(private scene: Scene, curves: UnityCurve[], target: UnityClipTarget) {
    this.bindings = curves.flatMap((curve) => BINDERS[curve.kind](curve, target));
    if (this.bindings.length === 0) throw new Error('no targets matched');
    this.duration = Math.max(...curves.map((curve) => curve.keys[curve.keys.length - 1].time));
  }

  private update() {
    if (!this.paused && this.duration > 0) this.time = (this.time + (this.scene.getEngine().getDeltaTime() / 1000) * this.speed) % this.duration;
    this.apply();
  }

  private apply() {
    for (const binding of this.bindings) binding.apply(this.time);
  }

  start(speed: number, paused: boolean) {
    this.stop();
    this.speed = speed;
    this.paused = paused;
    this.time = 0;
    for (const binding of this.bindings) binding.capture();
    this.apply();
    this.observer = this.scene.onBeforeRenderObservable.add(() => this.update());
  }

  stop() {
    if (!this.observer) return;
    this.scene.onBeforeRenderObservable.remove(this.observer);
    this.observer = null;
    for (const binding of this.bindings) binding.reset();
  }

  setPaused(paused: boolean) {
    this.paused = paused;
  }

  setSpeed(speed: number) {
    this.speed = speed;
  }

  seek(progress: number) {
    this.time = Math.max(0, Math.min(1, progress)) * this.duration;
    if (this.observer) this.apply();
  }
}
