import { Constants } from "@babylonjs/core/Engines/constants";
import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { Scene } from "@babylonjs/core/scene";
import { state } from "../../state";
import type { UnrealFog, UnrealLight } from "./types";

const PLUGIN_NAME = "UnrealLevelFog";
const NAMES = ["fogNear", "fogFar", "fogTone", "fogGlow", "fogSun", "fogReach"] as const;

type Vec4 = [number, number, number, number];
export type FogUniforms = Record<(typeof NAMES)[number], Vec4>;

export const fogUniforms = (fog: UnrealFog, lights: UnrealLight[]): FogUniforms => {
  const sun = lights.find(({ kind }) => kind === "directional");
  const [near, far] = fog.layers;
  const [x, y, z] = sun?.direction ?? [0, 0, 0];
  return {
    fogNear: [near.density, near.falloff, near.height, fog.start],
    fogFar: [far.density, far.falloff, far.height, fog.cutoff],
    fogTone: [...fog.color, 1 - fog.opacity],
    fogGlow: sun ? [...fog.glow, fog.glow_exponent] : [0, 0, 0, 1],
    fogSun: [-x, -y, -z, 0],
    fogReach: [fog.glow_start, 0, 0, 0],
  };
};

const DEFINITIONS = `
#ifdef UNREAL_LEVEL_FOG
float fogDepth(vec4 layer, float from, float rise) {
float slope = max(layer.y * rise, -127.0);
float path = abs(slope) > 0.01 ? (1.0 - exp2(-slope)) / slope : 0.693147 - 0.240227 * slope;
return layer.x * exp2(-clamp(layer.y * (from - layer.z), -125.0, 126.0)) * path;
}
#endif`;

const SHADE = `
#ifdef UNREAL_LEVEL_FOG
{
vec3 fogRay = vPositionW - vEyePosition.xyz;
float fogLength = max(length(fogRay), 0.0001);
float fogSkip = min(fogNear.w / fogLength, 1.0);
float fogFrom = vEyePosition.y + fogRay.y * fogSkip;
float fogRise = fogRay.y * (1.0 - fogSkip);
float fogThick = fogDepth(fogNear, fogFrom, fogRise) + fogDepth(fogFar, fogFrom, fogRise);
float fogRun = fogLength * (1.0 - fogSkip);
float fogSeen = max(clamp(exp2(-fogThick * fogRun), 0.0, 1.0), fogTone.w);
float fogLit = 1.0 - clamp(exp2(-fogThick * max(fogRun - fogReach.x, 0.0)), 0.0, 1.0);
vec3 fogShine = fogGlow.rgb * pow(clamp(dot(fogRay / fogLength, fogSun.xyz), 0.0001, 1.0), max(fogGlow.w, 0.0001)) * fogLit;
if (fogFar.w > 0.0 && fogLength > fogFar.w) {
fogSeen = 1.0;
fogShine = vec3(0.0);
}
vec3 fogBase = toLinearSpace(max(color.rgb, vec3(0.0)));
#if defined(UNREAL_FOG_ADD)
fogBase *= fogSeen;
#elif defined(UNREAL_FOG_MULTIPLY)
fogBase = mix(vec3(1.0), fogBase, fogSeen);
#else
fogBase = fogBase * fogSeen + fogTone.rgb * (1.0 - fogSeen) + fogShine;
#endif
color.rgb = toGammaSpace(clamp(fogBase, 0.0, 1.0));
}
#endif`;

export class LevelFogPlugin extends MaterialPluginBase {
  constructor(material: Material, private readonly fog: FogUniforms) {
    super(material, PLUGIN_NAME, 270, { UNREAL_LEVEL_FOG: false, UNREAL_FOG_ADD: false, UNREAL_FOG_MULTIPLY: false }, false);
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  override getClassName(): string {
    return "UnrealLevelFogPlugin";
  }

  override prepareDefines(defines: MaterialDefines): void {
    defines.UNREAL_LEVEL_FOG = state.levelFogEnabled;
    defines.UNREAL_FOG_ADD = this._material.alphaMode === Constants.ALPHA_ADD;
    defines.UNREAL_FOG_MULTIPLY = this._material.alphaMode === Constants.ALPHA_MULTIPLY;
  }

  override getUniforms() {
    return {
      ubo: NAMES.map((name) => ({ name, size: 4, type: "vec4" })),
      fragment: `#ifdef UNREAL_LEVEL_FOG\n${NAMES.map((name) => `uniform vec4 ${name};`).join("\n")}\n#endif`,
    };
  }

  override bindForSubMesh(buffer: UniformBuffer): void {
    if (!state.levelFogEnabled) return;
    for (const name of NAMES) buffer.updateFloat4(name, ...this.fog[name]);
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== "fragment") return null;
    return { CUSTOM_FRAGMENT_DEFINITIONS: DEFINITIONS, CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: SHADE };
  }
}

export const setLevelFog = (scenes: Iterable<Scene>, enabled: boolean): void => {
  state.levelFogEnabled = enabled;
  for (const scene of scenes) {
    for (const material of scene.materials) material.pluginManager?.getPlugin<LevelFogPlugin>(PLUGIN_NAME)?.markAllDefinesAsDirty();
  }
};
