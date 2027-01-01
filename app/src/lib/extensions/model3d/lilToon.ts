import type { Material } from '@babylonjs/core/Materials/material';
import type { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import type { UnityOutline } from './uv/outline';
import { ToonPlugin, WHITE, toLinear, toonReader, toonSnippets, type ToonMode, type ToonShader, type ToonSource, type ToonTexture, type Vec4 } from './toonPlugin';
import { keyLightGlsl } from './uv/key_light';

export interface LilVariant {
  mode: ToonMode;
  outline: boolean;
  lite: boolean;
}

const SHADERS: Record<string, string> = {
  df12117ecd77c31469c224178886498e: 'lts',
  '85d6126cae43b6847aff4b13f4adb8ec': 'lts_cutout',
  '3b4aa19949601f046a20ca8bdaee929f': 'lts_cutout_o',
  '3b3957e6c393b114bab6f835b4ed8f5d': 'lts_cutout_oo',
  '00795bf598b44dc4e9bd363348e77085': 'lts_fakeshadow',
  '55706696b2bdb5d4d8541b89e17085c8': 'lts_fur',
  '544c75f56e9af8048b29a6ace5f52091': 'lts_fur_cutout',
  '54bc8b41278802d4a81b27fe402994e2': 'lts_fur_two',
  '33aad051c4a3a844a8f9330addb86a97': 'lts_furonly',
  '7ec9f85eb7ee04943adfe19c2ba5901f': 'lts_furonly_cutout',
  f8d9dfac6dbfaaf4c9c3aaf4bd8c955f: 'lts_furonly_two',
  a8d94439709469942bc7dcc9156ba110: 'lts_gem',
  efa77a80ca0344749b4f19fdd5891cbe: 'lts_o',
  b269573b9937b8340b3e9e191a3ba5a8: 'lts_onetrans',
  '7171688840c632447b22ec14e2bdef7e': 'lts_onetrans_o',
  fba17785d6b2c594ab6c0303c834da65: 'lts_oo',
  '94274b8ef5d3af842b9427384cba3a8f': 'lts_overlay',
  '33e950d038b8dfd4f824f3985c2abfb7': 'lts_overlay_one',
  dce3f3e248acc7b4daeda00daf616b4d: 'lts_ref',
  '3fb94a39b2685ee4d9817dcaf6542d99': 'lts_ref_blur',
  '3eef4aee6ba0de047b0d40409ea2891c': 'lts_tess',
  bbfffd5515b843c41a85067191cbf687: 'lts_tess_cutout',
  '5ba517885727277409feada18effa4a6': 'lts_tess_cutout_o',
  c6d605ee23b18fc46903f38c67db701f: 'lts_tess_o',
  '90f83c35b0769a748abba5d0880f36d5': 'lts_tess_onetrans',
  '67ed0252d63362a4ab23707a720508b7': 'lts_tess_onetrans_o',
  afa1a194f5a2fd243bda3a17bca1b36e: 'lts_tess_trans',
  '9b0c2630b12933248922527d4507cfa9': 'lts_tess_trans_o',
  '7e398ea50f9b70045b1774e05b46a39f': 'lts_tess_twotrans',
  '7e61dbad981ad4f43a03722155db1c6a': 'lts_tess_twotrans_o',
  '165365ab7100a044ca85fc8c33548a62': 'lts_trans',
  '3c79b10c7e0b2784aaa4c2f8dd17d55e': 'lts_trans_o',
  '0c762f24b85918a49812fc5690619178': 'lts_trans_oo',
  '6a77405f7dfdc1447af58854c7f43f39': 'lts_twotrans',
  '9cf054060007d784394b8b0bb703e441': 'lts_twotrans_o',
  '381af8ba8e1740a41b9768ccfb0416c2': 'ltsl',
  b957dce3d03ff5445ac989f8de643c7f: 'ltsl_cutout',
  '8cf5267d397b04846856f6d3d9561da0': 'ltsl_cutout_o',
  '583a88005abb81a4ebbce757b4851a0d': 'ltsl_o',
  '34c2907eba944ed45a43970e0c11bcfd': 'ltsl_onetrans',
  '701268c07d37f5441b25b2cb99fae4b3': 'ltsl_onetrans_o',
  d28e4b78ba8368e49a44f86c0291df58: 'ltsl_overlay',
  dc9ded9f9d6f16c4e92cbb8f4269ae31: 'ltsl_overlay_one',
  '0e3ece1bd59542743bccadb21f68318e': 'ltsl_trans',
  '1c12a37046f07ac4486881deaf0187ea': 'ltsl_trans_o',
  '82226adb1a0b8c4418f574cfdcf523da': 'ltsl_twotrans',
  '62df797f407281640a224388953448cc': 'ltsl_twotrans_o',
  '9294844b15dca184d914a632279b24e1': 'ltsmulti',
  '1e50f1bc4d1b0e34cbf16b82589f6407': 'ltsmulti_fur',
  '69f861c14129e724096c0955f8079012': 'ltsmulti_gem',
  '51b2dee0ab07bd84d8147601ff89e511': 'ltsmulti_o',
  d7af54cdd86902d41b8c240e06b93009: 'ltsmulti_ref',
};

const NAME_PARTS: Array<[RegExp, string]> = [
  [/fakeshadow/i, 'fakeshadow'],
  [/fur/i, 'fur'],
  [/gem/i, 'gem'],
  [/refraction/i, 'ref'],
  [/overlay/i, 'overlay'],
  [/cutout/i, 'cutout'],
  [/transparent/i, 'trans'],
  [/outlineonly/i, 'oo'],
  [/outline(?!only)/i, 'o'],
];

export function lilShaderAlias(name: string): string | null {
  const rest = /(?:^|\/)(?:\[[^\]]*\]\s*)?lilToon([^/]*)$/i.exec(name)?.[1];
  if (rest === undefined) return null;
  const family = /lite/i.test(rest) ? 'ltsl' : /multi/i.test(rest) ? 'ltsmulti' : 'lts';
  return [family, ...NAME_PARTS.filter(([part]) => part.test(rest)).map(([, alias]) => alias)].join('_');
}

