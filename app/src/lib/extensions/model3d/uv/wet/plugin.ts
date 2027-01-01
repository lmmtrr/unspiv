import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import type { Material } from "@babylonjs/core/Materials/material";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import type { Scene } from "@babylonjs/core/scene";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture";
import { Constants } from "@babylonjs/core/Engines/constants";
import { state } from "../state";
import { bindKeyLight, keyLightGlsl } from "../key_light";
import { RAIN_BUCKETS, RAIN_CELL, RAIN_ENTITIES, RAIN_HEIGHT, RAIN_REACH, RAIN_REFS, RAIN_WIDTH, createRainClock, RainSimulation, type DownOf } from "./rain";
import type { Rgb, WetSettings } from "./settings";
import { findShower, SHOWER_WETNESS, showerOf, WATER_KIND } from "./shower";

export const WET_CLING_KIND = "wetCling";

const PLUGIN_NAME = "ModelWet";
const SKIN_STRENGTH = 0.75;
const SURFACE_MIN = 0.5;
const GLOSS_WETNESS = 1;
const GLOSS_LOOK = 0.99;
const SKIN_F0 = "0.04";
const SKIN_ROUGHNESS = "0.7";
const WET_ROUGHNESS = "0.05";
const FULL_MOISTURE = "0.4";
const DAMP_LOOK = "0.95";
const KEY_GAIN = "1.3";
const KEY_LIFT = 0.15;
const TOP_GAIN = "0.6";
const ENV_GAIN = "0.6";
export const METAL_BEADS = 0.5;
export type SurfaceAt = (u: number, v: number) => number;
export interface SurfaceMask {
  texture: BaseTexture;
  channel: number;
  at: SurfaceAt;
}
const VECTORS = ["dropTiling", "dropShape", "trailShape", "ink", "film"] as const;
const uniformOf = (name: string): string => `wet${name[0].toUpperCase()}${name.slice(1)}`;
const UNIFORMS = [...VECTORS.map(uniformOf), "wetState", "wetSkin", "wetMaskChannel", "wetMetalChannel", "wetLightAt", "wetLightAxis"];

const VERTEX_DEFINITIONS = `
#ifdef MODEL_WET
varying vec3 vWetPos;
varying vec3 vWetNorm;
varying vec3 vWetTan;
varying vec3 vWetBit;
#endif
#ifdef MODEL_WET_SKIN
attribute float ${WET_CLING_KIND};
varying float vWetCling;
#endif
#ifdef MODEL_WET_WATER
attribute vec2 ${WATER_KIND};
varying vec2 vWetWater;
#endif`;

const VERTEX_MAIN_END = `
#if defined(MODEL_WET) && defined(NORMAL)
vWetPos = position * wetState.z;
vec3 wetRestN = normalize(normalUpdated);
vWetNorm = wetRestN;
vec3 wetRestT = abs(wetRestN.y) > 0.999 ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), wetRestN));
vWetTan = normalize(mat3(finalWorld) * wetRestT);
vWetBit = normalize(mat3(finalWorld) * cross(wetRestT, wetRestN));
#endif
#ifdef MODEL_WET_SKIN
vWetCling = ${WET_CLING_KIND};
#endif
#ifdef MODEL_WET_WATER
vWetWater = ${WATER_KIND};
#endif`;

