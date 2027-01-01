import { beginPropertyTracks, resetPropertyTracks } from "./property_tracks";
import { Scene } from "@babylonjs/core/scene";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Matrix, Vector3, Quaternion } from "@babylonjs/core/Maths/math.vector";
import { SkeletonViewer } from "@babylonjs/core/Debug/skeletonViewer";
import { Light } from "@babylonjs/core/Lights/light";
import { Camera } from "@babylonjs/core/Cameras/camera";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import type { IndicesArray } from "@babylonjs/core/types";
import { Animation } from "@babylonjs/core/Animations/animation";
import { AnimationGroup } from "@babylonjs/core/Animations/animationGroup";
import { GLTF2Export } from "@babylonjs/serializers/glTF/2.0/glTFSerializer";
import "@babylonjs/serializers/glTF/2.0/Extensions/KHR_materials_unlit";
import "@babylonjs/core/Shaders/postprocess.vertex";
import { Constants } from "@babylonjs/core/Engines/constants";
import { Material } from "@babylonjs/core/Materials/material";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { Observer } from "@babylonjs/core/Misc/observable";
import { state } from "./state";
import { errorMessage } from "./utils";
import { applyOutlines, disposeOutlines } from "./outline";
import { createRGBATexture } from "./renderer_utils";
import {
  updateUIState,
  showNotification,
} from "./ui";
import { createAnimationObserver } from "./animation_system";
import { sampleAnimation } from "./pose_sampler";
import { interpolate } from "./animation_interpolator";
import { applyConstraints, resetConstraints } from "./constraints";
import { bakeGlow, emissionOf, exportedEmission, type PaintedGlow } from "./emission";
import { watchShots } from "./shot_camera";
import { createDynamicBoneObservers, type DynamicBoneSystem } from "./dynamic_bone";
import { updateProgress, hideProgress } from "./progress";
import type { AnimationData } from "./types";
import type { EngineScene } from "./engines/asset_engine";
import { engineForClip, engines, filesOwnedBy } from "./engines/registry";

export class SceneManager {
  public scene: Scene;

  constructor(scene: Scene) {
    this.scene = scene;
  }

  public cleanUpSceneResources() {
    if (state.animationObserver) {
      this.scene.onBeforeRenderObservable.remove(state.animationObserver);
    }
    if (state.constraintObserver) {
      this.scene.onBeforeRenderObservable.remove(state.constraintObserver);
    }
    if (state.shotObserver) {
      this.scene.onBeforeRenderObservable.remove(state.shotObserver);
    }
    if (state.shotRestoreObserver) {
      this.scene.onAfterRenderObservable.remove(state.shotRestoreObserver);
    }
    if (state.dynamicBoneObserver) {
      this.scene.onBeforeRenderObservable.remove(state.dynamicBoneObserver);
    }
    if (state.dynamicBoneResetObserver) {
      this.scene.onAfterRenderObservable.remove(state.dynamicBoneResetObserver);
    }
    this.scene.meshes.slice().forEach((m) => m.dispose());
    this.scene.skeletons.slice().forEach((s) => s.dispose());
    this.scene.transformNodes.slice().forEach((n) => n.dispose());
    state.materialCache.forEach((material) => {
      if (material instanceof MultiMaterial) material.dispose(false, true, true);
      else material.dispose(false, true);
    });
    state.textureCache.forEach((texture) => texture.dispose());
    state.clearState();
  }

  private resetToBindPose = () => {
    resetPropertyTracks(state.currentAnimationData);
    resetConstraints(state.constraints);
    state.transformNodesByPathId.forEach((node) => {
      if (node.metadata) {
        if (node.metadata.initialPosition) {
          node.position.copyFrom(node.metadata.initialPosition);
        }
        if (
          node.rotationQuaternion &&
          node.metadata.initialRotationQuaternion
        ) {
          node.rotationQuaternion.copyFrom(
            node.metadata.initialRotationQuaternion,
          );
        } else if (node.metadata.initialRotation) {
          node.rotation.copyFrom(node.metadata.initialRotation);
        }
        if (node.metadata.initialScaling) {
          node.scaling.copyFrom(node.metadata.initialScaling);
        }
      }
    });
    engines.forEach((engine) => engine.resetPose(state.createdMeshes));
    state.morphRestInfluences.forEach((influence, target) => {
      if (!state.morphOverrides.has(target)) target.influence = influence;
    });
  };