export function lilQueue(shader: string, { mode }: LilVariant): number {
  const name = SHADERS[shader] ?? shader;
  if (name.includes('fakeshadow')) return 2505;
  if (/fur(?!_cutout)/.test(name)) return 3000;
  if (/gem|ref/.test(name)) return 2900;
  return { opaque: 2000, cutout: 2450, transparent: 2460 }[mode];
}

const MULTI_MODES: ToonMode[] = ['opaque', 'cutout', 'transparent', 'transparent', 'transparent', 'cutout', 'transparent'];

export function lilVariant(shader: string, floats: Record<string, number>): LilVariant | null {
  const name = SHADERS[shader] ?? shader;
  const known = /^lts(l|multi)?(_|$)/.test(name);
  if (!known && floats._lilToonVersion === undefined) return null;
  if (!known || name.startsWith('ltsmulti')) {
    const blended = floats._DstBlend === 10 ? 'transparent' : 'opaque';
    return { mode: MULTI_MODES[floats._TransparentMode] ?? blended, outline: /_o$/.test(name) || floats._UseOutline === 1, lite: false };
  }
  const mode = /cutout/.test(name) ? 'cutout' : /trans|overlay|fur|gem|ref|fakeshadow/.test(name) ? 'transparent' : 'opaque';
  return { mode, outline: /_oo?$/.test(name), lite: name.startsWith('ltsl') };
}

const TEXTURES = {
  Main: '_MainTex',
  AlphaMask: '_AlphaMask',
  Bump: '_BumpMap',
  Layer2: '_Main2ndTex',
  Layer2Mask: '_Main2ndBlendMask',
  Layer3: '_Main3rdTex',
  Layer3Mask: '_Main3rdBlendMask',
  Strength: '_ShadowStrengthMask',
  Border: '_ShadowBorderMask',
  Blur: '_ShadowBlurMask',
  Shade1: '_ShadowColorTex',
  Shade2: '_Shadow2ndColorTex',
  Shade3: '_Shadow3rdColorTex',
  Cap1: '_MatCapTex',
  Cap1Mask: '_MatCapBlendMask',
  Cap2: '_MatCap2ndTex',
  Cap2Mask: '_MatCap2ndBlendMask',
  Rim: '_RimColorTex',
  Glow1: '_EmissionMap',
  Glow1Mask: '_EmissionBlendMask',
  Glow2: '_Emission2ndMap',
  Glow2Mask: '_Emission2ndBlendMask',
  Smooth: '_SmoothnessTex',
  Metal: '_MetallicGlossMap',
  ShineTint: '_ReflectionColorTex',
} as const;