const DEFINITIONS = `
#ifdef MODEL_WET
uniform highp sampler2D wetRainSampler;
#ifdef MODEL_WET_MASK
uniform sampler2D wetMaskSampler;
#endif
#ifdef MODEL_WET_METAL
uniform sampler2D wetMetalSampler;
#endif
varying vec3 vWetPos;
varying vec3 vWetNorm;
varying vec3 vWetTan;
varying vec3 vWetBit;
#ifdef MODEL_WET_SKIN
varying float vWetCling;
#endif
#ifdef MODEL_WET_WATER
varying vec2 vWetWater;
#endif
float wetHere = 0.0;
float wetHash13(vec3 p) {
p = fract(p * vec3(0.1031, 0.1030, 0.0973));
p += dot(p, p.zyx + 33.33);
return fract((p.x + p.y) * p.z);
}
vec3 wetHash33(vec3 p) {
p = fract(p * vec3(0.1031, 0.1030, 0.0973));
p += dot(p, p.yxz + 33.33);
return fract((p.xxy + p.yxx) * p.zyx);
}
float wetNoise(vec3 p) {
vec3 i = floor(p);
vec3 f = fract(p);
f = f * f * (3.0 - 2.0 * f);
return mix(
mix(mix(wetHash13(i), wetHash13(i + vec3(1.0, 0.0, 0.0)), f.x), mix(wetHash13(i + vec3(0.0, 1.0, 0.0)), wetHash13(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
mix(mix(wetHash13(i + vec3(0.0, 0.0, 1.0)), wetHash13(i + vec3(1.0, 0.0, 1.0)), f.x), mix(wetHash13(i + vec3(0.0, 1.0, 1.0)), wetHash13(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
f.z);
}
float wetLevel(float cover, float spread) {
float c = clamp(cover, 0.002, 0.998);
return 0.5 + 0.5875 * spread * log((1.0 - c) / c);
}
vec3 wetRain(vec3 p, vec3 n, vec3 t, vec3 b, float pix, float coarse, out vec3 film) {
vec3 flat0 = p;
p += (vec3(wetNoise(p * 520.0), wetNoise(p * 520.0 + 31.0), wetNoise(p * 520.0 + 67.0)) - 0.5) * 0.0005;
vec3 wide = p + (vec3(wetNoise(p * 150.0), 0.5, wetNoise(p * 150.0 + 31.0)) - 0.5) * 0.0024;
highp ivec3 cell = ivec3(floor(flat0 / ${RAIN_CELL}));
highp int bucket = ((cell.x * 73856093) ^ (cell.y * 19349663) ^ (cell.z * 83492791)) & (${RAIN_BUCKETS} - 1);
highp int head = bucket / 2;
vec4 pair = texelFetch(wetRainSampler, ivec2(head % ${RAIN_WIDTH}, head / ${RAIN_WIDTH}), 0);
vec2 span = (bucket & 1) == 0 ? pair.xy : pair.zw;
highp int first = int(span.x);
int total = min(int(span.y), 96);
float field = 0.0;
vec3 lean = vec3(0.0);
float weight = 0.0;
float joined = 0.0;
vec3 across = vec3(0.0);
for (int k = 0; k < total; k++) {
highp int ref = first + k;
highp int refAt = ${RAIN_REFS} + ref / 4;
highp int at = ${RAIN_ENTITIES} + int(texelFetch(wetRainSampler, ivec2(refAt % ${RAIN_WIDTH}, refAt / ${RAIN_WIDTH}), 0)[ref % 4]) * 2;
vec4 drop = texelFetch(wetRainSampler, ivec2(at % ${RAIN_WIDTH}, at / ${RAIN_WIDTH}), 0);
vec4 other = texelFetch(wetRainSampler, ivec2(at % ${RAIN_WIDTH} + 1, at / ${RAIN_WIDTH}), 0);
float size = max(drop.w, 1e-6);
if (other.w > 0.5) {
vec3 run = other.xyz - drop.xyz;
vec3 d = wide - drop.xyz;
d -= run * clamp(dot(d, run) / max(dot(run, run), 1e-12), 0.0, 1.0);
d -= n * dot(d, n) * 0.7;
float q = 1.0 - length(d) / size;
if (q <= -0.2) continue;
float w = (exp(9.0 * q) - 0.1653) * smoothstep(0.3, 1.0, size / pix);
joined += w;
across += d / size * w;
continue;
}
vec3 d = p - drop.xyz;
d -= n * dot(d, n) * 0.6;
float along = dot(d, other.xyz);
d -= other.xyz * along * (along < 0.0 ? 0.42 : 0.2);
float reach = size * ${RAIN_REACH.toFixed(3)};
float left = 1.0 - dot(d, d) / (reach * reach);
if (left <= 0.0) continue;
float seen = smoothstep(0.35, 1.1, size / pix);
if (coarse > 0.0) seen *= smoothstep(0.0011, 0.0019, size);
field += left * left * seen;
lean += d / size * left * 1.8 * seen;
weight += left * seen;
}
across /= max(joined, 1e-5);
film = vec3(dot(across, t), dot(across, b), log(max(joined, 0.0) + 0.1653) / 9.0);
float soft = clamp(pix * 260.0, 0.05, 0.25);
float cover = smoothstep(0.309 - soft, 0.309 + soft, field);
lean /= max(1.0, weight * 1.15);
vec2 tilt = vec2(dot(lean, t), dot(lean, b));
tilt /= max(1.0, length(tilt));
return vec3(tilt, cover);
}
vec3 wetDropLayer(vec3 p, vec3 n, vec3 t, vec3 b, float clock, float freq, float density, float seed, float pix) {
float visible = smoothstep(0.8, 2.0, wetDropShape.y / (freq * pix));
if (visible <= 0.0) return vec3(0.0);
vec3 scale = vec3(freq, freq * 0.78, freq);
vec3 g = p * scale + seed * vec3(17.13, 31.7, 11.3);
vec3 base = floor(g - 0.5);
vec3 best = vec3(0.0);
for (int i = 0; i < 8; i++) {
float fi = float(i);
vec3 c = base + vec3(mod(fi, 2.0), mod(floor(fi * 0.5), 2.0), floor(fi * 0.25));
vec3 h = wetHash33(c + seed * vec3(53.71, 97.37, 29.53) + 0.317);
float room = mix(1.0, density, wetHere);
if (h.x < room) continue;
vec3 h2 = wetHash33(c + seed * 19.19 + vec3(113.7, 271.1, 341.9));
float phase = fract(clock * 0.03 * (0.5 + h2.x) + h.z);
float life = smoothstep(0.0, 0.12, phase) * (1.0 - smoothstep(0.84, 1.0, phase)) * smoothstep(0.0, 0.05, h.x - room);
if (life < 0.04) continue;
vec3 jitter = (vec3(h.y, h.z, h2.y) - 0.5) * 0.54;
vec3 d = (g - (c + 0.5 + jitter)) / scale;
float dn = abs(dot(d, n)) * freq;
if (dn >= 0.45) continue;
float slice = sqrt(max(0.0, 1.0 - dn * dn / 0.2025));
float rx = mix(wetDropShape.x, wetDropShape.y, h2.z * h2.z) / freq * sqrt(life) * (0.6 + 0.4 * slice);
float ry = rx * mix(1.25, 1.95, h.y);
float lean = (h2.x - 0.5) * 0.5;
vec2 local = vec2(dot(d, t), dot(d, b));
local = vec2(local.x * cos(lean) - local.y * sin(lean), local.x * sin(lean) + local.y * cos(lean));
float qy = local.y / ry;
float qx = local.x / (rx * (1.0 + 0.16 * clamp(qy, -1.0, 1.0)));
float cover = 1.0 - smoothstep(0.88, 1.0, length(vec2(qx, qy)));
if (cover > best.z) best = vec3(qx, qy, cover);
}
return vec3(best.xy, best.z * visible);
}
float wetBox(float x, float center, float reach, float blur) {
return smoothstep(-blur, blur, reach - abs(x - center));
}
float wetMirror(vec3 n, vec3 side, vec3 v, float blur) {
float x = dot(n, side);
float y = dot(n, normalize(vec3(0.0, 1.0, 0.0) - v * v.y + vec3(0.0, 1e-4, 0.0)));
float tall = smoothstep(-0.75, -0.35, y) * smoothstep(0.85, 0.55, y);
float window = wetBox(x, 0.77, 0.085, blur) * 0.105;
float pane = wetBox(x, 0.58, 0.022, blur) * 0.03;
float lamp = wetBox(x, 0.24, 0.026, blur) * 0.035;
float rim = wetBox(x, -0.80, 0.05, blur) * 0.05;
return (window + pane + lamp + rim) * tall;
}
float wetHighlight(vec3 n, vec3 v, vec3 l, float rough) {
vec3 h = normalize(l + v);
float nl = max(dot(n, l), 0.0);
float nv = clamp(dot(n, v) + 1e-5, 0.0, 1.0);
vec3 gap = h - n;
float nh = max(1.0 - 0.5 * (dot(gap, gap) - 0.75 * gap.y * gap.y), 0.0);
float a = rough * rough;
float d = a / (nh * nh * (a * a - 1.0) + 1.0);
float vis = min(0.5 / max(nl * (nv * (1.0 - a) + a) + nv * (nl * (1.0 - a) + a), 1e-4), 1.0);
float grazing = pow(1.0 - max(dot(v, h), 0.0), 5.0);
return min(min(d * d, 2048.0) * vis, 10.0) * mix(${SKIN_F0}, 1.0, grazing) * nl;
}
float wetSurroundings(vec3 n, vec3 v, float rough) {
vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
float k = min(r.x * r.x, exp2(-9.28 * max(dot(n, v), 0.0))) * r.x + r.y;
return ${SKIN_F0} * (r.z - 1.04 * k) + 1.04 * k + r.w;
}
float wetLuma(vec3 c) {
return dot(c, vec3(0.2126, 0.7152, 0.0722));
}
#endif`;