  public stopAnimation = () => {
    this.resetToBindPose();
    this.appliedClip = -1;
    state.currentAnimationData = null;
    state.animationPlaying = false;
    updateUIState({
      currentAnimationIndex: -1,
      currentAnimationData: null,
      animationPlaying: false,
    });
  };

  private animationRequest = 0;
  private appliedClip = -1;
  private refreshing = false;
  private refreshAgain = false;

  private applyAnimation(idx: number, data: AnimationData) {
    resetPropertyTracks(state.currentAnimationData);
    this.appliedClip = idx;
    state.currentAnimationData = data;
    beginPropertyTracks(data);
    state.currentAnimationData.startTime = performance.now();
    state.animationPlaying = true;
    updateUIState({
      currentAnimationIndex: idx,
      currentAnimationData: state.currentAnimationData,
      animationPlaying: state.animationPlaying,
    });
  }

  public playAnimation = (idx: number) => {
    const request = ++this.animationRequest;
    if (idx === -1) {
      this.stopAnimation();
      return;
    }
    const clip = state.animationClips[idx];
    const engine = clip && engineForClip(clip);
    if (!engine) return;
    this.resetToBindPose();
    const reportFailure = (err: unknown) =>
      showNotification(
        `Failed to load animation ${clip.name}: ${errorMessage(err)}`,
        "error",
      );
    let result: AnimationData | Promise<AnimationData>;
    try {
      result = engine.buildAnimation(
        clip,
        state.createdMeshes,
        this.scene,
        state,
      );
    } catch (err) {
      reportFailure(err);
      return;
    }
    if (!(result instanceof Promise)) {
      this.applyAnimation(idx, result);
      return;
    }
    result.then((data) => {
      if (request === this.animationRequest) this.applyAnimation(idx, data);
    }, reportFailure);
  };

  public refreshAnimation = async (idx: number, fromStart = false): Promise<void> => {
    const clip = state.animationClips[idx];
    const engine = clip && engineForClip(clip);
    if (!engine) return;
    if (this.appliedClip !== idx) return this.playAnimation(idx);
    this.refreshAgain = this.refreshing;
    if (this.refreshing) return;
    this.refreshing = true;
    const request = this.animationRequest;
    try {
      do {
        this.refreshAgain = false;
        const data = await engine.buildAnimation(clip, state.createdMeshes, this.scene, state);
        const shown = state.currentAnimationData;
        if (request !== this.animationRequest || this.appliedClip !== idx || !shown) break;
        const length = (of: AnimationData) => Math.max(of.maxFrame, 1) / (of.frameRate || 24);
        this.resetToBindPose();
        data.accumulatedTime = fromStart ? 0 : ((shown.accumulatedTime ?? 0) / length(shown)) * length(data);
        data.lastUpdateTime = shown.lastUpdateTime;
        data.startTime = shown.startTime;
        state.currentAnimationData = data;
        beginPropertyTracks(data);
      } while (this.refreshAgain);
    } catch (err) {
      showNotification(`Failed to load animation ${clip.name}: ${errorMessage(err)}`, "error");
    } finally {
      this.refreshing = false;
    }
  };

  private addSkeletonViewer(skeleton: Skeleton) {
    const targetMesh =
      this.scene.meshes.find((m) => m.skeleton === skeleton) ||
      new Mesh("dummy", this.scene);
    state.skeletonViewers.push(
      new SkeletonViewer(skeleton, targetMesh, this.scene, true, 3, {
        displayMode: SkeletonViewer.DISPLAY_LINES,
        displayOptions: { color: new Color3(1, 0, 0) } as never,
      }),
    );
  }

  public toggleSkeletonViewer = (v: boolean) => {
    if (state.showSkeletons !== v) {
      state.showSkeletons = v;
      if (v) {
        this.scene.skeletons.forEach((skeleton) =>
          this.addSkeletonViewer(skeleton),
        );
      } else {
        state.skeletonViewers.forEach((viewer) => viewer.dispose());
        state.skeletonViewers = [];
      }
    }
  };