type Slot = keyof typeof TEXTURES;
const SLOTS = Object.keys(TEXTURES) as Slot[];
const UNTRANSFORMED = new Set<Slot>(['Strength', 'Border', 'Blur', 'Shade1', 'Shade2', 'Shade3']);
const FEATURES = { Bump: '_UseBumpMap', Layer2: '_UseMain2ndTex', Layer3: '_UseMain3rdTex', Shadow: '_UseShadow', Cap1: '_UseMatCap', Cap2: '_UseMatCap2nd', RimLight: '_UseRim', Glow1: '_UseEmission', Glow2: '_UseEmission2nd', Shine: '_UseReflection' } as const;
type Feature = keyof typeof FEATURES;
const OWNERS: Partial<Record<Slot, Feature>> = {
  Bump: 'Bump',
  Layer2: 'Layer2',
  Layer2Mask: 'Layer2',
  Layer3: 'Layer3',
  Layer3Mask: 'Layer3',
  Strength: 'Shadow',
  Border: 'Shadow',
  Blur: 'Shadow',
  Shade1: 'Shadow',
  Shade2: 'Shadow',
  Shade3: 'Shadow',
  Cap1: 'Cap1',
  Cap1Mask: 'Cap1',
  Cap2: 'Cap2',
  Cap2Mask: 'Cap2',
  Rim: 'RimLight',
  Glow1: 'Glow1',
  Glow1Mask: 'Glow1',
  Glow2: 'Glow2',
  Glow2Mask: 'Glow2',
  Smooth: 'Shine',
  Metal: 'Shine',
  ShineTint: 'Shine',
};

export function lilValues(source: ToonSource, lite: boolean): Record<string, Vec4> {
  const { f, raw, color, withW } = toonReader(source);
  const shade = (name: string, fallback: Vec4) => color(name, lite ? WHITE : fallback);
  const second = shade('_Shadow2ndColor', [0.68, 0.66, 0.79, 1]);
  const third = shade('_Shadow3rdColor', [0, 0, 0, 0]);
  const values: Record<string, Vec4> = {
    Color: color('_Color', WHITE),
    Hsvg: raw('_MainTexHSVG', [0, 1, 1, 1]),
    Alpha: [f('_AlphaMaskMode'), f('_AlphaMaskScale', 1), f('_AlphaMaskValue'), f('_Cutoff', 0.5)],
    Surface: [f('_BumpScale', 1), f('_FlipNormal'), f('_BackfaceForceShadow'), f('_ShadowStrength', 1)],
    Backface: color('_BackfaceColor', [0, 0, 0, 0]),
    Shadow1: [f('_ShadowBorder', 0.5), f('_ShadowBlur', 0.1), f('_ShadowNormalStrength', 1), f('_ShadowBorderRange', 0.08)],
    Shadow2: [f('_Shadow2ndBorder', 0.15), f('_Shadow2ndBlur', 0.1), f('_Shadow2ndNormalStrength', 1), lite ? 1 : second[3]],
    Shadow3: [f('_Shadow3rdBorder', 0.25), f('_Shadow3rdBlur', 0.1), f('_Shadow3rdNormalStrength', 1), lite ? 0 : third[3]],
    ShadowColor1: withW(shade('_ShadowColor', [0.82, 0.76, 0.85, 1]), f('_ShadowMainStrength')),
    ShadowColor2: withW(second, f('_ShadowPostAO')),
    ShadowColor3: withW(third, f('_ShadowMaskType')),
    ShadowEdge: color('_ShadowBorderColor', [1, 0.1, 0, 1]),
    ShadowAO: raw('_ShadowAOShift', [1, 0, 1, 0]),
    ShadowAO3: withW(raw('_ShadowAOShift2', [1, 0, 1, 0]), 0),
    ShadowFlat: [f('_ShadowFlatBorder', 1), f('_ShadowFlatBlur', 1), 0, 0],
    ShineTone: [f('_Smoothness', 1), toLinear(f('_Metallic')), toLinear(f('_Reflectance', 0.04)), f('_ReflectionBlendMode', 1)],
    ShineMix: [f('_ApplySpecular', 1), f('_SpecularToon', 1), f('_ApplyReflection'), f('_ReflectionApplyTransparency', 1)],
    ShineEdge: [f('_SpecularBorder', 0.5), f('_SpecularBlur'), f('_SpecularNormalStrength', 1), f('_ReflectionNormalStrength', 1)],
    ShineColor: color('_ReflectionColor', WHITE),
    ShineCube: f('_ReflectionCubeOverride') > 0.5 ? (source.textures?._ReflectionCubeTex ? color('_ReflectionCubeColor', [0, 0, 0, 1]) : [0, 0, 0, 1]) : WHITE,
    RimColor: color('_RimColor', [0.66, 0.5, 0.48, 1]),
    RimIndirect: color('_RimIndirColor', WHITE),
    RimShape: [f('_RimBorder', 0.5), f('_RimBlur', 0.65), f('_RimFresnelPower', 3.5), f('_RimShadowMask', 0.5)],
    RimMix: [f('_RimNormalStrength', 1), f('_RimMainStrength'), f('_RimBackfaceMask', 1), f('_RimDirStrength')],
    RimRange: [f('_RimDirRange'), f('_RimIndirRange'), f('_RimIndirBorder', 0.5), f('_RimIndirBlur', 0.1)],
  };
  const pairs: Array<[string, string, string]> = [
    ['2', 'Main2nd', '_Color2nd'],
    ['3', 'Main3rd', '_Color3rd'],
  ];
  for (const [i, name, tint] of pairs) {
    values[`LayerColor${i}`] = color(tint, WHITE);
    values[`LayerMix${i}`] = [f(`_${name}TexBlendMode`), f(`_${name}TexAngle`), f(`_${name}TexIsDecal`), 0];
  }
  for (const [i, name] of [['1', ''], ['2', '2nd']]) {
    values[`CapColor${i}`] = color(`_MatCap${name}Color`, WHITE);
    values[`CapBlend${i}`] = [f(`_MatCap${name}Blend`, 1), f(`_MatCap${name}BlendMode`, 1), f(`_MatCap${name}ShadowMask`), f(`_MatCap${name}MainStrength`)];
    values[`CapView${i}`] = [f(`_MatCap${name}NormalStrength`, 1), f(`_MatCap${name}Lod`), f(`_MatCap${name}ZRotCancel`, 1), f(`_MatCap${name}Perspective`, 1)];
    values[`CapMask${i}`] = [f(`_MatCap${name}BackfaceMask`), f(`_MatCap${name}ApplyTransparency`, 1), 0, 0];
    values[`GlowColor${i}`] = raw(`_Emission${name}Color`, WHITE);
    values[`GlowMix${i}`] = [f(`_Emission${name}Blend`, 1), f(`_Emission${name}MainStrength`), f(`_Emission${name}Map_UVMode`), 0];
  }
  return values;
}