const SHADE = `
#if defined(MODEL_WET) && defined(NORMAL)
{
bool wetGlossOnly = wetState.x >= ${GLOSS_WETNESS.toFixed(1)};
float wetAmount = wetGlossOnly ? ${GLOSS_LOOK.toFixed(2)} : 0.0;
float wetStream = 0.0;
#ifdef MODEL_WET_WATER
if (!wetGlossOnly) {
wetAmount = clamp(vWetWater.x, 0.0, 1.0) * ${DAMP_LOOK};
wetStream = clamp(vWetWater.y, 0.0, 1.0);
}
#endif
wetHere = wetAmount;
if (wetAmount > 0.0) {
float wetClock = wetState.y;
vec4 wetInkAt = wetInk;
vec4 wetFilmAt = wetFilm;
float wetPattern = clamp(wetTrailShape.z, 0.0, 1.0);
#ifdef MODEL_WET_MASK
float wetMask = smoothstep(0.35, 0.65, dot(texture2D(wetMaskSampler, vDiffuseUV), wetMaskChannel));
wetInkAt *= 1.0 - wetMask;
wetFilmAt.w = mix(wetFilmAt.w, 1.0, wetMask);
wetPattern = mix(wetPattern, 1.0, wetMask);
float wetSkinShare = wetPattern;
#else
float wetSkinShare = mix(wetPattern, step(0.001, wetPattern), wetState.w);
#endif
#ifdef UNREAL_METAL
float wetNonMetal = 1.0 - smoothstep(0.15, 0.45, clamp(unrealSurface.r, 0.0, 1.0));
float wetAbsorb = wetInkAt.z * wetNonMetal * smoothstep(0.22, 0.72, clamp(unrealSurface.g, 0.0, 1.0));
#elif defined(MODEL_WET_METAL)
float wetMetal = smoothstep(0.42, 0.62, dot(texture2D(wetMetalSampler, vDiffuseUV), wetMetalChannel));
#ifdef MODEL_WET_MASK
wetMetal *= 1.0 - wetMask;
#endif
float wetNonMetal = 1.0 - wetMetal;
float wetAbsorb = wetInkAt.z * wetNonMetal;
#else
float wetNonMetal = 1.0;
float wetAbsorb = wetInkAt.z;
#endif
vec3 wetP = vWetPos;
vec3 wetN0 = normalize(vWetNorm);
vec3 wetT0 = abs(wetN0.y) > 0.999 ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), wetN0));
vec3 wetB0 = cross(wetT0, wetN0);
float wetPix = max(length(fwidth(wetP)), 1e-6);
float wetDetail = 1.0 - smoothstep(0.0012, 0.005, wetPix);
vec3 wetMist = wetGlossOnly ? vec3(0.0) : wetDropLayer(wetP, wetN0, wetT0, wetB0, wetClock, wetDropTiling.x, wetDropShape.z, wetDropShape.w + 3.0, wetPix);
wetMist.z *= 0.55 * (1.0 - wetState.w * smoothstep(0.0, 0.3, wetPattern));
vec3 wetFlow = vec3(0.0, 0.0, -1.0);
vec3 wetDrop = vec3(0.0);
if (!wetGlossOnly && (wetPattern > 0.0 || wetTrailShape.w > 0.0)) wetDrop = wetRain(wetP, wetN0, wetT0, wetB0, wetPix, wetState.w * step(0.001, wetPattern), wetFlow);
#ifdef UNREAL_METAL
if (wetPattern <= 0.0) wetDrop.z *= smoothstep(0.42, 0.62, clamp(unrealSurface.r, 0.0, 1.0));
#else
float wetGate = wetPattern > 0.0 ? 1.0 : 0.0;
#ifdef MODEL_WET_MASK
wetGate = wetMask;
#endif
#ifdef MODEL_WET_METAL
wetGate = max(wetGate, wetMetal);
#endif
wetDrop.z *= wetGate;
#endif
float wetPour = smoothstep(0.45, 1.0, wetAmount) * wetPattern;
float wetDepth = wetFlow.z + wetPour * 0.03;
float wetSharp = clamp(wetPix * 220.0, 0.035, 0.3);
float wetFlowCover = smoothstep(-wetSharp, wetSharp, wetDepth) * smoothstep(0.0, 0.05, wetPattern);
float wetBrim = wetFlowCover * (1.0 - smoothstep(0.0, 0.2 + wetSharp, wetDepth));
wetDrop = wetDrop.z >= wetMist.z ? wetDrop : wetMist;
float wetDropCover = wetDrop.z;
float wetCover = max(wetDropCover, wetFlowCover);
vec3 wetColor = toLinearSpace(max(color.rgb, vec3(0.0)));
float wetBaseLit = wetLuma(wetColor);
float wetStainNoise = wetNoise(wetP * 3.5) * 0.65 + wetNoise(wetP * 12.0) * 0.35;
float wetThreshold = wetLevel(wetAmount, 0.137) - 0.09;
float wetStain = smoothstep(wetThreshold, wetThreshold + 0.18, wetStainNoise);
float wetStainFade = smoothstep(0.0, 0.3, wetAmount);
float wetSoakMask = wetStain * wetStainFade * wetAbsorb;
float wetDeep = wetAmount * wetNonMetal * (1.0 - wetAbsorb) * (1.0 - wetSkinShare);
wetColor *= mix(vec3(1.0), vec3(0.88, 0.82, 0.81), wetDeep);
float wetInkAmt = wetDropCover * wetInkAt.x;
wetColor *= 1.0 - clamp(wetSoakMask * wetInkAt.w, 0.0, 1.0);
wetColor *= 1.0 - clamp(wetInkAmt * wetNonMetal, 0.0, 0.8);
wetColor *= 1.0 - wetDropCover * wetFilmAt.y * wetNonMetal;
wetColor *= mix(vec3(1.0), vec3(1.0, 0.965, 0.96), wetFlowCover * (1.0 - wetDropCover) * wetPattern);
float wetSatMask = clamp(max(wetSoakMask, wetCover * wetStainFade), 0.0, 1.0) * wetNonMetal;
wetColor = max(mix(vec3(wetLuma(wetColor)), wetColor, mix(1.0, wetFilmAt.w, wetSatMask)), vec3(0.0));
#ifdef MODEL_WET_SKIN
vec3 wetCloth = toLinearSpace(max(baseColor.rgb, vec3(0.0)));
float wetClothLuma = wetLuma(wetCloth);
float wetClothPeak = max(wetCloth.r, max(wetCloth.g, wetCloth.b));
float wetClothSat = (wetClothPeak - min(wetCloth.r, min(wetCloth.g, wetCloth.b))) / max(wetClothPeak, 0.001);
vec3 wetFaceN = normalize(normalW);
float wetFacing = 0.35 + 0.65 * abs(dot(wetFaceN, viewDirectionW));
float wetSoak = wetAmount * (0.45 + 0.55 * wetAmount) * mix(0.88, 1.0, max(wetStain, wetCover));
float wetTrans = clamp(vWetCling, 0.0, 1.0) * wetNonMetal * smoothstep(0.16, 0.62, wetClothLuma) * (1.0 - 0.75 * smoothstep(0.35, 0.8, wetClothSat)) * wetFacing * wetSoak * wetSkin.w;
#ifdef MODEL_WET_MASK
wetTrans *= 1.0 - wetMask;
#endif
float wetLit = (wetBaseLit / max(wetClothLuma, 0.05)) * (1.0 - 0.15 * clamp(wetInkAmt, 0.0, 0.8));
vec3 wetSubSkin = wetSkin.rgb * vec3(0.94, 0.78, 0.73) * mix(vec3(1.0), wetCloth / max(wetClothLuma, 0.12), 0.35);
wetColor = mix(wetColor, wetSubSkin * mix(1.0, wetClothLuma, 0.3) * wetLit, clamp(wetTrans, 0.0, 0.82));
#endif
float wetBright = wetState.w * wetNonMetal * wetPattern * smoothstep(0.3, 0.75, wetBaseLit);
float wetToonSkin = wetState.w * wetNonMetal * smoothstep(0.0, 0.05, wetPattern);
wetColor *= mix(vec3(1.0), vec3(0.988, 0.962, 0.952), wetBright * wetFlowCover * (1.0 - wetDropCover));
wetColor *= mix(vec3(1.0), vec3(0.99, 0.955, 0.945), wetBright * wetDropCover);
vec3 wetV = viewDirectionW;
vec3 wetBase = normalize(normalW);
wetBase = dot(wetBase, wetV) < 0.0 ? -wetBase : wetBase;
vec3 wetT = normalize(vWetTan - wetBase * dot(wetBase, vWetTan) + vec3(1e-5, 0.0, 0.0));
vec3 wetB = normalize(vWetBit - wetBase * dot(wetBase, vWetBit) + vec3(0.0, -1e-5, 0.0));
vec3 wetSideRaw = cross(wetV, vec3(0.0, 1.0, 0.0));
vec3 wetSide = dot(wetSideRaw, wetSideRaw) > 1e-4 ? normalize(wetSideRaw) : vec3(-1.0, 0.0, 0.0);
float wetRipple = wetNoise(wetP * vec3(38.0, 6.0, 38.0)) - 0.5;
vec3 wetFilmN = normalize(wetBase + wetT * wetRipple * 0.22);
float wetGraze = 1.0 - clamp(dot(wetFilmN, wetV), 0.0, 1.0);
float wetLobe = smoothstep(-0.25, 0.95, dot(wetFilmN, wetSide));
float wetSheen = mix(0.13, 0.27, wetPattern) + 0.24 * wetLobe * wetLobe + 0.24 * wetGraze * wetGraze + wetRipple * 0.06;
float wetShow = smoothstep(0.0, 0.12, wetAmount) * mix(0.6, 1.0, wetAmount);
float wetBowl = smoothstep(-0.5, 0.95, wetDrop.y);
wetSheen = mix(wetSheen, wetSheen * 1.1 + 0.5 * wetBowl * wetBowl, wetDropCover);
wetSheen *= mix(1.0, mix(1.6, 0.85, wetFlowCover), wetPattern * (1.0 - wetDropCover));
float wetGain = mix(1.0, wetFilmAt.x, wetAbsorb) * mix(wetAmount, 0.62 * smoothstep(0.0, 0.62, wetAmount), wetPattern);
wetGain *= 1.0 - wetState.w * 0.7 * (1.0 - wetNonMetal);
wetGain *= 1.0 - wetToonSkin;
vec3 wetVeil = mix(vec3(wetLuma(wetColor)), wetColor, mix(0.5, 0.62, wetPattern)) * vec3(2.12, 2.10, 2.22);
wetColor = mix(wetColor, min(wetVeil, max(wetColor, vec3(0.66, 0.70, 0.72) * (1.0 - wetBright))), clamp(wetSheen * wetGain, 0.0, 0.85));
vec2 wetSwell = vec2(wetNoise(wetP * vec3(31.0, 11.0, 31.0) + 2.0), wetNoise(wetP * vec3(31.0, 11.0, 31.0) + 47.0)) - 0.5;
vec2 wetChop = vec2(wetNoise(wetP * vec3(88.0, 34.0, 88.0) + 5.0), wetNoise(wetP * vec3(88.0, 34.0, 88.0) + 71.0)) - 0.5;
vec2 wetTilt = (wetSwell * 0.24 + wetChop * 0.04 * wetDetail) * (1.0 - wetToonSkin * (1.0 - 0.7 * wetStream));
wetTilt = mix(wetTilt * mix(0.8, 1.0, wetFlowCover) + clamp(wetFlow.xy, -1.0, 1.0) * wetBrim * 0.5, wetDrop.xy * 0.42, wetDropCover);
vec3 wetGlossN = normalize(wetBase + wetT * wetTilt.x + wetB * wetTilt.y);
float wetBroken = smoothstep(0.57, 0.61, wetNoise(wetP * vec3(105.0, 13.0, 105.0) + 14.0) * 0.8 + wetNoise(wetP * vec3(260.0, 60.0, 260.0) + 27.0) * 0.2);
wetBroken = mix(0.5, wetBroken, smoothstep(0.0, 0.05, wetPattern));
float wetBlur = mix(mix(0.11, 0.03, wetBroken), 0.03, wetDropCover) + fwidth(dot(wetGlossN, wetSide)) * 0.7;
float wetGloss = wetMirror(wetGlossN, wetSide, wetV, wetBlur) * mix(mix(1.8, 0.5, wetFlowCover), 1.05, wetDropCover) * mix(0.3, 1.0, wetBroken);
float wetFresnel = 0.02 + 0.98 * pow(1.0 - clamp(dot(wetGlossN, wetV), 0.0, 1.0), 5.0);
wetGloss += wetFresnel * 0.12 * smoothstep(-0.6, 0.5, wetGlossN.y);
wetColor += vec3(0.95, 0.98, 1.0) * wetGloss * (1.0 - wetToonSkin) * mix(0.16, 1.0, smoothstep(0.01, 0.2, wetBaseLit)) * mix(1.0, 0.3 + 0.6 * wetStream, wetAbsorb) * wetShow;
if (wetToonSkin > 0.0) {
float wetDry = ${SKIN_ROUGHNESS};
#if defined(UNITY_TOON_RMO) && defined(DIFFUSE)
wetDry = texture2D(toonRmoSampler, vDiffuseUV).r;
#endif
float wetFull = smoothstep(0.0, 0.6, wetAmount);
float wetRough = mix(wetDry, ${WET_ROUGHNESS}, ${FULL_MOISTURE} * wetFull);
wetRough = max(wetRough - 0.25 * wetDropCover - 0.1 * wetStream, ${WET_ROUGHNESS});
float wetOpen = 1.0;
#ifdef UNITY_TOON_SHADOW_MAP
wetOpen = mix(0.2, 1.0, toonShadowLit);
#endif
vec3 wetTop = normalize(wetV * 0.35 + vec3(0.0, 1.0, 0.0) + wetSide * 0.25);
${keyLightGlsl("wetLight", "wetLightAt", "wetLightAxis", "wetGlossN")}
vec3 wetShine = vec3(0.84, 1.03, 1.24) * wetHighlight(wetGlossN, wetV, wetLight, wetRough) * wetOpen * ${KEY_GAIN};
wetShine += vec3(1.0, 0.93, 0.82) * wetHighlight(wetGlossN, wetV, wetTop, wetRough) * ${TOP_GAIN};
wetShine += vec3(0.95, 0.97, 1.0) * wetSurroundings(wetGlossN, wetV, wetRough) * mix(0.3, 1.0, smoothstep(-0.6, 0.6, reflect(-wetV, wetGlossN).y)) * ${ENV_GAIN};
wetShine = min(wetShine * wetToonSkin * wetSkinShare * wetSkinShare * wetFull, vec3(1.0));
wetColor += wetShine * max(vec3(1.0) - wetColor, vec3(0.0));
}
vec3 wetKey = normalize(wetSide * 0.45 + vec3(0.0, 0.42, 0.0) + wetV * 0.8);
float wetEdge = dot(wetT * wetDrop.x + wetB * wetDrop.y, wetKey) * smoothstep(0.35, 1.0, length(wetDrop.xy)) * wetDropCover;
float wetBrimSide = dot(wetT * wetFlow.x + wetB * wetFlow.y, wetKey) * wetBrim * (1.0 - wetDropCover);
float wetGlint = smoothstep(0.5, 0.75, wetNoise(wetP * vec3(60.0, 24.0, 60.0) + 3.0));
wetColor *= 1.0 - 0.07 * clamp(wetBrimSide, 0.0, 1.0) * wetShow;
wetColor += vec3(1.0, 0.98, 0.96) * clamp(-wetBrimSide, 0.0, 1.0) * mix(0.03, 0.42, wetGlint) * mix(1.0, 0.4, wetAbsorb) * wetShow;
wetColor *= 1.0 - mix(vec3(0.08), vec3(0.05, 0.17, 0.2), wetBright) * clamp(wetEdge, 0.0, 1.0) * wetShow;
float wetLipLight = clamp(-wetEdge, 0.0, 1.0);
vec2 wetPinAt = wetDrop.xy - vec2(0.12, 0.66);
float wetPin = exp(-dot(wetPinAt * vec2(1.0, 1.7), wetPinAt * vec2(1.0, 1.7)) * 26.0) * wetDropCover;
wetColor += vec3(1.0, 0.97, 0.95) * (wetLipLight * 0.07 + wetPin * 0.42) * mix(1.0, 0.5, wetAbsorb) * wetShow;
color.rgb = toGammaSpace(wetColor);
}
}
#endif`;

