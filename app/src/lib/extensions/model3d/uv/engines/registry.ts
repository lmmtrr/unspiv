import type { AssetEngine } from "./asset_engine";
import { UnityEngine } from "./unity/unity_engine";
import { UnrealEngine } from "./unreal/unreal_engine";
import type { AnimationClipItem, LoadedFile } from "../types";

const unityEngine = new UnityEngine();

export const engines: readonly AssetEngine[] = [unityEngine, new UnrealEngine()];

export const engineForClip = (clip: AnimationClipItem): AssetEngine | undefined =>
  engines.find((e) => e.ownsClip(clip));

export const filesOwnedBy = (engine: AssetEngine, files: LoadedFile[]): LoadedFile[] =>
  files.filter((f) => engine.owns(f));