function lilFeatures({ floats }: ToonSource): Feature[] {
  const isDecal = (name: Feature) => (name === 'Layer2' && floats._Main2ndTexIsDecal > 0.5) || (name === 'Layer3' && floats._Main3rdTexIsDecal > 0.5);
  return (Object.keys(FEATURES) as Feature[]).filter((name) => (floats[FEATURES[name]] ?? 0) > 0.5 && !isDecal(name));
}

function lilSlots(source: ToonSource, { mode, lite }: LilVariant): Slot[] {
  const features = lilFeatures(source);
  return SLOTS.filter((slot) => {
    if (slot === 'AlphaMask') return mode !== 'opaque' && source.floats._AlphaMaskMode > 0.5;
    const owner = OWNERS[slot];
    return !owner || (features.includes(owner) && !(lite && owner === 'Shine'));
  });
}

export function lilTextureNames(source: ToonSource, variant: LilVariant): string[] {
  return [...lilSlots(source, variant).map((slot) => TEXTURES[slot]), ...(variant.outline ? ['_OutlineTex', '_OutlineWidthMask'] : [])];
}

const FUNCTIONS = `
float lilToonRaw(float value, float border, float blur, float range) {
float low = toonSat(border - blur * 0.5 - range);
float high = toonSat(border + blur * 0.5);
return (value - low) / clamp(high - low + fwidth(value), 0.0001, 1.0);
}
float lilToon(float value, float border, float blur) { return toonSat(lilToonRaw(value, border, blur, 0.0)); }
vec3 lilBlend(vec3 base, vec3 layer, vec3 amount, float mode) {
vec3 blended = layer;
if (mode > 0.5) blended = base + layer;
if (mode > 1.5) blended = max(base + layer - base * layer, base);
if (mode > 2.5) blended = base * layer;
return mix(base, blended, amount);
}
vec3 lilTone(vec3 c, vec4 hsvg) {
c = pow(abs(c), vec3(hsvg.w));
vec4 p = c.b > c.g ? vec4(c.bg, -1.0, 2.0 / 3.0) : vec4(c.gb, 0.0, -1.0 / 3.0);
vec4 q = p.x > c.r ? vec4(p.xyw, c.r) : vec4(c.r, p.yzx);
float d = q.x - min(q.w, q.y);
vec3 hsv = vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1.0e-10)), d / (q.x + 1.0e-10), q.x);
hsv = vec3(hsv.x + hsvg.x, toonSat(hsv.y * hsvg.y), toonSat(hsv.z * hsvg.z));
return hsv.z - hsv.z * hsv.y + hsv.z * hsv.y * clamp(abs(fract(hsv.x + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
}
vec3 lilFresnel(vec3 head, vec3 edge, float facing) { return mix(head, edge, pow(1.0 - toonSat(facing), 5.0)); }
vec3 lilSurroundings(vec3 direction, float coarse) {
float spread = mix(0.1, 1.0, coarse);
return vec3(mix(0.2, 0.75, smoothstep(-spread, spread, direction.y)));
}
vec2 lilCapUV(vec3 n, vec3 view, vec4 params) {
vec3 facing = params.w > 0.5 ? view : lilCameraBack;
vec3 up = params.z > 0.5 ? vec3(0.0, 1.0, 0.0) : lilCameraUp;
up = normalize(up - facing * dot(facing, up));
return vec2(dot(cross(facing, up), n), dot(up, n));
}`;