const oneHot = (channel = -1): [number, number, number, number] => [0, 1, 2, 3].map((c) => (c === channel ? 1 : 0)) as [number, number, number, number];

const clockNow = (): number => state.wetClock ?? (performance.now() / 1000) % 3600;

export const downReader = (mesh: Mesh): ((bone: number, out: Float32Array) => number) => {
  let matrices: ArrayLike<number> | null = null;
  return (bone, out) => {
    const world = mesh.getWorldMatrix().m;
    let x = -world[1];
    let y = -world[5];
    let z = -world[9];
    matrices = mesh.skeleton?.getTransformMatrices(mesh) ?? null;
    const at = bone * 16;
    if (matrices && at + 10 < matrices.length) {
      const m = matrices;
      [x, y, z] = [m[at] * x + m[at + 1] * y + m[at + 2] * z, m[at + 4] * x + m[at + 5] * y + m[at + 6] * z, m[at + 8] * x + m[at + 9] * y + m[at + 10] * z];
    }
    const length = Math.hypot(x, y, z);
    out[0] = length > 1e-9 ? x / length : 0;
    out[1] = length > 1e-9 ? y / length : -1;
    out[2] = length > 1e-9 ? z / length : 0;
    return length;
  };
};

const SCALE_SAMPLES = 33;
const SCALE_TOLERANCE = 0.05;

