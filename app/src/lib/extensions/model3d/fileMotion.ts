import { convertFileSrc } from '@tauri-apps/api/core';
import type { Scene } from '@babylonjs/core/scene';
import type { Observer } from '@babylonjs/core/Misc/observable';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Animation } from '@babylonjs/core/Animations/animation';
import { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MmdRuntime } from 'babylon-mmd/esm/Runtime/mmdRuntime';
import type { MmdModel } from 'babylon-mmd/esm/Runtime/mmdModel';
import type { MmdRuntimeAnimationHandle } from 'babylon-mmd/esm/Runtime/mmdRuntimeAnimationHandle';
import { MmdMesh } from 'babylon-mmd/esm/Runtime/mmdMesh';
import { MmdStandardMaterialProxy } from 'babylon-mmd/esm/Runtime/mmdStandardMaterialProxy';
import { VmdLoader } from 'babylon-mmd/esm/Loader/vmdLoader';
import 'babylon-mmd/esm/Runtime/Animation/mmdRuntimeModelAnimation';
import type { GltfJson, LoadedModelFile } from './fileModel';
import { nodeIndexMap } from './gltfNodes';

const MMD_FPS = 30;
const VRMA_FPS = 60;

export interface FileMotion {
  readonly duration: number;
  readonly time: number;
  readonly fps: number;
  start(speed: number, paused: boolean): void;
  stop(): void;
  setPaused(paused: boolean): void;
  setSpeed(speed: number): void;
  seek(progress: number): void;
  dispose?(): void;
}

function groupFps(group: AnimationGroup) {
  return group.targetedAnimations[0]?.animation.framePerSecond || 60;
}

export class GroupMotion implements FileMotion {
  constructor(private group: AnimationGroup, private owned = false) {}

  get fps() {
    return groupFps(this.group);
  }

  get duration() {
    return (this.group.to - this.group.from) / this.fps;
  }

  get time() {
    return Math.max(0, this.group.getCurrentFrame() - this.group.from) / this.fps;
  }

  start(speed: number, paused: boolean) {
    this.group.start(true, speed);
    if (paused) this.group.pause();
  }

  stop() {
    this.group.stop();
  }

  setPaused(paused: boolean) {
    if (!this.group.isStarted) return;
    if (paused) this.group.pause();
    else this.group.play(true);
  }

  setSpeed(speed: number) {
    this.group.speedRatio = speed;
  }

  seek(progress: number) {
    this.group.goToFrame(this.group.from + Math.max(0, Math.min(1, progress)) * (this.group.to - this.group.from));
  }

  dispose() {
    if (this.owned) this.group.dispose();
  }
}

async function readBytes(path: string): Promise<ArrayBuffer> {
  const res = await fetch(convertFileSrc(path));
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  return res.arrayBuffer();
}

class MmdDriver {
  readonly model: MmdModel;
  active: MmdMotion | null = null;
  time = 0;
  paused = false;
  speed = 1;
  private observer: Observer<Scene>;
  private runtime: MmdRuntime;

  constructor(private scene: Scene, mesh: Mesh) {
    if (!MmdMesh.isMmdSkinnedMesh(mesh)) throw new Error('not an MMD model');
    this.runtime = new MmdRuntime(scene, null);
    const material = mesh.metadata.materials[0];
    const proxy = material?.getClassName() === 'MmdStandardMaterial' ? MmdStandardMaterialProxy : null;
    this.model = this.runtime.createMmdModel(mesh, { materialProxyConstructor: proxy as never, buildPhysics: false });
    this.observer = scene.onBeforeRenderObservable.add(() => this.update());
  }

  private update() {
    const motion = this.active;
    if (motion && !this.paused) {
      this.time += (this.scene.getEngine().getDeltaTime() / 1000) * this.speed;
      if (motion.duration > 0) this.time %= motion.duration;
      else this.time = 0;
    }
    this.model.beforePhysics(motion ? this.time * MMD_FPS : null);
    this.model.afterPhysics();
  }