const { sample, ifTexture } = toonSnippets<Slot>('lil', 'lilUV');

const layer = (i: '2' | '3') => `
#ifdef LIL_LAYER${i}
vec2 lilLayerUV${i} = lilRawUV - 0.5;
float lilAngle${i} = lilLayerMix${i}.y;
lilLayerUV${i} = vec2(lilLayerUV${i}.x * cos(lilAngle${i}) - lilLayerUV${i}.y * sin(lilAngle${i}), lilLayerUV${i}.x * sin(lilAngle${i}) + lilLayerUV${i}.y * cos(lilAngle${i})) + 0.5;
vec4 lilLayer${i} = lilLayerColor${i};
${ifTexture(`Layer${i}`, `lilLayer${i} *= ${sample(`Layer${i}`, `lilLayerUV${i}`)};`)}
${ifTexture(`Layer${i}Mask`, `lilLayer${i}.a *= ${sample(`Layer${i}Mask`)}.r;`)}
lilCol = lilBlend(lilCol, lilLayer${i}.rgb, vec3(lilLayer${i}.a), lilLayerMix${i}.x);
#endif`;

const matcap = (i: '1' | '2') => `
#ifdef LIL_CAP${i}
vec2 lilCapPos${i} = lilCapUV(normalize(mix(lilFlatN, lilN, lilCapView${i}.x)), lilV, lilCapView${i}) * lilCap${i}ST.xy + lilCap${i}ST.zw;
vec4 lilCap${i} = lilCapColor${i};
${ifTexture(`Cap${i}`, `vec4 lilCapTexel${i} = texture2DLodEXT(lilCap${i}Sampler, lilCapPos${i} * 0.5 + 0.5, lilCapView${i}.y);
lilCap${i} *= vec4(mix(lilCapTexel${i}.rgb, toLinearSpace(lilCapTexel${i}.rgb), lilCap${i}Srgb), lilCapTexel${i}.a);`)}
lilCap${i}.a *= mix(1.0, lilLit, lilCapBlend${i}.z);
#ifdef LIL_TRANSPARENT
lilCap${i}.a *= mix(1.0, lilA, lilCapMask${i}.y);
#endif
if (lilFacing < lilCapMask${i}.x - 1.0) lilCap${i}.a = 0.0;
vec3 lilCapAmount${i} = vec3(lilCapBlend${i}.x * lilCap${i}.a);
${ifTexture(`Cap${i}Mask`, `lilCapAmount${i} *= ${sample(`Cap${i}Mask`)}.rgb;`)}
lilCol = lilBlend(lilCol, mix(lilCap${i}.rgb, lilCap${i}.rgb * lilAlbedo, lilCapBlend${i}.w), lilCapAmount${i}, lilCapBlend${i}.y);
#endif`;