export const restScale = (mesh: Mesh, skinIndices: ArrayLike<number> | null): number => {
  const lengthOf = downReader(mesh);
  const out = new Float32Array(3);
  const count = skinIndices ? skinIndices.length / 4 : 0;
  const lengths = Array.from({ length: SCALE_SAMPLES }, (_, i) => lengthOf(count > 0 ? skinIndices![Math.floor((i * count) / SCALE_SAMPLES) * 4] : 0, out)).sort((a, b) => a - b);
  const scale = lengths[SCALE_SAMPLES >> 1];
  return !(scale > 1e-6) || Math.abs(scale - 1) < SCALE_TOLERANCE ? 1 : scale;
};

export interface WetSurface {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array | null;
  indices: Uint32Array;
  skinIndices: ArrayLike<number> | null;
  sections: Array<{ material_index: number; first_index: number; index_count: number }>;
}

const rainOf = new WeakMap<AbstractMesh, RainTexture>();

export const surfaceTriangles = (uvs: Float32Array, surfaceAt: SurfaceAt) => (a: number, b: number, c: number): boolean => {
  const u = (uvs[a * 2] + uvs[b * 2] + uvs[c * 2]) / 3;
  const v = (uvs[a * 2 + 1] + uvs[b * 2 + 1] + uvs[c * 2 + 1]) / 3;
  if (surfaceAt(u, v) >= SURFACE_MIN) return true;
  return [a, b, c].some((i) => surfaceAt(u + (uvs[i * 2] - u) * 0.8, v + (uvs[i * 2 + 1] - v) * 0.8) >= SURFACE_MIN);
};

