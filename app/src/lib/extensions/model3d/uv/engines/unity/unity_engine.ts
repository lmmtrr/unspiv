import type { Scene } from "@babylonjs/core/scene";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import { AssetEngine, type EngineScene } from "../asset_engine";
import type { AnimationClipItem, AnimationData, LoadedFile, UnityObject, ViewerState } from "../../types";
import { buildAnimationData } from "../../animation_system";
import type { StatePlayer } from "../../state_machine";
import { buildTimelineData } from "../../timeline";
import { UnitySceneBuilder } from "./scene_builder";
import { unityWorker } from "./worker_api";

export class UnityEngine extends AssetEngine {
  readonly id = "unity";

  accepts(_file: File): boolean {
    return true;
  }

  load(_files: File[], _state: ViewerState): Promise<boolean> {
    return Promise.resolve(false);
  }

  buildScene(scene: Scene, files: LoadedFile[]): Promise<EngineScene> {
    return new UnitySceneBuilder(scene).build(
      files,
      this.id,
    );
  }

  release(file: LoadedFile): void {
    if (file.fileIndex === undefined) return;
    unityWorker.freeFile(file.fileIndex).catch(() => {});
  }

  private async buildState(player: StatePlayer, meshes: Mesh[], scene: Scene): Promise<AnimationData> {
    const { timeline, loopFrom } = await player.prepare();
    const data = buildTimelineData(timeline, meshes, scene);
    const loopFrame = Math.round(loopFrom * data.frameRate);
    return { ...data, loopFrame: loopFrame < data.maxFrame ? loopFrame : 0 };
  }

  buildAnimation(clip: AnimationClipItem, meshes: Mesh[], scene: Scene, state: ViewerState): AnimationData | Promise<AnimationData> {
    if (clip.player) return this.buildState(clip.player, meshes, scene);
    if (clip.timeline) return buildTimelineData(clip.timeline, meshes, scene);
    const all = [clip, ...(clip.companions ?? [])].map((c) => buildAnimationData(c as never as UnityObject, state.allObjectHash, meshes, scene));
    const moves = (d: AnimationData) => d.bones.size > 0 || d.muscles.size > 0;
    const data = all.find(moves) ?? all[0];
    for (const extra of all) {
      if (extra === data || moves(extra)) continue;
      extra.morphs.forEach((v, k) => data.morphs.has(k) || data.morphs.set(k, v));
      extra.visibility?.forEach((v, k) => data.visibility?.has(k) || data.visibility?.set(k, v));
      extra.materials?.forEach((v, k) => data.materials?.has(k) || data.materials?.set(k, v));
      extra.sprites?.forEach((v, k) => data.sprites?.has(k) || data.sprites?.set(k, v));
      data.constraints = [...(data.constraints ?? []), ...(extra.constraints ?? [])];
    }
    return data;
  }
}