const glow = (i: '1' | '2') => `
#ifdef LIL_GLOW${i}
vec4 lilGlow${i} = lilGlowColor${i};
${ifTexture(`Glow${i}`, `lilGlow${i} *= ${sample(`Glow${i}`, `(lilGlowMix${i}.z > 3.5 ? vec2(abs(dot(lilN, lilV))) : lilRawUV)`)};`)}
${ifTexture(`Glow${i}Mask`, `lilGlow${i} *= ${sample(`Glow${i}Mask`)};`)}
#ifdef LIL_TRANSPARENT
lilGlow${i}.a *= lilA;
#endif
lilCol += lilGlowMix${i}.x * lilGlow${i}.a * mix(lilGlow${i}.rgb, lilGlow${i}.rgb * lilAlbedo, lilGlowMix${i}.y);
#endif`;

const SHADOW = `
#ifdef LIL_SHADOW
vec3 lilHalf = vec3(
toonSat(dot(lilL, mix(lilFlatN, lilN, lilShadow1.z)) * 0.5 + 0.5),
toonSat(dot(lilL, mix(lilFlatN, lilN, lilShadow2.z)) * 0.5 + 0.5),
toonSat(dot(lilL, mix(lilFlatN, lilN, lilShadow3.z)) * 0.5 + 0.5));
vec3 lilBlurs = vec3(lilShadow1.y, lilShadow2.y, lilShadow3.y);
${ifTexture('Blur', `lilBlurs *= ${sample('Blur')}.rgb;`)}
vec3 lilAO = vec3(1.0);
${ifTexture('Border', `lilAO = ${sample('Border')}.rgb;
lilAO = clamp(lilAO * vec3(lilShadowAO.x, lilShadowAO.z, lilShadowAO3.x) + vec3(lilShadowAO.y, lilShadowAO.w, lilShadowAO3.y), 0.0, 1.0);`)}
float lilPostAO = lilShadowColor2.w;
lilHalf *= mix(lilAO, vec3(1.0), lilPostAO);
vec4 lilTones = vec4(
lilToonRaw(lilHalf.x, lilShadow1.x, lilBlurs.x, 0.0),
lilToonRaw(lilHalf.y, lilShadow2.x, lilBlurs.y, 0.0),
lilToonRaw(lilHalf.z, lilShadow3.x, lilBlurs.z, 0.0),
lilToonRaw(lilHalf.x, lilShadow1.x, lilBlurs.x, lilShadow1.w));
lilTones = clamp(lilTones * mix(vec4(1.0), vec4(lilAO, lilAO.x), lilPostAO), 0.0, 1.0);
if (lilFacing < 0.0) lilTones *= 1.0 - lilSurface.z;
lilLit = lilTones.x;
float lilStrength = lilSurface.w;
float lilStrengthMask = 1.0;
${ifTexture('Strength', `lilStrengthMask = ${sample('Strength')}.r;`)}
if (lilShadowColor3.w > 0.5) {
float lilFlat = toonSat((dot(lilFaceFront, lilL) + lilShadowFlat.x) / max(lilShadowFlat.y, 0.0001));
lilTones = mix(vec4(lilFlat), lilTones, lilStrengthMask);
} else {
lilStrength *= lilStrengthMask;
}
lilTones.x = mix(1.0, lilTones.x, lilStrength);
vec4 lilShadeTex1 = vec4(0.0);
vec4 lilShadeTex2 = vec4(0.0);
vec4 lilShadeTex3 = vec4(0.0);
${ifTexture('Shade1', `lilShadeTex1 = ${sample('Shade1')};`)}
${ifTexture('Shade2', `lilShadeTex2 = ${sample('Shade2')};`)}
${ifTexture('Shade3', `lilShadeTex3 = ${sample('Shade3')};`)}
vec3 lilShade = mix(lilAlbedo, lilShadeTex1.rgb, lilShadeTex1.a) * lilShadowColor1.rgb;
#ifdef LIL_LITE
lilShade = mix(lilShade, lilShadeTex2.rgb, lilShadeTex2.a * (1.0 - lilTones.y));
#else
lilShade = mix(lilShade, mix(lilAlbedo, lilShadeTex2.rgb, lilShadeTex2.a) * lilShadowColor2.rgb, lilShadow2.w * (1.0 - lilTones.y));
#endif
lilShade = mix(lilShade, mix(lilAlbedo, lilShadeTex3.rgb, lilShadeTex3.a) * lilShadowColor3.rgb, lilShadow3.w * (1.0 - lilTones.z));
lilShade = min(mix(lilShade, lilShade * lilAlbedo, lilShadowColor1.w), lilAlbedo);
lilShade = mix(lilShade, lilAlbedo, lilTones.w * lilShadowEdge.rgb);
lilCol = mix(lilShade, lilAlbedo, lilTones.x);
#endif`;