export class RainTexture {
  texture: RawTexture;
  scale = 1;
  simulation: RainSimulation | null = null;
  private readonly downOf: DownOf;
  private readonly observer;
  private readonly elapsed = createRainClock();
  private measured = false;
  private showerVersion = -1;

  constructor(
    private readonly mesh: Mesh,
    private readonly read: () => WetSurface,
    private readonly plugins: Array<WetPlugin | null>,
    private readonly scene: Scene,
  ) {
    this.texture = this.createTexture(new Float32Array(4), 1, 1);
    this.downOf = downReader(mesh);
    this.observer = scene.onBeforeRenderObservable.add(() => this.update());
  }

  private createTexture(pixels: Float32Array, width: number, height: number): RawTexture {
    return RawTexture.CreateRGBATexture(pixels, width, height, this.scene, false, false, Constants.TEXTURE_NEAREST_SAMPLINGMODE, Constants.TEXTURETYPE_FLOAT);
  }

  private update(): void {
    const passed = this.elapsed(performance.now() / 1000, state.wetClock);
    if (!this.mesh.isEnabled() || !this.mesh.isVisible) return;
    if (state.wetness >= GLOSS_WETNESS) {
      if (!this.measured) this.measure(this.read().skinIndices);
      return;
    }
    if (state.wetness > 0 || this.simulation) this.advance(passed);
  }