  public toggleOutlines = (v: boolean) => {
    state.showOutlines = v;
    applyOutlines(this.scene, state.createdMeshes, v);
  };

  private rebuildQueue: Promise<void> = Promise.resolve();

  public rebuildScene(): Promise<void> {
    const run = this.rebuildQueue.then(() => this.performRebuild());
    this.rebuildQueue = run.catch(() => {});
    return run;
  }

  private async performRebuild() {
    this.cleanUpSceneResources();
    const builtScenes: EngineScene[] = [];
    for (const engine of engines) {
      const files = filesOwnedBy(engine, state.loadedFiles);
      if (files.length > 0)
        builtScenes.push(await engine.buildScene(this.scene, files));
      if (this.scene.isDisposed) throw new Error("scene disposed");
    }
    state.createdMeshes = builtScenes.flatMap((built) => built.meshes);
    state.morphRestInfluences.clear();
    state.createdMeshes.forEach((mesh) => {
      const manager = mesh.morphTargetManager;
      if (!manager) return;
      for (let i = 0; i < manager.numTargets; i++) {
        const target = manager.getTarget(i);
        state.morphRestInfluences.set(target, target.influence);
      }
    });
    applyOutlines(this.scene, state.createdMeshes, state.showOutlines);
    state.genericPartAttachments = builtScenes.flatMap(
      (built) => built.partAttachments,
    );
    if (state.showSkeletons) {
      builtScenes.forEach((built) =>
        built.skeletons.forEach((skeleton) => this.addSkeletonViewer(skeleton)),
      );
    }
    state.sprites = builtScenes.flatMap((built) => built.sprites ?? []);
    state.constraints = builtScenes.flatMap((built) => built.constraints ?? []);
    state.animationClips = builtScenes.flatMap((built) => built.animationClips);
    if (state.animationClips.length > 0) {
      updateUIState({ animationClips: state.animationClips as never });
      this.playAnimation(-1);
      state.animationObserver = createAnimationObserver(this.scene, state);
    } else {
      updateUIState({
        animationClips: [],
        animationPlaying: false,
        currentAnimationIndex: -1,
        currentAnimationData: null,
      });
    }
    if (state.constraints.length > 0) {
      state.constraintObserver = this.scene.onBeforeRenderObservable.add(() => applyConstraints(state.constraints));
    }
    const dynamicBones = builtScenes
      .map((built) => built.createDynamicBones?.() ?? null)
      .filter((system): system is DynamicBoneSystem => !!system);
    const cloths = builtScenes
      .map((built) => built.createCloths?.() ?? null)
      .filter((system): system is DynamicBoneSystem => !!system);
    const simulated = [...dynamicBones, ...cloths];
    const dbStats = simulated.reduce(
      (acc, system) => ({
        bones: acc.bones + system.stats.bones,
        particles: acc.particles + system.stats.particles,
        colliders: acc.colliders + system.stats.colliders,
      }),
      { bones: 0, particles: 0, colliders: 0 },
    );
    const dbMessage = `DynamicBone: ${dbStats.bones} bones, ${dbStats.particles} particles, ${dbStats.colliders} colliders (enabled: ${state.dynamicBonesEnabled})`;
    console.info("[model3d]", dbMessage);
    window.__UNSPIV_LOG__?.("info", `model3d ${dbMessage}`);
    state.dynamicBones = dynamicBones;
    state.cloths = cloths;
    if (simulated.length > 0) {
      const observers = createDynamicBoneObservers(this.scene, simulated, () => state.dynamicBonesEnabled, () => state.followOffset);
      state.dynamicBoneObserver = observers.update;
      state.dynamicBoneResetObserver = observers.reset;
    }
    const shots = watchShots(this.scene, { isEnabled: () => state.shotCameraEnabled, clip: () => state.currentAnimationData, margin: () => state.shotMargin });
    state.shotObserver = shots.take;
    state.shotRestoreObserver = shots.restore;
    hideProgress();
  }