const SHINE = `
#if defined(LIL_SHINE) && !defined(LIL_LITE)
float lilSmooth = lilShineTone.x;
${ifTexture('Smooth', `lilSmooth *= ${sample('Smooth')}.r;`)}
float lilMetal = lilShineTone.y;
${ifTexture('Metal', `lilMetal *= ${sample('Metal')}.r;`)}
float lilCoarse = 1.0 - toonSat(lilSmooth);
float lilRough = max(lilCoarse * lilCoarse, 0.002);
vec3 lilMirror = mix(vec3(lilShineTone.z), lilAlbedo, lilMetal);
vec4 lilGloss = lilShineColor;
${ifTexture('ShineTint', `lilGloss *= ${sample('ShineTint')};`)}
#ifdef LIL_TRANSPARENT
lilGloss.a *= mix(1.0, lilA, lilShineMix.w);
#endif
lilCol -= lilMetal * lilCol;
if (lilShineMix.x > 0.5) {
vec3 lilShineN = normalize(mix(lilFlatN, lilN, lilShineEdge.z));
vec3 lilShineH = normalize(lilV + lilL);
float lilNH = toonSat(dot(lilShineN, lilShineH));
vec3 lilSpecular = vec3(lilToon(pow(lilNH, 1.0 / lilRough), lilShineEdge.x, lilShineEdge.y));
if (lilShineMix.y < 0.5) {
float lilNV = toonSat(dot(lilShineN, lilV));
float lilNL = toonSat(dot(lilShineN, lilL));
float lilR2 = lilRough * lilRough;
float lilSpread = (lilNH * lilR2 - lilNH) * lilNH + 1.0;
float lilHidden = lilNL * (lilNV * (1.0 - lilRough) + lilRough) + lilNV * (lilNL * (1.0 - lilRough) + lilRough);
lilSpecular = lilR2 / (lilSpread * lilSpread + 1.0e-7) * 0.5 / (lilHidden + 1.0e-5) * lilNL * lilFresnel(lilMirror, vec3(1.0), dot(lilL, lilShineH));
}
lilCol = lilBlend(lilCol, lilGloss.rgb, lilSpecular * lilGloss.a, lilShineTone.w);
}
if (lilShineMix.z > 0.5) {
vec3 lilRoomN = normalize(mix(lilFlatN, lilN, lilShineEdge.w));
float lilGrazing = toonSat(lilSmooth + 0.04 + lilMetal * 0.96);
vec3 lilRoom = lilSurroundings(reflect(-lilV, lilRoomN), lilCoarse) * lilShineCube.rgb / (lilRough * lilRough + 1.0);
lilCol = lilBlend(lilCol, lilGloss.rgb, lilRoom * lilFresnel(lilMirror, vec3(lilGrazing), dot(lilRoomN, lilV)) * lilGloss.a, lilShineTone.w);
}
#endif`;

const RIM = `
#ifdef LIL_RIMLIGHT
vec4 lilRimTint = vec4(1.0);
${ifTexture('Rim', `lilRimTint = ${sample('Rim')};`)}
vec4 lilRimDirect = lilRimColor * lilRimTint;
lilRimDirect.rgb = mix(lilRimDirect.rgb, lilRimDirect.rgb * lilAlbedo, lilRimMix.y);
vec4 lilRimBack = lilRimIndirect * lilRimTint;
vec3 lilRimN = normalize(mix(lilFlatN, lilN, lilRimMix.x));
float lilRimHalf = dot(lilL, lilRimN) * 0.5 + 0.5;
float lilRimBase = pow(toonSat(1.0 - abs(dot(lilRimN, lilV))), lilRimShape.z);
if (lilFacing < lilRimMix.z - 1.0) lilRimBase = 0.0;
float lilRimFront = toonSat((lilRimHalf + lilRimRange.x) / (1.0 + lilRimRange.x));
float lilRimRear = toonSat((1.0 - lilRimHalf + lilRimRange.y) / (1.0 + lilRimRange.y));
vec2 lilRims = vec2(
lilToon(lilRimBase * mix(1.0, lilRimFront, lilRimMix.w), lilRimShape.x, lilRimShape.y),
lilToon(lilRimBase * lilRimRear * lilRimMix.w, lilRimRange.z, lilRimRange.w));
lilRims *= mix(1.0, lilLit, lilRimShape.w);
#ifdef LIL_TRANSPARENT
lilRims *= lilA;
#endif
lilCol += lilRims.x * lilRimDirect.a * lilRimDirect.rgb + lilRims.y * lilRimBack.a * lilRimBack.rgb;
#endif`;

