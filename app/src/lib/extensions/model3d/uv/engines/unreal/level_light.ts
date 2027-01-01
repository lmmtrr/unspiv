import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { Scene } from "@babylonjs/core/scene";
import { state } from "../../state";
import type { UnrealLight } from "./types";

const PLUGIN_NAME = "UnrealLevelLight";
export const MAX_LEVEL_LIGHTS = 16;
const DEFAULT_CHANNELS = 1;
const NO_SKY_LIGHT = 0.3;
const VECTORS = ["levelPosition", "levelDirection", "levelColor", "levelFalloff"] as const;
const SKY = ["levelUp", "levelSide", "levelDown"] as const;

type Vector = (typeof VECTORS)[number];
export type LevelLighting = { count: number; vectors: Record<Vector, Float32Array>; sky: Record<(typeof SKY)[number], number[]> };

const reachOf = ({ kind, color, range }: UnrealLight): number => (kind === "directional" ? Infinity : Math.max(...color) * range);

export const lightingFor = (lights: UnrealLight[], channels: number = DEFAULT_CHANNELS): LevelLighting => {
  const direct = lights
    .filter((light) => light.kind !== "sky" && (light.channels & channels) !== 0)
    .sort((a, b) => (reachOf(a) === reachOf(b) ? 0 : reachOf(b) - reachOf(a)))
    .slice(0, MAX_LEVEL_LIGHTS);
  const vectors = Object.fromEntries(VECTORS.map((name) => [name, new Float32Array(MAX_LEVEL_LIGHTS * 4)])) as Record<Vector, Float32Array>;
  direct.forEach(({ kind, position, direction, color, range, exponent, cone }, i) => {
    vectors.levelPosition.set([...position, kind === "directional" ? 0 : 1], i * 4);
    vectors.levelDirection.set([...direction, kind === "spot" ? 1 : 0], i * 4);
    vectors.levelColor.set([...color, exponent], i * 4);
    vectors.levelFalloff.set([range > 0 ? 1 / (range * range) : 0, ...cone, 0], i * 4);
  });
  const skies = lights.filter((light) => light.kind === "sky");
  const gather = (side: "up" | "side" | "down") =>
    skies.length === 0 ? [NO_SKY_LIGHT, NO_SKY_LIGHT, NO_SKY_LIGHT] : [0, 1, 2].map((c) => skies.reduce((sum, { color, sky }) => sum + color[c] * (sky?.[side][c] ?? 1), 0));
  return { count: direct.length, vectors, sky: { levelUp: gather("up"), levelSide: gather("side"), levelDown: gather("down") } };
};

const DEFINITIONS = `
#ifdef UNREAL_LEVEL_LIGHT
vec3 levelLightAt(vec3 at, vec3 normal) {
vec3 even = (levelUp + levelDown) * 0.5;
vec3 total = max(levelSide + (levelUp - levelDown) * 0.5 * normal.y + (even - levelSide) * normal.y * normal.y, vec3(0.0));
for (int i = 0; i < ${MAX_LEVEL_LIGHTS}; i++) {
if (float(i) >= levelCount) break;
vec4 position = levelPosition[i];
vec4 direction = levelDirection[i];
vec4 tone = levelColor[i];
vec4 falloff = levelFalloff[i];
vec3 offset = position.w > 0.5 ? position.xyz - at : -direction.xyz;
float square = max(dot(offset, offset), 0.0001);
vec3 toLight = offset * inversesqrt(square);
float fade = 1.0;
if (position.w > 0.5) {
float edge = square * falloff.x;
float window = clamp(1.0 - edge * edge, 0.0, 1.0);
fade = tone.w > 0.0 ? pow(clamp(1.0 - edge, 0.0, 1.0), tone.w) : window * window / square;
}
if (direction.w > 0.5) {
float cone = clamp((dot(direction.xyz, -toLight) - falloff.y) * falloff.z, 0.0, 1.0);
fade *= cone * cone;
}
total += tone.rgb * max(dot(normal, toLight), 0.0) * fade;
}
return total;
}
#endif`;

const SHADE = `
#ifdef UNREAL_LEVEL_LIGHT
vec3 levelLit = toLinearSpace(max(color.rgb, vec3(0.0))) * levelLightAt(vPositionW, normalize(normalW));
levelLit = mix(levelLit, 1.0 - 0.2 * exp(min((0.8 - levelLit) * 5.0, vec3(0.0))), step(vec3(0.8), levelLit));
color.rgb = toGammaSpace(levelLit);
#endif`;

export class LevelLightPlugin extends MaterialPluginBase {
  constructor(material: Material, private readonly lighting: LevelLighting) {
    super(material, PLUGIN_NAME, 230, { UNREAL_LEVEL_LIGHT: false }, false);
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  override getClassName(): string {
    return "UnrealLevelLightPlugin";
  }

  override prepareDefinesBeforeAttributes(defines: MaterialDefines): void {
    if (state.levelLightsEnabled) defines._needNormals = true;
  }

  override prepareDefines(defines: MaterialDefines): void {
    defines.UNREAL_LEVEL_LIGHT = state.levelLightsEnabled;
  }

  override getUniforms() {
    return {
      ubo: [
        ...VECTORS.map((name) => ({ name, size: 4, type: "vec4", arraySize: MAX_LEVEL_LIGHTS })),
        ...SKY.map((name) => ({ name, size: 3, type: "vec3" })),
        { name: "levelCount", size: 1, type: "float" },
      ],
      fragment: `#ifdef UNREAL_LEVEL_LIGHT
${VECTORS.map((name) => `uniform vec4 ${name}[${MAX_LEVEL_LIGHTS}];`).join("\n")}
${SKY.map((name) => `uniform vec3 ${name};`).join("\n")}
uniform float levelCount;
#endif`,
    };
  }

  override bindForSubMesh(buffer: UniformBuffer): void {
    if (!state.levelLightsEnabled) return;
    const { count, vectors, sky } = this.lighting;
    for (const name of VECTORS) buffer.updateFloatArray(name, vectors[name]);
    for (const name of SKY) buffer.updateFloat3(name, sky[name][0], sky[name][1], sky[name][2]);
    buffer.updateFloat("levelCount", count);
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== "fragment") return null;
    return { CUSTOM_FRAGMENT_DEFINITIONS: DEFINITIONS, CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: SHADE };
  }
}

export const setLevelLights = (scenes: Iterable<Scene>, enabled: boolean): void => {
  state.levelLightsEnabled = enabled;
  for (const scene of scenes) {
    for (const material of scene.materials) material.pluginManager?.getPlugin<LevelLightPlugin>(PLUGIN_NAME)?.markAllDefinesAsDirty();
  }
};