  public async exportToGLB(
    save?: (blob: Blob, name: string) => Promise<void>,
    options: {
      noAnimation?: boolean;
      name?: string;
    } = {},
  ): Promise<boolean> {
    let ok = false;
    let wasSkeletonVisible = false;
    const exportRestores: Array<() => void> = [];
    try {
      updateProgress(0, "Preparing GLB export...");
      wasSkeletonVisible = state.showSkeletons;
      if (wasSkeletonVisible) {
        this.toggleSkeletonViewer(false);
      }
      const activeFile = state.loadedFiles[0];
      const baseName = activeFile
        ? activeFile.name?.replace(/\.[^/.]+$/, "")
        : "model";
      const animName = state.currentAnimationData?.name;
      const exportName = options.name
        ? options.name
        : animName && !options.noAnimation
          ? `${baseName}_${animName}_export`
          : `${baseName}_export`;
      updateProgress(15, "Converting active animations for GLB...");
      const createdAnimations: Array<{ node: any; anims: any[] }> = [];
      const bakedGroups: AnimationGroup[] = [];
      if (!options.noAnimation && state.currentAnimationData) {
        const animData = state.currentAnimationData;
        const originalTime = animData.accumulatedTime || 0;
        const originalPlaying = state.animationPlaying;
        state.animationPlaying = false;
        bakedGroups.push(
          this.bakeAnimationForExport(animData, animData.name || "ExportAnimationClip", originalTime, createdAnimations),
        );
        animData.accumulatedTime = originalTime;
        state.animationPlaying = originalPlaying;
      }
      updateProgress(45, "Preparing scene serialization...");
      this.pauseSceneObserversForExport(exportRestores);
      disposeOutlines(this.scene);
      this.alignSkinRootsForExport(exportRestores);
      this.prepareMaterialsForExport(exportRestores);
      await this.prepareGlowMasksForExport(exportRestores);
      await this.prepareOverlaysForExport(exportRestores);
      this.prepareMeshDataForExport(exportRestores);
      this.flipFrontCulledSubMeshesForExport(exportRestores);
      this.consolidateSubMeshesForExport(exportRestores);
      updateProgress(70, "Serializing scene meshes...");
      const glbData = await GLTF2Export.GLBAsync(this.scene, exportName, {
        exportUnusedUVs: true,
        shouldExportNode: (node) => {
          if (
            node instanceof Light ||
            node instanceof Camera ||
            node.name.includes("dummy") ||
            node.name.includes("SkeletonViewer") ||
            (node.name === "sceneRoot" && node.getChildren().length === 0)
          ) {
            return false;
          }
          if (!node.isEnabled()) {
            return false;
          }
          if ((node as any).isVisible === false) {
            return false;
          }
          return true;
        },
      });
      updateProgress(90, "Triggering GLB download...");
      const blob = glbData.glTFFiles[exportName + ".glb"] as Blob;
      if (blob && save) {
        await save(blob, exportName + ".glb");
      } else if (blob) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = exportName + ".glb";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } else {
        throw new Error("GLB serialization returned empty data.");
      }
      bakedGroups.forEach((group) => group.dispose());
      createdAnimations.forEach(({ node, anims }) => {
        anims.forEach((anim) => {
          const idx = node.animations.indexOf(anim);
          if (idx !== -1) {
            node.animations.splice(idx, 1);
          }
        });
      });
      if (wasSkeletonVisible) {
        this.toggleSkeletonViewer(true);
      }
      ok = true;
    } catch (error: any) {
      showNotification(`GLB Export failed: ${error.message || error}`, "error");
    } finally {
      exportRestores.forEach((restore) => {
        try {
          restore();
        } catch {}
      });
      exportRestores.length = 0;
      applyOutlines(this.scene, state.createdMeshes, state.showOutlines);
      hideProgress();
    }
    return ok;
  }

  private bakeAnimationForExport(
    animData: AnimationData,
    groupName: string,
    restoreTime: number | null,
    createdAnimations: Array<{ node: any; anims: any[] }>,
  ): AnimationGroup {
    const frameRate = animData.frameRate || 24;
    const maxFrame = animData.maxFrame || 1;
    const nodeKeys = sampleAnimation(animData, state.genericPartAttachments || [], restoreTime, state.dynamicBonesEnabled ? state.dynamicBones : [], state.animationLoop, state.constraints, state.footIk);
    const group = new AnimationGroup(groupName, this.scene);
    nodeKeys.forEach((keys, node) => {
      const nodeAnims: any[] = [];
      if (keys.posKeys.length > 0) {
        const anim = new Animation(
          node.name + "_pos",
          "position",
          frameRate,
          Animation.ANIMATIONTYPE_VECTOR3,
          Animation.ANIMATIONLOOPMODE_CYCLE,
        );
        anim.setKeys(keys.posKeys);
        node.animations.push(anim);
        group.addTargetedAnimation(anim, node);
        nodeAnims.push(anim);
      }
      if (keys.rotKeys.length > 0) {
        const anim = new Animation(
          node.name + "_rot",
          "rotationQuaternion",
          frameRate,
          Animation.ANIMATIONTYPE_QUATERNION,
          Animation.ANIMATIONLOOPMODE_CYCLE,
        );
        anim.setKeys(keys.rotKeys);
        node.animations.push(anim);
        group.addTargetedAnimation(anim, node);
        nodeAnims.push(anim);
      }
      if (keys.scaleKeys.length > 0) {
        const anim = new Animation(
          node.name + "_scale",
          "scaling",
          frameRate,
          Animation.ANIMATIONTYPE_VECTOR3,
          Animation.ANIMATIONLOOPMODE_CYCLE,
        );
        anim.setKeys(keys.scaleKeys);
        node.animations.push(anim);
        group.addTargetedAnimation(anim, node);
        nodeAnims.push(anim);
      }
      if (nodeAnims.length > 0) {
        createdAnimations.push({ node, anims: nodeAnims });
      }
    });
    animData.morphs.forEach((curve, target) => {
      if (curve.length === 0 || state.morphOverrides.has(target)) return;
      const keys = [];
      for (let f = 0; f <= maxFrame; f++) {
        const value = interpolate(curve, f);
        keys.push({ frame: f, value: value !== null ? value / 100 : target.influence });
      }
      const anim = new Animation(
        `${target.name}_influence`,
        "influence",
        frameRate,
        Animation.ANIMATIONTYPE_FLOAT,
        Animation.ANIMATIONLOOPMODE_CYCLE,
      );
      anim.setKeys(keys);
      group.addTargetedAnimation(anim, target);
    });
    return group;
  }

  private pauseSceneObserversForExport(restores: Array<() => void>): void {
    state.cloths.forEach((system) => system.release?.());
    const observable = this.scene.onBeforeRenderObservable;
    const entries: Array<{
      observer: Observer<Scene> | null;
      assign: (next: Observer<Scene> | null) => void;
    }> = [
      {
        observer: state.animationObserver,
        assign: (next) => {
          state.animationObserver = next;
        },
      },
      {
        observer: state.constraintObserver,
        assign: (next) => {
          state.constraintObserver = next;
        },
      },
      {
        observer: state.dynamicBoneObserver,
        assign: (next) => {
          state.dynamicBoneObserver = next;
        },
      },
      {
        observer: state.shotObserver,
        assign: (next) => {
          state.shotObserver = next;
        },
      },
    ];
    entries.forEach(({ observer, assign }) => {
      if (!observer) return;
      observable.remove(observer);
      assign(null);
      restores.push(() => {
        assign(observable.add(observer.callback));
      });
    });
  }

  private alignSkinRootsForExport(restores: Array<() => void>): void {
    const nearlyEqual = (a: Matrix, b: Matrix): boolean => {
      for (let i = 0; i < 16; i++) {
        if (Math.abs(a.m[i] - b.m[i]) > 1e-6) return false;
      }
      return true;
    };
    const meshesBySkeleton = new Map<Skeleton, Mesh[]>();
    this.scene.meshes.forEach((node) => {
      const mesh = node as Mesh;
      if (!mesh.skeleton) return;
      const meshes = meshesBySkeleton.get(mesh.skeleton);
      if (meshes) meshes.push(mesh);
      else meshesBySkeleton.set(mesh.skeleton, [mesh]);
    });
    meshesBySkeleton.forEach((meshes, skeleton) => {
      const reference =
        meshes.find((mesh) => mesh.isVisible && mesh.isEnabled()) || meshes[0];
      const referenceWorld = reference.computeWorldMatrix(true).clone();
      const uniformWorld = meshes.every((mesh) =>
        nearlyEqual(mesh.computeWorldMatrix(true), referenceWorld),
      );
      const referenceParent = reference.parent as TransformNode | null;
      const referenceParentWorld = referenceParent
        ? referenceParent.computeWorldMatrix(true).clone()
        : Matrix.Identity();
      const targetWorld = uniformWorld ? referenceWorld : referenceParentWorld;
      let holder: TransformNode | null = null;
      skeleton.bones.forEach((bone) => {
        if (bone.getParent()) return;
        const rootNode = bone.getTransformNode();
        if (!rootNode) return;
        const previousParent = rootNode.parent as TransformNode | null;
        const previousParentWorld = previousParent
          ? previousParent.computeWorldMatrix(true)
          : Matrix.Identity();
        if (nearlyEqual(previousParentWorld, targetWorld)) return;
        let newParent = referenceParent;
        if (!newParent || !nearlyEqual(referenceParentWorld, targetWorld)) {
          if (!holder) {
            holder = new TransformNode(
              `${skeleton.name}_exportRoot`,
              this.scene,
            );
            const holderScaling = new Vector3();
            const holderRotation = new Quaternion();
            const holderPosition = new Vector3();
            targetWorld.decompose(
              holderScaling,
              holderRotation,
              holderPosition,
            );
            holder.position.copyFrom(holderPosition);
            holder.rotationQuaternion = holderRotation;
            holder.scaling.copyFrom(holderScaling);
          }
          newParent = holder;
        }
        rootNode.parent = newParent;
        restores.push(() => {
          rootNode.parent = previousParent;
        });
      });
      const created = holder as TransformNode | null;
      if (created) {
        restores.push(() => created.dispose(true));
      }
    });
  }

  private prepareMaterialsForExport(restores: Array<() => void>): void {
    const exact = this.scene.getEngine().useExactSrgbConversions;
    const linear = new Color3();
    this.scene.materials.forEach((material) => {
      if (material.getClassName() !== "StandardMaterial") return;
      const standard = material as unknown as {
        diffuseColor: Color3;
        emissiveColor: Color3;
        emissiveTexture: BaseTexture | null;
      };
      const original = standard.diffuseColor;
      if (!original) return;
      const { exported } = (material.metadata ?? {}) as { exported?: Pick<StandardMaterial, "diffuseTexture" | "transparencyMode" | "backFaceCulling" | "sideOrientation"> };
      if (exported) {
        const { diffuseTexture, transparencyMode, backFaceCulling, sideOrientation } = material as StandardMaterial;
        Object.assign(material, exported);
        restores.push(() => Object.assign(material, { diffuseTexture, transparencyMode, backFaceCulling, sideOrientation }));
      }
      original.toLinearSpaceToRef(linear, exact);
      const boosted = new Color3(
        Math.min(1, linear.r),
        Math.min(1, linear.g),
        Math.min(1, linear.b),
      ).toGammaSpace(exact);
      standard.diffuseColor = boosted;
      const originalEmissive = standard.emissiveColor;
      const originalTexture = standard.emissiveTexture;
      const { color, texture } = exportedEmission(material);
      standard.emissiveColor = color;
      standard.emissiveTexture = texture;
      restores.push(() => {
        standard.diffuseColor = original;
        standard.emissiveColor = originalEmissive;
        standard.emissiveTexture = originalTexture;
      });
    });
  }

  private async prepareGlowMasksForExport(restores: Array<() => void>): Promise<void> {
    for (const material of this.scene.materials) {
      const painted = material.metadata?.exportedGlow as PaintedGlow | undefined;
      const mask = emissionOf(material)?.mask ?? painted;
      if (!mask || !(material instanceof StandardMaterial)) continue;
      const { diffuseTexture: base, diffuseColor } = material;
      const pixels = await readTexture(mask.texture);
      if (!pixels) continue;
      const rgba = bakeGlow(pixels, base && mask.albedo > 0 ? await readTexture(base) : null, mask, diffuseColor);
      const baked = createRGBATexture(rgba, pixels.width, pixels.height, `${mask.texture.name}_glow`, this.scene, Texture.BILINEAR_SAMPLINGMODE);
      if (base instanceof Texture) copyTransform(base, baked);
      restores.push(() => baked.dispose());
      if (painted) {
        const [r, g, b] = [painted.color.r, painted.color.g, painted.color.b].map((value) => Math.min(1, Math.max(0, value)));
        Object.assign(material, { emissiveColor: new Color3(r, g, b), emissiveTexture: r + g + b > 0 ? baked : null });
        continue;
      }
      const { color, texture } = exportedEmission(material, baked);
      material.emissiveColor = color;
      material.emissiveTexture = texture;
    }
  }

  private async prepareOverlaysForExport(
    restores: Array<() => void>,
  ): Promise<void> {
    const baked = new Map<string, Texture | null>();
    restores.push(() => baked.forEach((texture) => texture?.dispose()));
    for (const material of this.scene.materials) {
      if (!(material instanceof StandardMaterial)) continue;
      const additive = material.alphaMode === Constants.ALPHA_ADD;
      if (!additive && material.alphaMode !== Constants.ALPHA_MULTIPLY)
        continue;
      const source = material.diffuseTexture;
      if (!(source instanceof Texture)) continue;
      const key = `${source.uniqueId}:${additive}`;
      if (!baked.has(key))
        baked.set(key, await bakeOverlayTexture(source, additive, this.scene));
      const texture = baked.get(key);
      if (!texture) continue;
      const original = {
        diffuseTexture: material.diffuseTexture,
        useAlphaFromDiffuseTexture: material.useAlphaFromDiffuseTexture,
        disableLighting: material.disableLighting,
        alphaMode: material.alphaMode,
        transparencyMode: material.transparencyMode,
      };
      material.diffuseTexture = texture;
      material.useAlphaFromDiffuseTexture = true;
      material.disableLighting = true;
      material.alphaMode = Constants.ALPHA_COMBINE;
      material.transparencyMode = Material.MATERIAL_ALPHABLEND;
      restores.push(() => Object.assign(material, original));
    }
  }

  private prepareMeshDataForExport(restores: Array<() => void>): void {
    const engine = this.scene.getEngine();
    const seen = new Set<unknown>();
    this.scene.meshes.forEach((node) => {
      const mesh = node as Mesh;
      if (!mesh.geometry || seen.has(mesh.geometry)) return;
      seen.add(mesh.geometry);
      const indices = mesh.getIndices();
      const totalVertices = mesh.getTotalVertices();
      if (
        indices &&
        (indices as Uint32Array).BYTES_PER_ELEMENT === 4 &&
        totalVertices <= 65536
      ) {
        let maxIndex = 0;
        for (let i = 0; i < indices.length; i++) {
          if (indices[i] > maxIndex) maxIndex = indices[i];
        }
        if (maxIndex <= 65535) {
          const geometry = mesh.geometry as unknown as {
            _indices: IndicesArray;
          };
          const original = geometry._indices;
          geometry._indices = new Uint16Array(indices);
          restores.push(() => {
            geometry._indices = original;
          });
        }
      }
      [
        VertexBuffer.MatricesIndicesKind,
        VertexBuffer.MatricesIndicesExtraKind,
      ].forEach((kind) => {
        const original = mesh.geometry?.getVertexBuffer(kind);
        if (!original || original.type !== VertexBuffer.FLOAT) return;
        const floats = original.getFloatData(totalVertices);
        if (!floats) return;
        const packed = new Uint16Array(floats.length);
        for (let i = 0; i < floats.length; i++) {
          packed[i] = floats[i];
        }
        const replacement = new VertexBuffer(engine, packed, kind, {
          updatable: false,
          stride: 4,
          size: 4,
          type: VertexBuffer.UNSIGNED_SHORT,
          normalized: false,
        });
        mesh.setVerticesBuffer(replacement, false);
        restores.push(() => {
          mesh.setVerticesBuffer(original, false);
          replacement.dispose();
        });
      });
    });
  }

  private flipFrontCulledSubMeshesForExport(restores: Array<() => void>): void {
    const seen = new Set<unknown>();
    this.scene.meshes.forEach((node) => {
      const mesh = node as Mesh;
      if (!mesh.geometry || !mesh.subMeshes || seen.has(mesh.geometry)) return;
      const material = mesh.material;
      const frontCulled = mesh.subMeshes.filter((sub) => {
        const m =
          material instanceof MultiMaterial
            ? material.subMaterials[sub.materialIndex]
            : material;
        return !!m && m.backFaceCulling && m.cullBackFaces === false;
      });
      if (frontCulled.length === 0) return;
      seen.add(mesh.geometry);
      const geometry = mesh.geometry as unknown as { _indices: IndicesArray };
      const original = geometry._indices;
      const flipped = original.slice();
      frontCulled.forEach((sub) => {
        const end = sub.indexStart + sub.indexCount;
        for (let i = sub.indexStart; i + 2 < end; i += 3) {
          const b = flipped[i + 1];
          flipped[i + 1] = flipped[i + 2];
          flipped[i + 2] = b;
        }
      });
      geometry._indices = flipped;
      restores.push(() => {
        if (geometry._indices === flipped) geometry._indices = original;
      });
    });
  }

  private consolidateSubMeshesForExport(restores: Array<() => void>): void {
    this.scene.meshes.forEach((node) => {
      const mesh = node as Mesh;
      const subMeshes = mesh.subMeshes;
      const hasMorphs = (mesh.morphTargetManager?.numTargets ?? 0) > 0;
      if (!subMeshes || (subMeshes.length < 2 && !hasMorphs)) return;
      const indices = mesh.getIndices();
      if (!indices) return;
      const totalVertices = mesh.getTotalVertices();
      const ordered = [...subMeshes].sort(
        (a, b) => a.indexStart - b.indexStart,
      );
      const runs: Array<{
        materialIndex: number;
        start: number;
        count: number;
      }> = [];
      ordered.forEach((sub) => {
        const last = runs[runs.length - 1];
        if (
          last &&
          last.materialIndex === sub.materialIndex &&
          last.start + last.count === sub.indexStart
        ) {
          last.count += sub.indexCount;
        } else {
          runs.push({
            materialIndex: sub.materialIndex,
            start: sub.indexStart,
            count: sub.indexCount,
          });
        }
      });
      restores.push(() => {
        mesh.subMeshes = subMeshes;
      });
      mesh.subMeshes = [];
      runs.forEach((run) => {
        let minVertex = totalVertices;
        let maxVertex = -1;
        for (let i = run.start; i < run.start + run.count; i++) {
          const v = indices[i];
          if (v < minVertex) minVertex = v;
          if (v > maxVertex) maxVertex = v;
        }
        if (hasMorphs || maxVertex < minVertex) {
          minVertex = 0;
          maxVertex = totalVertices - 1;
        }
        new SubMesh(
          run.materialIndex,
          minVertex,
          maxVertex - minVertex + 1,
          run.start,
          run.count,
          mesh,
        );
      });
    });
  }
}