const MAIN = `
#if defined(LIL_TOON) && defined(DIFFUSE) && defined(NORMAL)
vec2 lilRawUV = vDiffuseUV;
vec2 lilUV = lilRawUV * lilMainST.xy + lilMainST.zw;
vec4 lilBase = texture2D(diffuseSampler, lilUV);
lilBase.rgb = lilTone(mix(lilBase.rgb, toLinearSpace(lilBase.rgb), lilMainSrgb), lilHsvg);
lilBase *= lilColor;
float lilA = lilBase.a;
#ifndef LIL_OPAQUE
${ifTexture('AlphaMask', `float lilMask = toonSat(${sample('AlphaMask')}.r * lilAlpha.y + lilAlpha.z);
if (lilAlpha.x > 3.5) lilA = toonSat(lilA - lilMask);
else if (lilAlpha.x > 2.5) lilA = toonSat(lilA + lilMask);
else if (lilAlpha.x > 1.5) lilA *= lilMask;
else if (lilAlpha.x > 0.5) lilA = lilMask;`)}
if (lilA < lilAlpha.w) discard;
#endif
#ifndef LIL_TRANSPARENT
lilA = 1.0;
#endif
float lilFacing = gl_FrontFacing ? 1.0 : -1.0;
vec3 lilV = normalize(vEyePosition.xyz - vPositionW);
vec3 lilFlatN = normalize(vNormalW);
${keyLightGlsl('lilL', 'lilKeyAt', 'lilKeyAxis', 'lilFlatN')}
vec3 lilN = lilFlatN;
#if defined(LIL_BUMP) && defined(LIL_TEX_BUMP)
vec2 lilBumpUV = lilUV * lilBumpST.xy + lilBumpST.zw;
vec3 lilBump = texture2D(lilBumpSampler, lilBumpUV).xyz * 2.0 - 1.0;
lilBump.xy *= lilSurface.x;
lilN = toonPerturb(lilFlatN, vPositionW, lilBumpUV, lilBump);
#endif
if (lilFacing < lilSurface.y - 1.0) lilN = -lilN;
vec3 lilCol = lilBase.rgb;
${layer('2')}
${layer('3')}
vec3 lilAlbedo = lilCol;
float lilLit = 1.0;
${SHADOW}
${SHINE}
${matcap('1')}
${matcap('2')}
${RIM}
${glow('1')}
${glow('2')}
if (lilFacing < 0.0) lilCol = mix(lilCol, lilBackface.rgb, lilBackface.a);
color = vec4(toGammaSpace(clamp(lilCol, 0.0, 1.0)), lilA);
#endif`;

const SHADER: ToonShader<Slot> = {
  name: 'LilToon',
  prefix: 'lil',
  textures: TEXTURES,
  untransformed: UNTRANSFORMED,
  values: Object.keys(lilValues({ floats: {}, colors: {} }, false)),
  flags: ['LIL_LITE', 'LIL_OPAQUE', 'LIL_TRANSPARENT', ...Object.keys(FEATURES).map((name) => `LIL_${name.toUpperCase()}`)],
  functions: FUNCTIONS,
  main: MAIN,
};

export function lilOutline({ floats, colors }: ToonSource, textures: Record<string, ToonTexture>, { mode }: LilVariant): UnityOutline {
  const [r, g, b] = colors._OutlineColor ?? [0.6, 0.56, 0.73, 1];
  return {
    unit: 'object',
    width: (floats._OutlineWidth ?? 0.08) * 0.01,
    fixedWidth: floats._OutlineFixWidth ?? 0.5,
    color: new Color3(r, g, b),
    texture: textures._OutlineTex?.texture as Texture | undefined,
    widthMask: textures._OutlineWidthMask?.texture as Texture | undefined,
    cutoff: mode === 'opaque' ? undefined : floats._Cutoff ?? 0.5,
  };
}

export function addLilToon(material: Material, source: ToonSource, textures: Record<string, ToonTexture>, variant: LilVariant) {
  const flags = lilFeatures(source).map((name) => `LIL_${name.toUpperCase()}`);
  if (variant.lite) flags.push('LIL_LITE');
  if (variant.mode !== 'cutout') flags.push(`LIL_${variant.mode.toUpperCase()}`);
  return new ToonPlugin(material, SHADER, { values: lilValues(source, variant.lite), flags, slots: lilSlots(source, variant), textures });
}