  private measure(skinIndices: ArrayLike<number> | null): void {
    this.scale = restScale(this.mesh, skinIndices);
    this.measured = true;
  }

  advance(seconds: number): void {
    if (!this.simulation) {
      const { positions, normals, uvs, indices, skinIndices, sections: parts } = this.read();
      if (!this.measured) this.measure(skinIndices);
      const sections = parts.flatMap((s) => {
        const range = { first: s.first_index, count: s.index_count };
        const plugin = this.plugins[s.material_index];
        if (!plugin) return [];
        if (plugin.pattern > 0) return [{ ...range, weight: plugin.pattern }];
        if (!uvs) return [];
        const skin = plugin.skinMask ? surfaceTriangles(uvs, plugin.skinMask.at) : null;
        const metal = plugin.metalAt ? surfaceTriangles(uvs, plugin.metalAt) : null;
        return [
          ...(skin ? [{ ...range, weight: 1, keep: skin }] : []),
          ...(metal ? [{ ...range, weight: plugin.beads, keep: skin ? (a: number, b: number, c: number) => metal(a, b, c) && !skin(a, b, c) : metal, beads: true }] : []),
        ];
      });
      this.simulation = new RainSimulation({ positions: this.scale === 1 ? positions : positions.map((v) => v * this.scale), normals, indices, skinIndices, sections });
      this.texture.dispose();
      this.texture = this.createTexture(this.simulation.data, RAIN_WIDTH, RAIN_HEIGHT);
    }
    const shower = findShower(this.scene);
    if (shower && shower.version !== this.showerVersion) {
      const field = shower.fieldOf(this.mesh);
      if (field) this.simulation.setWater((vertex) => (field.nodeOf[vertex] < 0 ? 0 : field.water[field.nodeOf[vertex]]));
      this.showerVersion = shower.version;
    }
    if (this.simulation.advance(seconds, state.wetness, this.downOf)) this.texture.update(this.simulation.data);
  }

  dispose(): void {
    this.scene.onBeforeRenderObservable.remove(this.observer);
    this.texture.dispose();
  }
}

const wetPlugins = (material: Material | null): Array<WetPlugin | null> =>
  ((material as MultiMaterial | null)?.subMaterials ?? [material]).map((m) => m?.pluginManager?.getPlugin<WetPlugin>(PLUGIN_NAME) ?? null);

export const createRain = (mesh: Mesh, read: () => WetSurface, scene: Scene): RainTexture | null => {
  const plugins = wetPlugins(mesh.material);
  if (!plugins.some((plugin) => plugin)) return null;
  showerOf(scene, () => setWetness(scene, 0)).add(mesh, () => {
    const { positions, normals, indices, sections } = read();
    return {
      positions,
      normals,
      indices,
      sections: sections.flatMap((s) => {
        const plugin = plugins[s.material_index];
        return plugin ? [{ first: s.first_index, count: s.index_count, absorb: plugin.absorb, porous: plugin.porous }] : [];
      }),
    };
  });
  if (!plugins.some((plugin) => plugin && plugin.rainWeight > 0)) return null;
  const rain = new RainTexture(mesh, read, plugins, scene);
  rainOf.set(mesh, rain);
  return rain;
};

export interface WetOptions {
  skin?: Rgb | null;
  metalAt?: SurfaceAt | null;
  metalMask?: SurfaceMask | null;
  skinMask?: SurfaceMask | null;
  skinnedOnly?: boolean;
  toon?: boolean;
}

export class WetPlugin extends MaterialPluginBase {
  private readonly settings: WetSettings;
  private skin: Rgb | null;
  readonly metalAt: SurfaceAt | null;
  readonly metalMask: SurfaceMask | null;
  readonly skinMask: SurfaceMask | null;
  readonly skinnedOnly: boolean;
  readonly toon: boolean;