  dispose() {
    this.scene.onBeforeRenderObservable.remove(this.observer);
    this.runtime.dispose(this.scene);
  }
}

class MmdMotion implements FileMotion {
  readonly fps = MMD_FPS;

  constructor(private driver: MmdDriver, private handle: MmdRuntimeAnimationHandle, readonly duration: number) {}

  get time() {
    return this.driver.active === this ? this.driver.time : 0;
  }

  start(speed: number, paused: boolean) {
    this.driver.model.setRuntimeAnimation(this.handle);
    this.driver.active = this;
    this.driver.time = 0;
    this.driver.speed = speed;
    this.driver.paused = paused;
  }

  stop() {
    if (this.driver.active !== this) return;
    this.driver.active = null;
    this.driver.model.setRuntimeAnimation(null);
  }

  setPaused(paused: boolean) {
    this.driver.paused = paused;
  }

  setSpeed(speed: number) {
    this.driver.speed = speed;
  }

  seek(progress: number) {
    this.driver.time = Math.max(0, Math.min(1, progress)) * this.duration;
  }
}

const drivers = new WeakMap<LoadedModelFile, MmdDriver>();

function mmdDriver(file: LoadedModelFile, scene: Scene): MmdDriver {
  let driver = drivers.get(file);
  if (!driver) {
    const mesh = file.container.meshes.find((m) => MmdMesh.isMmdSkinnedMesh(m as Mesh)) as Mesh | undefined;
    if (!mesh) throw new Error('no MMD skinned mesh');
    driver = new MmdDriver(scene, mesh);
    drivers.set(file, driver);
    file.disposers.push(() => driver!.dispose());
  }
  return driver;
}

async function loadVmd(file: LoadedModelFile, scene: Scene, path: string, name: string): Promise<FileMotion> {
  const driver = mmdDriver(file, scene);
  const animation = await new VmdLoader(scene).loadFromBufferAsync(name, await readBytes(path));
  if (scene.isDisposed) throw new Error('scene disposed');
  const handle = driver.model.createRuntimeAnimation(animation);
  return new MmdMotion(driver, handle, animation.endFrame / MMD_FPS);
}

interface GltfNode {
  children?: number[];
  matrix?: number[];
  rotation?: number[];
  translation?: number[];
  scale?: number[];
}

interface Rest {
  local: Quaternion[];
  world: Quaternion[];
  worldMatrix: Matrix[];
  parent: number[];
}

function restPose(json: GltfJson): Rest {
  const nodes: GltfNode[] = json.nodes ?? [];
  const parent = nodes.map(() => -1);
  nodes.forEach((n, i) => n.children?.forEach((c) => (parent[c] = i)));
  const local: Quaternion[] = [];
  const localMatrix: Matrix[] = [];
  nodes.forEach((n) => {
    if (n.matrix) {
      const m = Matrix.FromArray(n.matrix);
      const q = new Quaternion();
      m.decompose(undefined, q, undefined);
      local.push(q);
      localMatrix.push(m);
      return;
    }
    const q = n.rotation ? Quaternion.FromArray(n.rotation) : Quaternion.Identity();
    local.push(q);
    localMatrix.push(Matrix.Compose(n.scale ? Vector3.FromArray(n.scale) : Vector3.One(), q, n.translation ? Vector3.FromArray(n.translation) : Vector3.Zero()));
  });
  const world: Quaternion[] = new Array(nodes.length);
  const worldMatrix: Matrix[] = new Array(nodes.length);
  const resolve = (i: number) => {
    if (world[i]) return;
    const p = parent[i];
    if (p < 0) {
      world[i] = local[i].clone();
      worldMatrix[i] = localMatrix[i].clone();
      return;
    }
    resolve(p);
    world[i] = world[p].multiply(local[i]);
    worldMatrix[i] = localMatrix[i].multiply(worldMatrix[p]);
  };
  nodes.forEach((_, i) => resolve(i));
  return { local, world, worldMatrix, parent };
}

