import { Channel, invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { exists, writeFile } from '@tauri-apps/plugin-fs';
import { Engine } from '@babylonjs/core/Engines/engine';
import type { Scene } from '@babylonjs/core/scene';
import type { Node } from '@babylonjs/core/node';
import type { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Color4 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import type { MorphTarget } from '@babylonjs/core/Morph/morphTarget';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import { Light } from '@babylonjs/core/Lights/light';
import { Camera } from '@babylonjs/core/Cameras/camera';
import { GLTF2Export } from '@babylonjs/serializers/glTF/2.0/glTFSerializer';
import { BaseRenderer } from '../../workbench/BaseRenderer.js';
import { spive } from '../../workbench/api.js';
import { sanitizeFilename } from '../../base/utils.js';
import type { BinaryFile, CatalogScene } from '../../workbench/services/sceneTypes';
import { registerBabylonExtensions } from './uv/engine_setup';
import { createScene } from './uv/scene';
import { SceneManager } from './uv/scene_manager';
import { createAnimationObserver } from './uv/animation_system';
import { state } from './uv/state';
import { entryIdOf } from './variant';
import { setUiHost } from './uv/ui';
import { setProgressSink } from './uv/progress';
import { trackLoadProgress } from '../../workbench/services/loadProgress.svelte.js';
import { trackBackgroundLoad } from '../../workbench/services/backgroundLoad.svelte.js';
import { LatestLoad } from './latestLoad';
import { type FolderClip, type LateClips, sourceClipPaths, unityWorker } from './uv/engines/unity/worker_api';
import { unrealWorker } from './uv/engines/unreal/worker_api';
import { setLevelFog } from './uv/engines/unreal/level_fog';
import { setLevelLights } from './uv/engines/unreal/level_light';
import { unrealLoadedFile } from './uv/engines/unreal/loader';
import { loopedFrame } from './uv/loop_time';
import { blendControls, forgetUnrealSamples, setBlendControl, type BlendControl } from './uv/engines/unreal/animation';
import { collectUnrealPose } from './uv/engines/unreal/pose_export';
import { collectUnityPose } from './uv/engines/unity/pose_export';
import { encodePoseRequest } from './uv/pose_request';
import { bakePhysicsForExport } from './uv/group_bake';
import { sampleRestPose } from './uv/physics_bake';
import type { Aim } from './uv/wet/water';
import { cameraAxes, carryAim } from './uv/carry_aim';
import { keyLightOf } from './uv/key_light';
import { distinctFileNames } from './uv/id_space';
import { addShaderStyles, setShaderStyle, type ShaderStyle } from './uv/shader_style';
import { sampleAnimation } from './uv/pose_sampler';
import { listStates, StatePlayer } from './uv/state_machine';
import { clipKey, partsOf, type LoadedTimeline, type TimelineInfo } from './uv/timeline';
import { createSorter, normalizeHash } from './uv/utils';
import type { UnityObject } from './uv/types';
import { MeshProjector } from './meshProjector';
import { ModelAim } from './modelAim';
import { originalSubMeshes, PART_STRIDE, type Part } from './modelPart';
import { PartPicker } from './partPicker';
import { loadModelFile, type LoadedModelFile } from './fileModel';
import { nodeIndexMap } from './gltfNodes';
import { createDynamicBoneObservers } from './uv/dynamic_bone';
import { setupVrmSprings } from './uv/vrm_springs';
import { buildPartTree, type PartRow } from './partTree';
import { GroupMotion, loadMotionFile, type FileMotion } from './fileMotion';
import { applyUnityModel, loadUnityClip, loadUnityModel, type LoadedUnityModel } from './unityProject';
import { applyOutlines } from './uv/outline';
import { CameraFollow } from './uv/camera_follow';
import { frameOf, type Box } from './uv/framing';

const LAZY_PREFIX = 'file:';
const GROUP_MIN_PARTS = 20;
const SCENE_ROOTS = new Set(['sceneRoot', 'fileRoot', '__root__']);
const OPEN_SHARE = 0.15;
const BUILD_COUNTED = 0.88;
const FILE_SHARE = 0.6;

interface Morph {
  name: string;
  displayName: string;
  targets: MorphTarget[];
  initial: number;
}

const subMeshName = (mesh: Mesh, sub: SubMesh, i: number): string => {
  const friendly = (sub as SubMesh & { friendlyName?: string }).friendlyName;
  const material = mesh.material instanceof MultiMaterial ? mesh.material.subMaterials[sub.materialIndex] : null;
  if (!material) return friendly || `Submesh ${i + 1}`;
  const diffuse = (material as { diffuseTexture?: { name?: string } }).diffuseTexture;
  const matName = diffuse ? diffuse.name || `Texture ${sub.materialIndex + 1}` : material.name || `Submesh ${i + 1}`;
  return friendly ? `${friendly} (${matName})` : matName;
};

async function writeUnique(targetDir: string, name: string, blob: Blob): Promise<string> {
  const safe = sanitizeFilename(name);
  const dot = safe.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ''];
  let file = await join(targetDir, safe);
  for (let n = 2; await exists(file); n++) file = await join(targetDir, `${stem} (${n})${ext}`);
  await writeFile(file, new Uint8Array(await blob.arrayBuffer()));
  return file;
}

type BackgroundLoad = ReturnType<typeof trackBackgroundLoad>;

export class Model3dRenderer extends BaseRenderer {
  rendererType = 'model3d';
  orbitControls = true;
  pickOnMoveOnly = true;
  capturesView = true;
  canvas: HTMLCanvasElement;
  private engine: Engine | null = null;
  scene: Scene | null = null;
  private manager: SceneManager | null = null;
  static readonly live = new Set<Model3dRenderer>();
  private fileIndices: number[] = [];
  private unrealEnvId = 0;
  private clips: Array<{ name: string; index: number }> = [];
  private entryId = '';
  private lazyClips: Array<{ path: string; name: string; index?: number; fits?: boolean; shared?: boolean; clip?: string; companions?: string[]; fileIndex?: number; pathId?: string; timeline?: TimelineInfo; player?: StatePlayer }> = [];
  private clipFiles = new Map<string, Promise<number>>();
  private deferredClips: Array<{ path: string; name: string }> = [];
  private deferredLoad: Promise<void> = Promise.resolve();
  private lateClips: LateClips | null = null;
  private listedClips: (clips: FolderClip[]) => FolderClip[] = (clips) => clips;
  private clipData = new Map<string, UnityObject>();
  parts: Part[] = [];
  private partRows: PartRow[] = [];
  private morphs: Morph[] = [];
  private file: LoadedModelFile | null = null;
  private filePath = '';
  private motion: FileMotion | null = null;
  private motions: Array<{ name: string; path?: string; motion?: FileMotion; loading?: Promise<FileMotion | null> }> = [];
  private motionRequest = 0;
  private projector = new MeshProjector(this);
  private picker = new PartPicker(this, this.projector);
  private aim = new ModelAim(this, this.projector);
  baseCamera: { target: Vector3; radius: number; alpha: number; beta: number } | null = null;
  private viewer: ArcRotateCamera | null = null;
  private turning: { tool: string; carries: boolean } | null = null;
  private viewTarget = new Vector3();
  private follow: CameraFollow | null = null;
  private animationRequest = 0;
  private blendIndex = -1;
  private paused = false;
  private disposed = false;
  private backgroundLoads = new Set<BackgroundLoad>();
  private chosenLoad = new LatestLoad();
  private loadTracker: ReturnType<typeof trackLoadProgress> | null = null;
  private progress = { open: 0, meshes: 0, texturesArrived: 0, texturesUsed: 0, texturesTotal: 0 };
  width = window.innerWidth;
  height = window.innerHeight;

  constructor(isExport = false) {
    super(isExport);
    this.canvas = document.createElement('canvas');
    this.canvas.style.opacity = '0';
    this.canvas.style.display = 'block';
    this.canvas.style.outline = 'none';
    this.applyCanvasSize();
  }

  getCanvas() {
    return this.canvas;
  }

  async load(_dir: string, scene: CatalogScene) {
    this.progress = { open: 0, meshes: 0, texturesArrived: 0, texturesUsed: 0, texturesTotal: 0 };
    if (!this.isExport) {
      this.loadTracker = trackLoadProgress('model3dProgressOpen');
      this.loadTracker.update(0);
    }
    try {
      await this.loadScene(scene);
    } finally {
      this.hideProgress();
    }
  }

  private updateProgress(patch: Partial<typeof this.progress>) {
    if (this.disposed || !this.loadTracker) return;
    const p = Object.assign(this.progress, patch);
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    const build = clamp(
      p.texturesTotal > 0 ? (p.texturesArrived + p.texturesUsed) / (2 * p.texturesTotal) / BUILD_COUNTED : p.meshes,
    );
    const ratio = clamp(p.open) * OPEN_SHARE + build * (1 - OPEN_SHARE);
    this.loadTracker.update(ratio, p.open >= 1 ? 'model3dProgressBuild' : 'model3dProgressOpen');
  }

  private hideProgress() {
    if (!this.loadTracker) return;
    this.loadTracker.end();
    this.loadTracker = null;
    setProgressSink(null);
  }

  private showBackgroundLoad(label: string): BackgroundLoad | null {
    if (this.isExport || this.disposed) return null;
    const load = trackBackgroundLoad(label);
    const { end } = load;
    load.end = () => {
      end();
      this.backgroundLoads.delete(load);
    };
    this.backgroundLoads.add(load);
    return load;
  }

  private async inBackground<T>(label: string, run: (load: BackgroundLoad | null) => Promise<T>): Promise<T> {
    const load = this.showBackgroundLoad(label);
    try {
      return await run(load);
    } finally {
      load?.end();
    }
  }

  private loadChosen<T>(isLatest: () => boolean, load: () => Promise<T>): Promise<T | undefined> {
    return this.chosenLoad.run(() => isLatest() && !this.disposed, () => this.showBackgroundLoad('loadProgressClip'), load);
  }

  private watchLateClips(late: LateClips) {
    return this.inBackground('loadProgressClips', (load) => {
      late.watch(({ shared, ratio }) => load?.update(ratio, shared ? 'loadProgressSharedClips' : 'loadProgressClips'));
      return late.done;
    });
  }

  private createEngine(): Scene {
    this.engine = new Engine(this.canvas, true, {
      preserveDrawingBuffer: true,
      stencil: true,
      alpha: true,
      premultipliedAlpha: false,
      loseContextOnDispose: true,
    });
    this.engine.setSize(...this.pixelSize());
    const scene = createScene(this.engine);
    scene.activeCamera?.detachControl();
    scene.preventDefaultOnPointerDown = false;
    scene.preventDefaultOnPointerUp = false;
    scene.clearColor = new Color4(0, 0, 0, 0);
    this.scene = scene;
    return scene;
  }

  private async loadFile(source: BinaryFile) {
    if (source.packed) await invoke('prepare_packed_file', { path: source.path });
    const { path, textures = {} } = source.package
      ? await invoke<Pick<BinaryFile, 'path' | 'textures'>>('open_packaged_model', { package: source.package.path, name: source.package.name })
      : source;
    if (this.disposed) return;
    this.filePath = path;
    state.clearState();
    const sceneRef = this.createEngine();
    const stages = { file: 0, materials: 0 };
    const report = (patch: Partial<typeof stages>) => {
      Object.assign(stages, patch);
      const loaded = stages.file * FILE_SHARE + stages.materials * (1 - FILE_SHARE);
      this.updateProgress({ open: loaded, meshes: loaded });
    };
    const unity = this.loadUnityProject(sceneRef, path, (materials) => report({ materials }));
    const file = await loadModelFile(sceneRef, path, textures, (ratio) => report({ file: ratio }));
    if (this.disposed || this.scene !== sceneRef) return;
    report({ file: 1 });
    this.file = file;
    this.motions = file.groups.map((group, i) => ({ name: group.name || `Animation ${i + 1}`, motion: new GroupMotion(group) }));
    const motionPaths = await invoke<string[]>('motion_files', { path }).catch(() => []);
    if (this.disposed || this.scene !== sceneRef) return;
    for (const p of motionPaths) this.motions.push({ name: p.split(/[\\/]/).pop() || p, path: p });
    await this.applyUnityProject(sceneRef, file, path, await unity);
    if (this.disposed || this.scene !== sceneRef) return;
    state.createdMeshes = file.meshes;
    applyOutlines(sceneRef, file.meshes, state.showOutlines);
    this.startSprings(sceneRef, file);
    addShaderStyles(file.meshes);
    this.updateProgress({ open: 1, meshes: 1 });
    if (file.meshes.length === 0) spive.notifications.show(spive.i18n.t('model3dNoMesh'), 'info');
    this.frameCamera();
    this.collectParts();
    this.collectMorphs();
    window.__UNSPIV_LOG__?.('info', `model3d ${path}: ${file.meshes.length} meshes, ${file.groups.length} animations, ${motionPaths.length} motion files, ${sceneRef.textures.length} textures`);
    this.engine?.runRenderLoop(() => sceneRef.render());
  }

  private startSprings(scene: Scene, file: LoadedModelFile) {
    const springs = file.gltf ? setupVrmSprings(file.gltf, nodeIndexMap(file)) : null;
    if (!springs) return;
    const { bones, colliders } = springs.stats;
    window.__UNSPIV_LOG__?.('info', `model3d VRM springs: ${bones} bones, ${colliders} colliders`);
    state.dynamicBones = [springs];
    const observers = createDynamicBoneObservers(scene, state.dynamicBones, () => state.dynamicBonesEnabled);
    state.dynamicBoneObserver = observers.update;
    state.dynamicBoneResetObserver = observers.reset;
  }

  private async loadUnityProject(scene: Scene, path: string, onProgress: (ratio: number) => void): Promise<LoadedUnityModel | null> {
    if (!/\.(fbx|obj)$/i.test(path)) {
      onProgress(1);
      return null;
    }
    const loaded = await loadUnityModel(scene, path, onProgress).catch((e) => {
      window.__UNSPIV_LOG__?.('warn', `unity project ${path}: ${spive.i18n.describeError(e)}`);
      return null;
    });
    if (!loaded) onProgress(1);
    return loaded;
  }

  private async applyUnityProject(scene: Scene, file: LoadedModelFile, path: string, loaded: LoadedUnityModel | null) {
    if (!loaded) return;
    const { model } = loaded;
    try {
      const clips = await applyUnityModel(scene, file, path, loaded);
      if (this.disposed) return;
      for (const clip of clips) this.motions.push(clip);
      window.__UNSPIV_LOG__?.('info', `unity project: ${model.materials.length} materials, ${model.renderers.length} renderers, ${clips.length} clips`);
    } catch (e) {
      window.__UNSPIV_LOG__?.('warn', `unity project ${path}: ${spive.i18n.describeError(e)}`);
    }
  }

  private async loadScene(scene: CatalogScene) {
    registerBabylonExtensions();
    if (scene.binaryFile) return this.loadFile(scene.binaryFile);
    this.entryId = entryIdOf(scene);
    const started = performance.now();
    const missing = scene.catalogEntry.engine === 'unreal' ? await this.openUnreal(scene) : await this.openUnity();
    if (missing === null) return;
    const opened = performance.now();
    window.state = state;
    setUiHost({
      onAnimationsChanged: (clips) => {
        this.clips = clips.map((clip, index) => ({ name: clip.name, index }));
      },
      onAnimationState: ({ animationPlaying }) => {
        if (animationPlaying && this.paused) state.animationPlaying = false;
      },
      notify: (message, type) => spive.notifications.show(message, type === 'error' ? 'error' : 'info'),
    });
    const sceneRef = this.createEngine();
    this.manager = new SceneManager(sceneRef);
    this.updateProgress({ open: 1 });
    setProgressSink((percentage) => this.updateProgress({ meshes: (percentage - 85) / 14 }));
    try {
      await this.manager.rebuildScene();
    } catch (e) {
      if (this.disposed) return;
      throw e;
    }
    if (this.disposed) return;
    addShaderStyles(state.createdMeshes);
    this.updateProgress({ meshes: 1 });
    state.rawTextureCache.clear();
    if (this.fileIndices.length > 0) unityWorker.dropPrefetch(this.fileIndices).catch(() => {});
    if (this.lazyClips.length > 0) this.ensureAnimationObserver();
    if (state.createdMeshes.length === 0) {
      spive.notifications.show(spive.i18n.t('model3dNoMesh'), 'info');
    } else if (missing > 0) {
      spive.notifications.show(spive.i18n.t('model3dMissing', { count: missing }), 'info');
    }
    this.frameCamera();
    this.startFollowing(sceneRef);
    this.collectParts();
    this.collectMorphs();
    window.__UNSPIV_LOG__?.('info', `model3d ${scene.name}: ${state.createdMeshes.length} meshes, ${this.clips.length} clips (+${this.lazyClips.length} lazy), ${sceneRef.textures.length} textures, open ${Math.round(opened - started)} ms, build ${Math.round(performance.now() - opened)} ms`);
    sceneRef.onAfterRenderObservable.addOnce(() => window.__UNSPIV_LOG__?.('info', `model3d ${scene.name}: first frame ${Math.round(performance.now() - started)} ms`));
    this.engine?.runRenderLoop(() => sceneRef.render());
    this.deferredLoad = this.loadDeferredClips();
    this.lateClips?.listen((clips) => this.addLateClips(this.listedClips(clips)));
    if (this.lateClips) void this.watchLateClips(this.lateClips);
  }

  private addLateClips(clips: FolderClip[]) {
    if (this.disposed || clips.length === 0) return;
    this.lazyClips.push(...clips);
    this.ensureAnimationObserver();
    window.__UNSPIV_LOG__?.('info', `model3d: +${clips.length} folder clips listed after display`);
    spive.model.refreshAnimations(this);
  }

  private async loadDeferredClips() {
    if (this.deferredClips.length === 0) return;
    const results = await this.inBackground('loadProgressClip', (load) => {
      let done = 0;
      const settled = () => load?.update(++done / this.deferredClips.length);
      return Promise.allSettled(this.deferredClips.map((c) => unityWorker.openFile(this.entryId, c.path).finally(settled)));
    });
    const files = results.flatMap((r) => {
      if (r.status === 'fulfilled') return [r.value];
      console.warn('[model3d]', r.reason);
      return [];
    });
    if (this.disposed || !this.scene) {
      unityWorker.freeFiles(files.map((f) => f.fileIndex)).catch(() => {});
      return;
    }
    const added: typeof state.animationClips = [];
    for (const file of files) {
      this.fileIndices.push(file.fileIndex);
      Object.entries(file.hash ?? {}).forEach(([k, v]) => state.allObjectHash.set(normalizeHash(k), v));
      for (const obj of file.objects) {
        const data = (obj as Record<string, unknown>).AnimationClip as Record<string, unknown> | undefined;
        if (!data) continue;
        added.push({ name: String(data.name ?? ''), engine: 'unity', clipData: data as UnityObject });
        const cab = file.assetInfo?.object_assets[String(data.path_id)];
        if (cab) this.clipData.set(clipKey(cab, String(data.path_id)), data as UnityObject);
      }
    }
    if (added.length === 0) return;
    added.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const start = state.animationClips.length;
    state.animationClips.push(...added);
    this.clips.push(...added.map((clip, i) => ({ name: clip.name, index: start + i })));
    this.ensureAnimationObserver();
    window.__UNSPIV_LOG__?.('info', `model3d: +${added.length} clips loaded after display`);
    spive.model.refreshAnimations(this);
  }

  private ensureAnimationObserver() {
    if (!this.scene || state.animationObserver) return;
    state.animationObserver = createAnimationObserver(this.scene, state);
    for (const key of ['constraintObserver', 'dynamicBoneObserver', 'shotObserver'] as const) {
      const observer = state[key];
      if (!observer) continue;
      this.scene.onBeforeRenderObservable.remove(observer);
      state[key] = this.scene.onBeforeRenderObservable.add(observer.callback);
    }
  }

  private async openUnity(): Promise<number | null> {
    const res = await unityWorker.openEntry(
      this.entryId,
      (done, total) => this.updateProgress({ open: done / total }),
      (texturesArrived, texturesUsed, texturesTotal) => this.updateProgress({ texturesArrived, texturesUsed, texturesTotal }),
    );
    this.fileIndices = res.files.map((f) => f.fileIndex);
    const loadedNames = new Set(res.files.map((f) => f.name));
    const deferredPaths = new Set(res.deferredClips.map((c) => c.path));
    this.deferredClips = res.deferredClips;
    const ownClips = new Set(res.files.filter((f) => f.name.includes('#prefab=')).flatMap((f) => (f.lazyClips ?? []).flatMap((c) => [`${f.name.split('#prefab=')[0]}#${c.pathId}`, c.stored])));
    const listed = (clips: FolderClip[]) =>
      clips.filter((c) => {
        const name = c.path.split('/').pop();
        return !loadedNames.has(name) && !deferredPaths.has(c.path) && !ownClips.has(`${name}#${c.clip}`);
      });
    const inFile = res.files
      .flatMap((f) => (f.lazyClips ?? []).filter((c) => !res.foreignClips[f.fileIndex]?.includes(c.pathId)).map((c) => ({ path: '', name: c.name, fileIndex: f.fileIndex, pathId: c.pathId, fits: true })))
      .filter((c) => !c.name.includes('Recorded'))
      .sort(createSorter((c) => c.name));
    const timelines = res.timelines.map((timeline) => ({ path: '', pathId: timeline.parts[0].director, name: `${timeline.name} (Timeline)`, timeline, fits: true }));
    const states = listStates(res.machines).map(({ name, info, layer, state: index }) => ({ path: '', name: `${name} (State)`, player: new StatePlayer(info, layer, index, (wanted) => this.fetchClips(wanted)), fits: true }));
    this.lazyClips = [...timelines, ...inFile, ...listed(res.clips), ...states];
    this.listedClips = listed;
    this.lateClips = res.lateClips;
    if (this.disposed) {
      this.freeFiles();
      return null;
    }
    for (const e of res.errors) console.warn('[model3d]', e);
    state.clearState();
    const names = distinctFileNames(res.files);
    state.loadedFiles = res.files.map((f, i) => ({
      name: names[i],
      engine: 'unity',
      objects: f.objects,
      hash: f.hash,
      assetInfo: f.assetInfo,
      fileIndex: f.fileIndex,
      isExpanded: true,
      part: f.part,
      referenced: f.referenced,
      modelFileObjects: f.modelFileObjects,
      bundleObjects: f.bundleObjects,
    }));
    return res.missing.length;
  }

  private async openUnreal(scene: CatalogScene): Promise<number | null> {
    const res = await unrealWorker.openEntry(
      this.entryId,
      (done, total) => this.updateProgress({ open: done / total }),
      (done, total) => this.updateProgress({ meshes: done / total }),
    );
    this.unrealEnvId = res.envId;
    this.lazyClips = res.clips;
    if (this.disposed) {
      this.freeFiles();
      return null;
    }
    for (const e of res.errors) console.warn('[unreal]', e);
    if (res.needsMappings) spive.notifications.show(spive.i18n.t('model3dNeedsMappings'), 'error');
    state.clearState();
    const file = unrealLoadedFile(res, scene.name, 'unreal');
    state.loadedFiles = file ? [file] : [];
    return res.missing.length;
  }

  private frameCamera() {
    const camera = this.scene?.activeCamera as ArcRotateCamera | null;
    if (!camera) return;
    const boxes: Box[] = [];
    for (const mesh of state.createdMeshes) {
      if (!mesh.isEnabled() || mesh.getTotalVertices() === 0) continue;
      mesh.computeWorldMatrix(true);
      const box = mesh.getBoundingInfo().boundingBox;
      const frame = mesh.metadata?.frame as Box | undefined;
      boxes.push(frame ?? { min: box.minimumWorld.asArray(), max: box.maximumWorld.asArray() });
    }
    const shown = frameOf(boxes);
    const min = shown ? Vector3.FromArray(shown.min) : new Vector3(Infinity, Infinity, Infinity);
    const max = shown ? Vector3.FromArray(shown.max) : new Vector3(-Infinity, -Infinity, -Infinity);
    if (!Number.isFinite(min.x)) return;
    const size = max.subtract(min);
    const extent = Math.max(size.x, size.y, size.z, 1e-3);
    const fov = camera.fov || 0.8;
    if (state.createdMeshes.length > 0 && state.createdMeshes.every((mesh) => mesh.metadata?.isSprite)) camera.alpha = -Math.PI / 2;
    camera.setTarget(min.add(max).scale(0.5), false, false, true);
    camera.radius = (extent / 2 / Math.tan(fov / 2)) * 1.2;
    camera.minZ = extent * 0.001;
    camera.maxZ = extent * 1000;
    this.viewer = camera;
    this.follow = this.file ? null : CameraFollow.of(state.createdMeshes, extent);
    this.baseCamera = { target: camera.target.clone(), radius: camera.radius, alpha: camera.alpha, beta: camera.beta };
    this.applyCamera();
  }

  private startFollowing(scene: Scene) {
    if (!this.follow) return;
    scene.onBeforeAnimationsObservable.add(() => {
      this.follow?.prepare(state.currentAnimationData, state.cameraFollow, { attachments: state.genericPartAttachments, constraints: state.constraints, footIk: state.footIk });
    });
    scene.onBeforeRenderTargetsRenderObservable.add(() => {
      const offset = this.follow?.offset(state.animationLoop);
      if (!offset || offset.equals(state.followOffset)) return;
      state.followOffset.copyFrom(offset);
      this.aimViewer();
    });
  }

  private aimViewer() {
    this.viewer?.setTarget(this.viewTarget.add(state.followOffset), false, false, true);
  }

  applyTransform(scale: number, moveX: number, moveY: number, rotate: number, orbitX = 0, orbitY = 0) {
    super.applyTransform(scale, moveX, moveY, rotate, orbitX, orbitY);
    const { turning } = this;
    const camera = this.scene?.activeCamera;
    const aim = turning && camera ? this.getAim(turning.tool) : null;
    const before = aim && camera ? cameraAxes(camera) : null;
    this.turning = null;
    this.applyCamera();
    if (!turning || !camera || !aim || !before) return;
    if (turning.carries) this.setAim(turning.tool, carryAim(aim, before, cameraAxes(camera)));
    else if (!this.isAimPlaced(turning.tool)) this.setAim(turning.tool, aim);
  }

  turnWithAim(tool: string, carries: boolean) {
    this.turning = { tool, carries };
  }

  resetTransform() {
    super.resetTransform();
    this.applyCamera();
  }

  private applyCamera() {
    const camera = this.scene?.activeCamera as ArcRotateCamera | null;
    const base = this.baseCamera;
    if (!camera || !base) return;
    camera.radius = base.radius / (this._scale || 1);
    camera.alpha = base.alpha - (this._orbitX * Math.PI) / 180;
    let beta = base.beta - (this._orbitY * Math.PI) / 180;
    beta -= 2 * Math.PI * Math.ceil((beta - Math.PI) / (2 * Math.PI));
    if (Math.abs(Math.sin(beta)) < 1e-4) beta += beta >= 0 ? -1e-4 : 1e-4;
    camera.beta = beta;
    camera.setTarget(base.target.clone(), false, false, true);
    camera.getViewMatrix(true);
    const perPixel = (2 * camera.radius * Math.tan((camera.fov || 0.8) / 2)) / this.height;
    const right = camera.getDirection(Vector3.Right());
    const up = camera.getDirection(Vector3.Up());
    this.viewTarget = base.target
      .subtract(right.scale(this._moveX * perPixel))
      .add(up.scale(this._moveY * perPixel));
    this.aimViewer();
  }

  private pixelSize(): [number, number] {
    const dpr = window.devicePixelRatio || 1;
    return [Math.max(1, Math.round(this.width * dpr)), Math.max(1, Math.round(this.height * dpr))];
  }

  private applyCanvasSize() {
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
  }

  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.applyCanvasSize();
    this.engine?.setSize(...this.pixelSize());
    this.applyCamera();
  }

  getOriginalSize() {
    return { width: this.width, height: this.height };
  }

  private collectParts() {
    const byRenderer = new Map<string, Mesh[]>();
    for (const mesh of state.createdMeshes) {
      if (mesh.metadata?.isBest === false || mesh.metadata?.isOutlineHull) continue;
      const key = String(mesh.metadata?.rendererPathId ?? mesh.uniqueId);
      byRenderer.set(key, [...(byRenderer.get(key) ?? []), mesh]);
    }
    const byName = new Map<string, Part[]>();
    for (const meshes of byRenderer.values()) {
      const first = meshes[0];
      const subs = originalSubMeshes(first);
      const visible = new Set<number>();
      if (meshes.some((m) => m.isEnabled())) {
        subs.forEach((sub, i) => {
          if (first.subMeshes.includes(sub)) visible.add(i);
        });
      }
      const variant = first.metadata?.prefabVariant as string | undefined;
      const part: Part = {
        name: variant ? `${first.name} (${variant})` : first.name,
        meshes,
        subNames: subs.map((sub, i) => subMeshName(first, sub, i)),
        visible,
        initial: new Set(visible),
      };
      byName.set(part.name, [...(byName.get(part.name) ?? []), part]);
    }
    this.parts = [];
    for (const group of byName.values()) {
      const shown = group.filter((p) => p.initial.size > 0 || p.meshes[0].metadata?.prefabVariant);
      this.parts.push(...(shown.length > 0 ? shown : group.slice(0, 1)));
    }
    this.parts.sort((a, b) => a.name.localeCompare(b.name));
    this.partRows = this.groupParts();
  }

  private groupParts(): PartRow[] {
    if (this.parts.length < GROUP_MIN_PARTS) return this.parts.map((part, p) => ({ name: part.name, depth: 0, part: p, parts: [p] }));
    const ownerOf = (p: number): Node => {
      const mesh = this.parts[p].meshes[0];
      return state.transformNodesByPathId.get(mesh.metadata?.transformPathId ?? '') ?? mesh;
    };
    const parentOf = (node: Node) => (node.parent && !SCENE_ROOTS.has(node.parent.name) ? node.parent : null);
    return buildPartTree<Node>(this.parts.map((part) => part.name), ownerOf, parentOf, (node) => node.name);
  }

  private groupTargets(row: number): Part[] {
    const parts = (this.partRows[row]?.parts ?? []).map((p) => this.parts[p]);
    const active = parts.filter((part) => part.initial.size > 0);
    return active.length > 0 ? active : parts;
  }

  private applyPart(part: Part) {
    for (const mesh of part.meshes) {
      const subs = originalSubMeshes(mesh);
      mesh.subMeshes = subs.filter((_, i) => part.visible.has(i));
      mesh.setEnabled(part.visible.size > 0);
    }
  }

  async pickTargets(x: number, y: number) {
    return this.isExport ? [] : this.picker.pick(x, y);
  }

  setPickHighlight(target: { id: number; hidden: boolean } | null) {
    this.picker.setHighlight(target);
  }

  get aimTools(): string[] {
    return this.aim.tools;
  }

  setAimOn(tool: string, on: boolean) {
    this.aim.setOn(tool, on);
  }

  resetAim(tool: string) {
    this.aim.reset(tool);
  }

  isAimPlaced(tool: string): boolean {
    return this.aim.isPlaced(tool);
  }

  getAim(tool: string) {
    return this.aim.get(tool);
  }

  setAim(tool: string, aim: Aim) {
    this.aim.set(tool, aim);
  }

  aimSurface(x: number, y: number) {
    return this.aim.surfaceAt(x, y);
  }

  pointAim(tool: string, x: number, y: number) {
    this.aim.pointAt(tool, x, y);
  }

  aimView() {
    return this.aim.overlayView();
  }

  setTargetHidden(id: number, hidden: boolean) {
    this.updatePropertyItem('parts', '', id, !hidden);
  }

  private collectMorphs() {
    this.morphs = [];
    const owners = this.parts.filter((part) => (part.meshes[0]?.morphTargetManager?.numTargets ?? 0) > 0);
    const byName = new Map<string, Morph>();
    for (const part of owners) {
      const manager = part.meshes[0].morphTargetManager!;
      for (let i = 0; i < manager.numTargets; i++) {
        const first = manager.getTarget(i);
        const targets = part.meshes
          .map((mesh) => mesh.morphTargetManager?.getTarget(i))
          .filter((target): target is MorphTarget => !!target);
        const merged = this.file ? byName.get(first.name) : undefined;
        if (merged) {
          merged.targets.push(...targets);
          continue;
        }
        const morph = {
          name: first.name,
          displayName: owners.length > 1 && !this.file ? `${part.name} / ${first.name}` : first.name,
          targets,
          initial: first.influence,
        };
        this.morphs.push(morph);
        byName.set(first.name, morph);
      }
    }
  }

  private get blendAxes(): Array<BlendControl & { isSwitch?: boolean }> {
    const clip = state.animationClips[this.blendIndex];
    return clip?.player ? clip.player.controls : blendControls(clip);
  }
  private setBlend(index: number, value: number) {
    const clip = state.animationClips[this.blendIndex];
    const before = this.blendAxes;
    const { name, options } = before[index] ?? {};
    if (clip?.player && name !== undefined) clip.player.set(name, value);
    else setBlendControl(clip, index, value);
    this.manager?.refreshAnimation(this.blendIndex, !!options);
    if (this.blendAxes.map((axis) => axis.name).join() !== before.map((axis) => axis.name).join()) spive.model.notifyPropertiesChanged();
  }
  private showBlend(index: number) {
    const before = this.blendAxes.length;
    this.blendIndex = index;
    if (spive.model.renderer !== this || before + this.blendAxes.length === 0) return;
    if (this.blendAxes.length === 0 && spive.model.propertyCategory === 'parameters') spive.model.propertyCategory = this.getPropertyCategories()[0] ?? 'parameters';
    spive.model.notifyPropertiesChanged();
  }
  getPropertyCategories() {
    const categories: string[] = [];
    if (this.parts.length > 0) categories.push('parts');
    if (this.morphs.length > 0) categories.push('morphs');
    if (this.blendAxes.length > 0) categories.push('parameters');
    return categories;
  }

  getPropertyItems(category: string) {
    if (category === 'morphs') {
      return this.morphs.map((morph, index) => ({
        name: morph.name,
        displayName: morph.displayName,
        index,
        type: 'range',
        min: 0,
        max: 1,
        step: 0.01,
        value: morph.targets[0]?.influence ?? 0,
        overridden: morph.targets.some((target) => state.morphOverrides.has(target)),
      }));
    }
    if (category === 'parameters') {
      return this.blendAxes.map(({ name, min, max, value, rest, options, isSwitch }, index) => isSwitch
        ? { name, index, type: 'checkbox', checked: value !== 0 }
        : options
        ? { name, displayName: spive.i18n.t(name === 'slot' ? 'model3dSlot' : 'model3dSection'), index, type: 'select', options: options.map((option) => option || spive.i18n.t('model3dWholeMontage')), value, overridden: value !== rest }
        : ({ name: name || 'XY'[index], index, type: 'range', min, max, step: (max - min) / 200, value, overridden: value !== rest }));
    }
    if (category !== 'parts') return [];
    const items: Array<Record<string, unknown>> = [];
    const indexOf = (row: number) => (this.partRows[row].part === undefined ? -1 - row : this.partRows[row].part! * PART_STRIDE);
    this.partRows.forEach((row, r) => {
      const { depth } = row;
      const parent = row.parent === undefined ? undefined : indexOf(row.parent);
      if (row.part === undefined) {
        const checked = this.groupTargets(r).every((part) => part.visible.size >= (part.initial.size || part.subNames.length));
        const indeterminate = !checked && row.parts.some((p) => this.parts[p].visible.size > 0);
        items.push({ name: row.name, index: indexOf(r), type: 'checkbox', checked, indeterminate, depth, parent, hasChildren: true });
        return;
      }
      const part = this.parts[row.part];
      const base = indexOf(r);
      const count = part.subNames.length;
      const all = count > 0 && part.visible.size === count;
      items.push({
        name: part.name,
        index: base,
        type: 'checkbox',
        checked: all,
        indeterminate: part.visible.size > 0 && !all,
        depth,
        parent,
        hasChildren: count > 1,
      });
      if (count < 2) return;
      const order = part.subNames.map((_, s) => s).sort((x, y) => part.subNames[x].localeCompare(part.subNames[y]));
      order.forEach((s) => {
        items.push({
          name: part.subNames[s],
          index: base + 1 + s,
          type: 'checkbox',
          checked: part.visible.has(s),
          depth: depth + 1,
          parent: base,
        });
      });
    });
    return items;
  }

  getPropertyValues(category: string) {
    if (category !== 'morphs') return null;
    return this.morphs.map((morph) => morph.targets[0]?.influence ?? 0);
  }

  updatePropertyItem(category: string, _name: string, index: number, value: unknown) {
    if (category === 'morphs') {
      const morph = this.morphs[index];
      if (!morph) return;
      for (const target of morph.targets) {
        target.influence = Number(value);
        state.morphOverrides.add(target);
      }
      return;
    }
    if (category === 'parameters') {
      this.setBlend(index, Number(value));
      return;
    }
    if (category !== 'parts') return;
    if (index < 0) {
      const row = -1 - index;
      const targets = value ? this.groupTargets(row) : (this.partRows[row]?.parts ?? []).map((p) => this.parts[p]);
      for (const part of targets) {
        part.visible = value ? new Set(part.initial.size > 0 ? part.initial : part.subNames.keys()) : new Set();
        this.applyPart(part);
      }
      return;
    }
    const part = this.parts[Math.floor(index / PART_STRIDE)];
    if (!part) return;
    const sub = (index % PART_STRIDE) - 1;
    if (sub < 0) {
      part.visible = value ? new Set(part.subNames.map((_, i) => i)) : new Set();
    } else if (value) {
      part.visible.add(sub);
    } else {
      part.visible.delete(sub);
    }
    this.applyPart(part);
  }

  resetPropertyItem(category: string, _name: string, index: number) {
    if (category === 'parameters') {
      const axis = this.blendAxes[index];
      if (axis) this.setBlend(index, axis.rest);
      return axis?.rest;
    }
    if (category !== 'morphs') return undefined;
    const morph = this.morphs[index];
    if (!morph) return undefined;
    for (const target of morph.targets) {
      state.morphOverrides.delete(target);
      target.influence = morph.initial;
    }
    return morph.initial;
  }

  resetOverrides(category: string) {
    super.resetOverrides(category);
    if (category === 'parameters') {
      for (let index = 0; index < this.blendAxes.length; index++) {
        this.setBlend(index, this.blendAxes[index].rest);
      }
      return;
    }
    if (category === 'morphs') {
      for (const morph of this.morphs) {
        for (const target of morph.targets) {
          state.morphOverrides.delete(target);
          target.influence = morph.initial;
        }
      }
      return;
    }
    if (category !== 'parts') return;
    for (const part of this.parts) {
      part.visible = new Set(part.initial);
      this.applyPart(part);
    }
  }

  getAnimations() {
    if (this.file) return this.motions.map((m, i) => ({ name: m.name, value: String(i), ...(m.motion ? {} : { deferred: true }) }));
    const lazy = (shared: boolean) =>
      this.lazyClips.flatMap((clip, i) => (!!clip.shared === shared ? [{ name: clip.name, value: `${LAZY_PREFIX}${i}`, deferred: true, fits: clip.fits, shared }] : []));
    return [
      ...this.clips.map((clip) => ({ name: clip.name, value: String(clip.index) })),
      ...lazy(false),
      ...lazy(true).sort(createSorter((c) => c.name)),
    ];
  }

  private async fileMotion(index: number): Promise<FileMotion | null> {
    const entry = this.motions[index];
    if (!entry) return null;
    if (entry.motion) return entry.motion;
    const file = this.file;
    if (!entry.path || !file || !this.scene) return null;
    const load = (path: string, scene: Scene): Promise<FileMotion> =>
      path.toLowerCase().endsWith('.anim')
        ? loadUnityClip(file, scene, path, (target) => state.morphOverrides.has(target))
        : loadMotionFile(file, scene, path, entry.name.replace(/\.[^.]+$/, ''));
    entry.loading ??= load(entry.path, this.scene)
      .then((motion) => {
        entry.motion = motion;
        return motion;
      })
      .catch((e) => {
        entry.loading = undefined;
        window.__UNSPIV_LOG__?.('warn', `motion ${entry.path}: ${spive.i18n.describeError(e)}`);
        spive.notifications.show(spive.i18n.t('model3dNoClip'), 'info');
        return null;
      });
    return entry.loading;
  }

  private async playMotion(index: number) {
    const request = ++this.motionRequest;
    const isLatest = () => request === this.motionRequest;
    const motion = index < 0 ? null : await this.loadChosen(isLatest, () => this.fileMotion(index));
    if (!isLatest() || this.disposed || motion === undefined) return;
    this.motion?.stop();
    this.motion = motion;
    motion?.start(state.animationSpeed, this.paused);
  }

  async setAnimation(value: string) {
    if (this.file) {
      await this.playMotion(value === '' ? -1 : Number(value));
      return;
    }
    if (!this.manager) return;
    const request = ++this.animationRequest;
    let index = value === '' ? -1 : Number(value);
    if (value.startsWith(LAZY_PREFIX)) {
      const isLatest = () => request === this.animationRequest;
      const loaded = await this.loadChosen(isLatest, () => this.loadLazyClip(Number(value.slice(LAZY_PREFIX.length))));
      if (!isLatest() || !this.manager || loaded === undefined) return;
      index = loaded;
      if (index < 0) {
        spive.notifications.show(spive.i18n.t('model3dNoClip'), 'info');
        return;
      }
    }
    this.showBlend(index);
    this.manager.playAnimation(index);
    if (this.paused) state.animationPlaying = false;
    const data = state.currentAnimationData;
    if (data) {
      window.__UNSPIV_LOG__?.('info', `animation ${data.name ?? index}: ${data.bones.size} bones, ${data.muscles.size} muscles, ${data.morphs.size} morphs, ${this.duration.toFixed(2)} s`);
    }
  }

  private async loadLazyClip(i: number): Promise<number> {
    const lazy = this.lazyClips[i];
    if (!lazy) return -1;
    if (lazy.index !== undefined) return lazy.index;
    if (this.unrealEnvId) return this.loadUnrealClip(lazy);
    if (lazy.timeline) {
      const timeline = await this.loadTimeline(lazy.timeline);
      if (this.disposed) return -1;
      lazy.index ??= state.animationClips.push({ name: lazy.name, engine: 'unity', clipData: {} as UnityObject, timeline }) - 1;
      return lazy.index;
    }
    if (lazy.player) {
      lazy.index = state.animationClips.push({ name: lazy.name, engine: 'unity', clipData: {} as UnityObject, player: lazy.player }) - 1;
      return lazy.index;
    }
    const clipId = lazy.clip ?? lazy.pathId;
    const fileIndex = lazy.clip ? await this.openClipFile(lazy.path) : lazy.fileIndex;
    if (this.disposed) return -1;
    if (lazy.index !== undefined) return lazy.index;
    const inFile = clipId !== undefined && fileIndex !== undefined;
    const file = inFile
      ? await unityWorker.openClip(fileIndex, clipId)
      : await unityWorker.openFile(this.entryId, lazy.path);
    if (this.disposed) {
      if (!inFile) invoke('model3d_free', { fileIndices: [file.fileIndex] }).catch(() => {});
      return -1;
    }
    if (!inFile) {
      this.fileIndices.push(file.fileIndex);
      Object.entries(file.hash ?? {}).forEach(([k, v]) => state.allObjectHash.set(normalizeHash(k), v));
    }
    const start = state.animationClips.length;
    for (const obj of file.objects) {
      const data = (obj as Record<string, unknown>).AnimationClip as Record<string, unknown> | undefined;
      if (!data) continue;
      state.animationClips.push({ name: String(data.name ?? lazy.name), engine: 'unity', clipData: data as UnityObject });
    }
    if (!inFile && state.animationClips.length > start + 1) {
      state.animationClips[start].companions = state.animationClips.slice(start + 1);
    }
    lazy.index = state.animationClips.length > start ? start : -1;
    return lazy.index;
  }

  private async loadTimeline(info: TimelineInfo): Promise<LoadedTimeline> {
    const wanted = partsOf(info.parts).flatMap((part) => part.tracks).flatMap((track) => (track.kind === 'animation' ? track.clips : []));
    const clips = await this.fetchClips(wanted);
    window.__UNSPIV_LOG__?.('info', `timeline ${info.name}: ${partsOf(info.parts).map((part) => part.tracks.length).join('+')} tracks, ${clips.size}/${new Set(wanted.map(({ cab, pathId }) => clipKey(cab, pathId))).size} clips`);
    return { info, clips };
  }

  private async fetchClips(refs: Array<{ cab: string; pathId: string }>): Promise<Map<string, UnityObject>> {
    const wanted = new Map(refs.map(({ cab, pathId }) => [clipKey(cab, pathId), { cab, pathId }]));
    const owners = new Map(state.loadedFiles.flatMap((file) => Object.keys(file.assetInfo?.assets ?? {}).map((cab) => [cab.toLowerCase(), file.fileIndex] as const)));
    const isDeferred = [...wanted.values()].some(({ cab }) => !owners.has(cab));
    if (isDeferred) await this.deferredLoad;
    if (this.disposed) return new Map();
    await Promise.all(
      [...wanted].map(async ([key, { cab, pathId }]) => {
        const fileIndex = owners.get(cab);
        if (this.clipData.has(key) || fileIndex === undefined) return;
        const file = await unityWorker.openClip(fileIndex, pathId).catch((e) => {
          console.warn('[model3d] clip', key, e);
          return null;
        });
        const data = (file?.objects[0] as unknown as Record<string, unknown> | undefined)?.AnimationClip;
        if (data) this.clipData.set(key, data as UnityObject);
      }),
    );
    return new Map([...wanted.keys()].flatMap((key) => (this.clipData.has(key) ? [[key, this.clipData.get(key)!] as const] : [])));
  }

  private openClipFile(path: string): Promise<number> {
    const opened = this.clipFiles.get(path);
    if (opened) return opened;
    const opening = unityWorker.openClipFile(this.entryId, path).then((file) => {
      if (this.disposed) {
        unityWorker.freeFile(file.fileIndex).catch(() => {});
        return file.fileIndex;
      }
      this.fileIndices.push(file.fileIndex);
      Object.entries(file.hash ?? {}).forEach(([k, v]) => state.allObjectHash.set(normalizeHash(k), v));
      return file.fileIndex;
    });
    opening.catch(() => this.clipFiles.delete(path));
    this.clipFiles.set(path, opening);
    return opening;
  }

  private async loadUnrealClip(lazy: { path: string; name: string; index?: number }): Promise<number> {
    const envId = this.unrealEnvId;
    const { main, companions } = await unrealWorker.addClip(envId, this.entryId, lazy.path);
    if (this.disposed) return -1;
    const start = state.animationClips.length;
    const parts = companions.map((c) => ({ ...c, envId }));
    for (const a of main) {
      const label = a.hasBoneTracks || parts.length > 0 ? a.name : `${a.name} (curves)`;
      state.animationClips.push({
        name: a.additive ? `${label} (additive)` : label,
        engine: 'unreal',
        clipData: { UnrealAnimation: { ...a, envId, companions: parts } } as unknown as UnityObject,
      });
    }
    lazy.index = state.animationClips.length > start ? start : -1;
    return lazy.index;
  }

  private get duration() {
    if (this.motion) return this.motion.duration;
    const data = state.currentAnimationData;
    if (!data) return 0;
    return (data.maxFrame > 0 ? data.maxFrame : 1) / (data.frameRate || 24);
  }

  getAnimationDuration() {
    return this.duration;
  }

  getCurrentTime() {
    if (this.motion) return this.motion.time;
    const data = state.currentAnimationData;
    const d = this.duration;
    const rate = data?.frameRate || 24;
    return data && d > 0 ? loopedFrame((data.accumulatedTime ?? 0) * rate, { maxFrame: d * rate, loopFrame: data.loopFrame }) / rate : 0;
  }

  seekAnimation(progress: number) {
    if (this.motion) {
      this.motion.seek(progress);
      return;
    }
    const data = state.currentAnimationData;
    if (!data) return;
    data.accumulatedTime = Math.max(0, Math.min(1, progress)) * this.duration;
    data.lastUpdateTime = performance.now();
  }

  getSyncState() {
    const light = keyLightOf(this.scene);
    return { ...super.getSyncState(), wetness: state.wetness, showerOn: state.showerOn, light: light && [light.from.asArray(), light.target.asArray()], shaderStyle: state.shaderStyle, levelLights: state.levelLightsEnabled, levelFog: state.levelFogEnabled, outlines: state.showOutlines, shotCamera: state.shotCameraEnabled, cameraFollow: state.cameraFollow, blend: this.blendAxes.map(({ value }) => value) };
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    this.motion?.setPaused(paused);
    if (state.currentAnimationData) state.animationPlaying = !paused;
  }

  setSpeed(speed: number) {
    state.animationSpeed = speed;
    this.motion?.setSpeed(speed);
  }

  getFPS() {
    if (this.motion) return this.motion.fps;
    return state.currentAnimationData?.frameRate || 30;
  }

  captureFrame(width: number, height: number, options: { marginX?: number; marginY?: number } = {}) {
    if (!this.engine || !this.scene) return null;
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const [oldW, oldH] = this.pixelSize();
    const camera = this.scene.activeCamera as ArcRotateCamera | null;
    const oldFov = camera?.fov ?? 0;
    const contentH = h - 2 * (options.marginY || 0);
    if (camera && contentH > 0 && contentH !== h) {
      camera.fov = 2 * Math.atan(Math.tan(oldFov / 2) * (h / contentH));
      state.shotMargin = h / contentH;
    }
    this.engine.setSize(w, h);
    state.wetClock = this.getCurrentTime();
    this.scene.render();
    state.wetClock = null;
    if (camera) camera.fov = oldFov;
    state.shotMargin = 1;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d')?.drawImage(this.canvas, 0, 0);
    this.engine.setSize(oldW, oldH);
    this.scene.render();
    return out;
  }

  private bakeSpringsForExport(scene: Scene): () => void {
    const observer = state.dynamicBoneObserver;
    if (!observer || !state.dynamicBonesEnabled) return () => {};
    scene.onBeforeRenderObservable.remove(observer);
    state.dynamicBoneObserver = null;
    const unbake = bakePhysicsForExport(scene.animationGroups, state.dynamicBones);
    return () => {
      if (this.scene !== scene) return;
      unbake();
      state.dynamicBoneObserver = scene.onBeforeRenderObservable.add(observer.callback);
    };
  }

  private async exportFileGlb(targetDir: string): Promise<string | null> {
    if (!this.scene) return null;
    const stem = this.filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || 'model';
    const name = sanitizeFilename(`${stem}_export`);
    const resume = this.bakeSpringsForExport(this.scene);
    const data = await GLTF2Export.GLBAsync(this.scene, name, {
      shouldExportNode: (node) => !(node instanceof Light) && !(node instanceof Camera) && node.isEnabled() && !node.metadata?.isPickHighlight && !node.metadata?.isOutlineHull,
    }).finally(resume);
    const blob = data.glTFFiles[`${name}.glb`];
    return blob instanceof Blob ? writeUnique(targetDir, `${name}.glb`, blob) : null;
  }

  private collectPose() {
    const animation = state.currentAnimationData;
    const systems = state.dynamicBonesEnabled ? state.dynamicBones : [];
    const sampled = animation
      ? sampleAnimation(animation, state.genericPartAttachments, animation.accumulatedTime || 0, systems, state.animationLoop, state.constraints, state.footIk)
      : sampleRestPose(systems, state.constraints);
    if (this.unrealEnvId) return collectUnrealPose(state.createdMeshes, animation, sampled, state.morphOverrides);
    return collectUnityPose(state.createdMeshes, [...state.transformNodesByPathId.values()], animation, sampled, state.morphOverrides);
  }

  async exportGlb(targetDir: string): Promise<string | null> {
    if (this.file) return this.exportFileGlb(targetDir);
    if (!this.manager) return null;
    const request = this.collectPose();
    if (request) {
      const base = state.loadedFiles[0]?.name?.replace(/\.[^/.]+$/, '') || 'model';
      const animationName = state.currentAnimationData?.name;
      const name = sanitizeFilename(animationName ? `${base}_${animationName}_export` : `${base}_export`);
      return invoke<string>('catalog_export_posed_glb', encodePoseRequest({ id: this.entryId, name, dest: targetDir }, request));
    }
    let file: string | null = null;
    const ok = await this.manager.exportToGLB(async (blob, name) => {
      file = await writeUnique(targetDir, name, blob);
    });
    return ok ? file : null;
  }

  async copySourceFiles(targetDir: string, report?: (percent: number) => void): Promise<number> {
    if (this.file) return 0;
    const withShared = spive.config.get('export.sharedClips') !== false;
    if (withShared) await this.lateClips?.done;
    const extra = sourceClipPaths(this.lazyClips, withShared);
    const share = spive.config.get('export.shareFiles') !== false;
    const onProgress = new Channel<number>();
    onProgress.onmessage = (percent) => report?.(percent);
    const { copied } = await invoke<{ copied: number }>('catalog_copy_entry', { id: this.entryId, extra, dest: targetDir, share, onProgress });
    return copied;
  }

  render() {
    this.scene?.render();
  }

  static setShaderStyle(style: ShaderStyle) {
    setShaderStyle([...Model3dRenderer.live].flatMap(({ scene }) => scene ?? []), style);
  }

  static setLevelFog(enabled: boolean) {
    setLevelFog([...Model3dRenderer.live].flatMap(({ scene }) => scene ?? []), enabled);
  }

  static setLevelLights(enabled: boolean) {
    setLevelLights([...Model3dRenderer.live].flatMap(({ scene }) => scene ?? []), enabled);
  }

  setOutlines(enabled: boolean) {
    this.manager?.toggleOutlines(enabled);
    if (this.file && this.scene) applyOutlines(this.scene, this.file.meshes, enabled);
  }

  dispose() {
    if (this.disposed) return;
    Model3dRenderer.live.delete(this);
    this.hideProgress();
    for (const load of this.backgroundLoads) load.end();
    this.disposed = true;
    this.engine?.stopRenderLoop();
    this.picker.dispose();
    for (const m of this.motions) m.motion?.dispose?.();
    for (const d of this.file?.disposers ?? []) d();
    this.scene?.dispose();
    this.engine?.dispose();
    this.engine = null;
    this.scene = null;
    this.manager = null;
    this.parts = [];
    this.partRows = [];
    this.morphs = [];
    this.file = null;
    this.motion = null;
    this.motions = [];
    this.projector.clear();
    this.baseCamera = null;
    state.clearState();
    state.loadedFiles = [];
    setUiHost({});
    this.freeFiles();
  }

  private freeFiles() {
    if (this.unrealEnvId) {
      forgetUnrealSamples(this.unrealEnvId);
      unrealWorker.freeEnvironment(this.unrealEnvId).catch(() => {});
      this.unrealEnvId = 0;
    }
    if (this.fileIndices.length === 0) return;
    unityWorker.freeFiles(this.fileIndices).catch(() => {});
    this.fileIndices = [];
  }
}