const readTexture = async (source: BaseTexture): Promise<{ rgba: Uint8Array; width: number; height: number } | null> => {
  const { width, height } = source.getSize();
  const pixels = await source.readPixels();
  if (!pixels || width <= 0 || height <= 0) return null;
  return { rgba: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height };
};

const copyTransform = (source: Texture, target: Texture): void => {
  target.wrapU = source.wrapU;
  target.wrapV = source.wrapV;
  target.uScale = source.uScale;
  target.vScale = source.vScale;
  target.uOffset = source.uOffset;
  target.vOffset = source.vOffset;
  target.coordinatesIndex = source.coordinatesIndex;
};

const bakeOverlayTexture = async (
  source: Texture,
  additive: boolean,
  scene: Scene,
): Promise<Texture | null> => {
  const pixels = await readTexture(source);
  if (!pixels) return null;
  const { rgba: src, width, height } = pixels;
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    const r = src[i];
    const g = src[i + 1];
    const b = src[i + 2];
    if (additive) {
      const a = Math.max(r, g, b);
      const scale = a > 0 ? 255 / a : 0;
      out[i] = Math.round(r * scale);
      out[i + 1] = Math.round(g * scale);
      out[i + 2] = Math.round(b * scale);
      out[i + 3] = a;
    } else {
      out[i + 3] = 255 - Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }
  const name = `${source.name}_${additive ? "add" : "mul"}`;
  const baked = createRGBATexture(
    out,
    width,
    height,
    name,
    scene,
    Texture.BILINEAR_SAMPLINGMODE,
  );
  baked.hasAlpha = true;
  copyTransform(source, baked);
  return baked;
};