const VRM0_BONE_NAMES: Record<string, string> = {
  leftThumbProximal: 'leftThumbMetacarpal',
  leftThumbIntermediate: 'leftThumbProximal',
  rightThumbProximal: 'rightThumbMetacarpal',
  rightThumbIntermediate: 'rightThumbProximal',
};

function modelHumanBones(json: GltfJson): { bones: Map<string, number>; vrm0: boolean } {
  const ext = json.extensions ?? {};
  const bones = new Map<string, number>();
  const vrm1 = (ext.VRMC_vrm as { humanoid?: { humanBones?: Record<string, { node: number }> } } | undefined)?.humanoid?.humanBones;
  if (vrm1) {
    for (const [name, bone] of Object.entries(vrm1)) bones.set(name, bone.node);
    return { bones, vrm0: false };
  }
  const vrm0 = (ext.VRM as { humanoid?: { humanBones?: Array<{ bone: string; node: number }> } } | undefined)?.humanoid?.humanBones ?? [];
  for (const b of vrm0) {
    if (typeof b.node === 'number' && b.node >= 0) bones.set(VRM0_BONE_NAMES[b.bone] ?? b.bone, b.node);
  }
  return { bones, vrm0: true };
}

function parseGlb(buffer: ArrayBuffer): { json: GltfJson; bin: DataView | null } {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB file');
  let json: GltfJson | null = null;
  let bin: DataView | null = null;
  for (let offset = 12; offset + 8 <= buffer.byteLength;) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, length)));
    else if (type === 0x004e4942) bin = new DataView(buffer, start, length);
    offset = start + length + ((4 - (length % 4)) % 4);
  }
  if (!json) throw new Error('GLB has no JSON chunk');
  return { json, bin };
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(json: GltfJson, bin: DataView, index: number): { values: Float32Array; size: number } {
  const accessor = json.accessors[index];
  const size = COMPONENTS[accessor.type] ?? 1;
  const values = new Float32Array(accessor.count * size);
  if (accessor.bufferView === undefined) return { values, size };
  const view = json.bufferViews[accessor.bufferView];
  const bytes = ({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 } as Record<number, number>)[accessor.componentType] ?? 4;
  const stride = view.byteStride || bytes * size;
  const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  for (let i = 0; i < accessor.count; i++) {
    for (let c = 0; c < size; c++) {
      const at = base + i * stride + c * bytes;
      let v: number;
      switch (accessor.componentType) {
        case 5120: v = Math.max(bin.getInt8(at) / 127, -1); break;
        case 5121: v = bin.getUint8(at) / 255; break;
        case 5122: v = Math.max(bin.getInt16(at, true) / 32767, -1); break;
        case 5123: v = bin.getUint16(at, true) / 65535; break;
        default: v = bin.getFloat32(at, true);
      }
      values[i * size + c] = v;
    }
  }
  return { values, size };
}

function flipVrm0Rotation(q: Quaternion) {
  q.x = -q.x;
  q.z = -q.z;
}