  constructor(material: Material, settings: WetSettings, { skin = null, metalMask = null, metalAt = metalMask?.at ?? null, skinMask = null, skinnedOnly = false, toon = false }: WetOptions = {}) {
    super(
      material,
      PLUGIN_NAME,
      220,
      { MODEL_WET: false, MODEL_WET_SKIN: false, MODEL_WET_MASK: false, MODEL_WET_METAL: false, MODEL_WET_WATER: false },
      false,
    );
    this.settings = settings;
    this.skin = skin;
    this.metalAt = metalAt;
    this.metalMask = metalMask;
    this.skinMask = skinMask;
    this.skinnedOnly = skinnedOnly;
    this.toon = toon;
    this.registerForExtraEvents = true;
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  setSkin(skin: Rgb | null): void {
    const toggled = (this.skin !== null) !== (skin !== null);
    this.skin = skin;
    if (toggled) this.markAllDefinesAsDirty();
  }

  override getClassName(): string {
    return "WetPlugin";
  }

  private applies(mesh: AbstractMesh): boolean {
    return !this.skinnedOnly || (mesh.skeleton !== null && state.wetness > 0);
  }

  override prepareDefinesBeforeAttributes(defines: MaterialDefines, _scene: Scene, mesh: AbstractMesh): void {
    if (this.applies(mesh)) defines._needNormals = true;
  }

  override prepareDefines(defines: MaterialDefines, _scene: Scene, mesh: AbstractMesh): void {
    defines.MODEL_WET = !!defines.DIFFUSE && this.applies(mesh);
    defines.MODEL_WET_WATER = !!defines.MODEL_WET && mesh.isVerticesDataPresent(WATER_KIND);
    defines.MODEL_WET_METAL = !!defines.MODEL_WET && this.metalMask !== null;
    defines.MODEL_WET_MASK = !!defines.MODEL_WET && this.skinMask !== null;
    defines.MODEL_WET_SKIN = !!defines.MODEL_WET && this.skin !== null && mesh.isVerticesDataPresent(WET_CLING_KIND);
  }

  override getAttributes(attributes: string[], _scene: Scene, mesh: AbstractMesh): void {
    if (this.skin !== null && mesh.isVerticesDataPresent(WET_CLING_KIND)) attributes.push(WET_CLING_KIND);
    if (mesh.isVerticesDataPresent(WATER_KIND)) attributes.push(WATER_KIND);
  }

  get pattern(): number {
    return this.settings.trailShape[2];
  }

  get absorb(): number {
    return this.settings.ink[2];
  }

  get porous(): boolean {
    return this.absorb === 0 && this.pattern === 0;
  }

  get beads(): number {
    return this.settings.trailShape[3];
  }

  get rainWeight(): number {
    if (this.pattern > 0) return this.pattern;
    return this.skinMask ? 1 : this.metalAt ? this.beads : 0;
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("wetRainSampler", "wetMaskSampler", "wetMetalSampler");
  }

  override getUniforms() {
    return {
      ubo: UNIFORMS.map((name) => ({ name, size: 4, type: "vec4" })),
      vertex: "#ifdef MODEL_WET\nuniform vec4 wetState;\n#endif",
      fragment: `#ifdef MODEL_WET\n${UNIFORMS.map((name) => `uniform vec4 ${name};`).join("\n")}\n#endif`,
    };
  }

  override bindForSubMesh(buffer: UniformBuffer, scene: Scene): void {
    bindKeyLight(buffer, scene.activeCamera, "wetLightAt", "wetLightAxis", KEY_LIFT);
    for (const name of VECTORS) buffer.updateFloat4(uniformOf(name), ...this.settings[name]);
    buffer.updateFloat4("wetSkin", ...(this.skin ?? [0, 0, 0]), this.skin ? SKIN_STRENGTH : 0);
    buffer.updateFloat4("wetMaskChannel", ...oneHot(this.skinMask?.channel));
    buffer.updateFloat4("wetMetalChannel", ...oneHot(this.metalMask?.channel));
  }

  override hardBindForSubMesh(buffer: UniformBuffer, _scene: Scene, _engine: AbstractEngine, subMesh: SubMesh): void {
    const rain = this.rainWeight > 0 ? rainOf.get(subMesh.getMesh()) : undefined;
    buffer.updateFloat4("wetState", state.wetness, clockNow(), rain?.scale ?? 1, this.toon ? 1 : 0);
    if (rain) buffer.setTexture("wetRainSampler", rain.texture);
    if (this.skinMask) buffer.setTexture("wetMaskSampler", this.skinMask.texture);
    if (this.metalMask) buffer.setTexture("wetMetalSampler", this.metalMask.texture);
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType === "vertex") {
      return { CUSTOM_VERTEX_DEFINITIONS: VERTEX_DEFINITIONS, CUSTOM_VERTEX_MAIN_END: VERTEX_MAIN_END };
    }
    if (shaderType !== "fragment") return null;
    return { CUSTOM_FRAGMENT_DEFINITIONS: DEFINITIONS, CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: SHADE };
  }
}

export const canGetWet = (scene: Scene): boolean =>
  scene.meshes.some((mesh) => wetPlugins(mesh.material).some((plugin) => plugin && (!plugin.skinnedOnly || mesh.skeleton !== null)));

export const setWetness = (scene: Scene | null, value: number): void => {
  const toggled = state.wetness > 0 !== value > 0;
  state.wetness = value;
  if (!toggled || !scene) return;
  for (const material of scene.materials) material.pluginManager?.getPlugin<WetPlugin>(PLUGIN_NAME)?.markAllDefinesAsDirty();
};

export const setShower = (scene: Scene | null, on: boolean): void => {
  state.showerOn = on;
  if (on && state.wetness <= 0) setWetness(scene, SHOWER_WETNESS);
};