async function loadVrma(file: LoadedModelFile, scene: Scene, path: string, name: string): Promise<FileMotion> {
  if (!file.gltf) throw new Error('model has no glTF data');
  const { json, bin } = parseGlb(await readBytes(path));
  const anim = json.extensions?.VRMC_vrm_animation as { humanoid?: { humanBones?: Record<string, { node: number }> } } | undefined;
  const animBones = anim?.humanoid?.humanBones;
  const animation = json.animations?.[0];
  if (!animBones || !animation || !bin) throw new Error('not a VRM animation');
  const { bones: modelBones, vrm0 } = modelHumanBones(file.gltf);
  const targets = nodeIndexMap(file);
  const restA = restPose(json);
  const restM = restPose(file.gltf);
  const boneOfNode = new Map<number, string>(Object.entries(animBones).map(([bone, b]) => [b.node, bone]));
  const hipsA = animBones.hips?.node;
  const hipsM = modelBones.get('hips');
  const hipsScale = hipsA !== undefined && hipsM !== undefined
    ? Vector3.TransformCoordinates(Vector3.Zero(), restM.worldMatrix[hipsM]).y / (Vector3.TransformCoordinates(Vector3.Zero(), restA.worldMatrix[hipsA]).y || 1)
    : 1;
  const group = new AnimationGroup(name, scene);
  for (const channel of animation.channels ?? []) {
    const nodeA = channel.target?.node;
    const bone = boneOfNode.get(nodeA);
    const nodeM = bone ? modelBones.get(bone) : undefined;
    const target = nodeM !== undefined ? targets.get(nodeM) : undefined;
    const path = channel.target.path;
    if (!target || nodeM === undefined || (path !== 'rotation' && !(path === 'translation' && bone === 'hips'))) continue;
    const sampler = animation.samplers[channel.sampler];
    const input = readAccessor(json, bin, sampler.input).values;
    const output = readAccessor(json, bin, sampler.output);
    const cubic = sampler.interpolation === 'CUBICSPLINE';
    const step = sampler.interpolation === 'STEP';
    const valueAt = (i: number) => (cubic ? i * 3 + 1 : i) * output.size;
    const parentA = restA.parent[nodeA];
    const parentM = restM.parent[nodeM];
    const keys: Array<{ frame: number; value: Quaternion | Vector3; interpolation?: number }> = [];
    if (path === 'rotation') {
      const pa = parentA >= 0 ? restA.world[parentA] : Quaternion.Identity();
      const waInv = Quaternion.Inverse(restA.world[nodeA]);
      const pm = parentM >= 0 ? restM.world[parentM] : Quaternion.Identity();
      const pmInv = Quaternion.Inverse(pm);
      const rm = restM.local[nodeM];
      for (let i = 0; i < input.length; i++) {
        const o = valueAt(i);
        const k = new Quaternion(output.values[o], output.values[o + 1], output.values[o + 2], output.values[o + 3]);
        const normalized = pa.multiply(k).multiply(waInv);
        if (vrm0) flipVrm0Rotation(normalized);
        const value = pmInv.multiply(normalized).multiply(pm).multiply(rm).normalize();
        keys.push({ frame: input[i] * VRMA_FPS, value, ...(step ? { interpolation: 1 } : {}) });
      }
      const a = new Animation(`${name}_${bone}_rotation`, 'rotationQuaternion', VRMA_FPS, Animation.ANIMATIONTYPE_QUATERNION, Animation.ANIMATIONLOOPMODE_CYCLE);
      a.setKeys(keys);
      if (!target.rotationQuaternion) target.rotationQuaternion = Quaternion.FromEulerVector(target.rotation);
      group.addTargetedAnimation(a, target);
    } else {
      const paMatrix = parentA >= 0 ? restA.worldMatrix[parentA] : Matrix.Identity();
      const pmInvMatrix = parentM >= 0 ? Matrix.Invert(restM.worldMatrix[parentM]) : Matrix.Identity();
      for (let i = 0; i < input.length; i++) {
        const o = valueAt(i);
        const world = Vector3.TransformCoordinates(new Vector3(output.values[o], output.values[o + 1], output.values[o + 2]), paMatrix).scaleInPlace(hipsScale);
        if (vrm0) {
          world.x = -world.x;
          world.z = -world.z;
        }
        keys.push({ frame: input[i] * VRMA_FPS, value: Vector3.TransformCoordinates(world, pmInvMatrix), ...(step ? { interpolation: 1 } : {}) });
      }
      const a = new Animation(`${name}_${bone}_position`, 'position', VRMA_FPS, Animation.ANIMATIONTYPE_VECTOR3, Animation.ANIMATIONLOOPMODE_CYCLE);
      a.setKeys(keys);
      group.addTargetedAnimation(a, target);
    }
  }
  if (group.targetedAnimations.length === 0) {
    group.dispose();
    throw new Error('no humanoid bones matched');
  }
  return new GroupMotion(group, true);
}

export function loadMotionFile(file: LoadedModelFile, scene: Scene, path: string, name: string): Promise<FileMotion> {
  return path.toLowerCase().endsWith('.vrma') ? loadVrma(file, scene, path, name) : loadVmd(file, scene, path, name);
}
