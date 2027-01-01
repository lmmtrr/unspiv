import type { Material } from '@babylonjs/core/Materials/material';
import { ToonPlugin, WHITE, toonReader, toonSnippets, type ToonMode, type ToonShader, type ToonSource, type ToonTexture, type Vec4 } from './toonPlugin';
import { keyLightGlsl } from './uv/key_light';
import type { UnityStencil } from './unityState';

export interface UtsVariant {
  mode: ToonMode;
  outline: boolean;
  graded: boolean;
  ring: boolean;
}

const SHADERS: Record<string, string> = {
  '96d4d9f975e6c8849bd1a5c06acfae84': 'ToonColor_DoubleShadeWithFeather',
  ccd13b7f8710b264ea8bd3bc4f51f9e4: 'ToonColor_DoubleShadeWithFeather_Clipping',
  '9c3978743d5db18448a8b945c723a6eb': 'ToonColor_DoubleShadeWithFeather_Clipping_StencilMask',
  d7da29588857e774bb0650f1fae494c6: 'ToonColor_DoubleShadeWithFeather_Clipping_StencilOut',
  '5b8a1502578ed764c9880a7be65c9672': 'ToonColor_DoubleShadeWithFeather_Clipping_Tess',
  '682e6e6cf60a51040ade19437a3f53e2': 'ToonColor_DoubleShadeWithFeather_Clipping_Tess_StencilMask',
  '148d1eca2cf299e4eb949d15c4cf95ee': 'ToonColor_DoubleShadeWithFeather_Clipping_Tess_StencilOut',
  '315897103223dab42a0746aa65ec251a': 'ToonColor_DoubleShadeWithFeather_StencilMask',
  '2e5cc2da6af713844956264245e092e4': 'ToonColor_DoubleShadeWithFeather_StencilOut',
  e987cf9cca0941042aa68d1dd51ee20f: 'ToonColor_DoubleShadeWithFeather_Tess',
  '97df86a7afe06ef41b2a2c242b10593e': 'ToonColor_DoubleShadeWithFeather_Tess_StencilMask',
  b179fb8a87955a347b5f594a18b43475: 'ToonColor_DoubleShadeWithFeather_Tess_StencilOut',
  '369d674ae1ba36249bb00e2f73b0cd10': 'ToonColor_DoubleShadeWithFeather_TransClipping',
  '8600b2bec3ae31145afa80084df20c61': 'ToonColor_DoubleShadeWithFeather_TransClipping_StencilMask',
  '43d0eeb4c46f52841b0941e99ac9b16b': 'ToonColor_DoubleShadeWithFeather_TransClipping_StencilOut',
  '60fe384b76fb67d40bc7e38411073dd6': 'ToonColor_DoubleShadeWithFeather_TransClipping_Tess',
  '4a20b66d106d3f5409f759b5193ecdc2': 'ToonColor_DoubleShadeWithFeather_TransClipping_Tess_StencilMask',
  a7842aa9522c7584cae2169b8e1ddb86: 'ToonColor_DoubleShadeWithFeather_TransClipping_Tess_StencilOut',
  '97b7edb5fc0f5744c9b264c2224a0b1e': 'ToonColor_DoubleShadeWithFeather_Transparent',
  '3b20fc0febd34f94baf0304bf47841d8': 'ToonColor_DoubleShadeWithFeather_Transparent_StencilOut',
  '0cb6c9e6216a91e4a9d38cd2acb4ccb6': 'ToonColor_DoubleShadeWithFeather_Transparent_Tess',
  f28bba8b2f259bb40b697d91849c8794: 'ToonColor_DoubleShadeWithFeather_Transparent_Tess_StencilOut',
  af8454e09b3a41448a4140e792059446: 'ToonColor_ShadingGradeMap',
  '295fec4a7029edd4eb9522bef07f41ce': 'ToonColor_ShadingGradeMap_AngelRing',
  e32270aa38f4b664b90f04cc475fdb81: 'ToonColor_ShadingGradeMap_AngelRing_StencilOut',
  '4876871966ca2344793e439d7391d7b0': 'ToonColor_ShadingGradeMap_AngelRing_Tess',
  '7c48bdc9fed28c14b8ad0748673b1369': 'ToonColor_ShadingGradeMap_AngelRing_Tess_StencilOut',
  d3fb22770ec830b43bdb5ccb973e6f76: 'ToonColor_ShadingGradeMap_AngelRing_Tess_TransClipping',
  '29a860a3f3c4cec43ab821338e28eac8': 'ToonColor_ShadingGradeMap_AngelRing_TransClipping',
  d5d9c1f4718235248ad37448b0c74c68: 'ToonColor_ShadingGradeMap_AngelRing_TransClipping_StencilOut',
  '11e8f1e181e558a47a387492d3ecdb88': 'ToonColor_ShadingGradeMap_AngelRing_TransClipping_Tess_StencilOut',
  '6439813c08a1f8947bb0ca6599499dd7': 'ToonColor_ShadingGradeMap_StencilMask',
  b39692f1382224b4cbe21c12ae51c639: 'ToonColor_ShadingGradeMap_StencilOut',
  '01494e58d87212f44ab51d29caea84e4': 'ToonColor_ShadingGradeMap_Tess',
  '24c20b8ed5be113499b40f4e3b6b03e6': 'ToonColor_ShadingGradeMap_Tess_StencilMask',
  '9cf7e8eb46e9128438d50adf7a841de6': 'ToonColor_ShadingGradeMap_Tess_StencilOut',
  cd7e85b59edbb7740841003baeb510b5: 'ToonColor_ShadingGradeMap_TransClipping',
  '6b4b6d07944415f44b1fc2f0fc24535f': 'ToonColor_ShadingGradeMap_TransClipping_StencilMask',
  '31c75b34739dfc64fb57bf49005e942d': 'ToonColor_ShadingGradeMap_TransClipping_StencilOut',
  '3c39a77fda28b5043a7a17c7877cf7b2': 'ToonColor_ShadingGradeMap_TransClipping_Tess',
  bf840a439c33c8b4a99d52e6c3d8511f: 'ToonColor_ShadingGradeMap_TransClipping_Tess_StencilMask',
  '8eff803eae89c994fae3acf2f686fafa': 'ToonColor_ShadingGradeMap_TransClipping_Tess_StencilOut',
  '7737ca8c4e3939f4086a6e08f93c2ebd': 'ToonColor_ShadingGradeMap_Transparent',
  be27d4be45de7dd4ab2e69c992876edb: 'ToonColor_ShadingGradeMap_Transparent_StencilOut',
  '0959cb8822a344c4da890457e668fdc9': 'ToonColor_ShadingGradeMap_Transparent_Tess',
  '6d115cf94d14d1842a56dfff76b57f42': 'ToonColor_ShadingGradeMap_Transparent_Tess_StencilOut',
  '9baf30ce95c751649b14d96da3a4b4d5': 'Toon_DoubleShadeWithFeather',
  '345def18d0906d544b7d12b050937392': 'Toon_DoubleShadeWithFeather_Clipping',
  '7a735f9b121d96349b6da0a077299424': 'Toon_DoubleShadeWithFeather_Clipping_StencilMask',
  ed7fba947f3bccb4cbc78f55d7a56a70: 'Toon_DoubleShadeWithFeather_Clipping_StencilOut',
  f0b2fc9b8a189134da9c7d24f361caf4: 'Toon_DoubleShadeWithFeather_Clipping_Tess',
  '8c94ee3046ef0574f87f6b658b4e4691': 'Toon_DoubleShadeWithFeather_Clipping_Tess_StencilMask',
  c4aed8662ca0f194284f3ab649e66d23: 'Toon_DoubleShadeWithFeather_Clipping_Tess_StencilOut',
  '1d10c7840eb6ba74c889a27f14ba6081': 'Toon_DoubleShadeWithFeather_Mobile',
  '88791c14394118d42a5e176b433af322': 'Toon_DoubleShadeWithFeather_Mobile_Clipping',
  '41f4ee183cb66ad40bc74a9f8f944974': 'Toon_DoubleShadeWithFeather_Mobile_Clipping_StencilMask',
  dec01cbdbc5b8da4ca8671815cda1557: 'Toon_DoubleShadeWithFeather_Mobile_StencilMask',
  '55e8b9eeaaff205469365133fe7bc744': 'Toon_DoubleShadeWithFeather_Mobile_StencilOut',
  d4c592285a93c3844aafdaafffc07ec7: 'Toon_DoubleShadeWithFeather_Mobile_TransClipping',
  '100d373b596f44d49ac9bb944d671d32': 'Toon_DoubleShadeWithFeather_Mobile_TransClipping_StencilMask',
  '036bc90bfe3475b4c9fadb85d0520621': 'Toon_DoubleShadeWithFeather_StencilMask',
  '0a1e4c9dcc0e9ea4db38ae9cb5059608': 'Toon_DoubleShadeWithFeather_StencilOut',
  '1f248db3b28fc5f44aabd7aca618bd1e': 'Toon_DoubleShadeWithFeather_Tess',
  a3214384442742648aa664ef0039d397: 'Toon_DoubleShadeWithFeather_Tess_Light',
  '3073cd2564e4cde45a19c05e0012d22a': 'Toon_DoubleShadeWithFeather_Tess_Light_StencilMask',
  '7e7690a767a07da4f943439680e70db8': 'Toon_DoubleShadeWithFeather_Tess_Light_StencilOut',
  '08c65988dc25d9f44b791fcc18fb543a': 'Toon_DoubleShadeWithFeather_Tess_StencilMask',
  f937ea4ce96dfbe448afc0fb671198e5: 'Toon_DoubleShadeWithFeather_Tess_StencilOut',
  e8e7d781c3155254b9ea8956c5bd1218: 'Toon_DoubleShadeWithFeather_TransClipping',
  '79add09e32e5c4541980118f6c4045b6': 'Toon_DoubleShadeWithFeather_TransClipping_StencilMask',
  fb47be5a840097b45bac228446468ef3: 'Toon_DoubleShadeWithFeather_TransClipping_StencilOut',
  '3fb99ac3775edeb4aa9530db5a614c92': 'Toon_DoubleShadeWithFeather_TransClipping_Tess',
  '9855f226cd8152d4e99085272aceede6': 'Toon_DoubleShadeWithFeather_TransClipping_Tess_StencilMask',
  '2a0d4af863770404faee6488b86fe3c9': 'Toon_DoubleShadeWithFeather_TransClipping_Tess_StencilOut',
  ca035891872022e4f80c952b3916e450: 'Toon_ShadingGradeMap',
  '9aadc53d7cdc63f4898ea042aa9d853b': 'Toon_ShadingGradeMap_AngelRing',
  '23e399973d807464fb195291a44a614c': 'Toon_ShadingGradeMap_AngelRing_Mobile',
  '8d33e4e4084e5af449f3e762fecce3c9': 'Toon_ShadingGradeMap_AngelRing_Mobile_StencilOut',
  '415f07ab6fd766048ac6f8c2f2b406a9': 'Toon_ShadingGradeMap_AngelRing_StencilOut',
  '3a1af221400a61a4b94bae19aa79da2b': 'Toon_ShadingGradeMap_AngelRing_Tess',
  a1449ab672051624ca3160737b630f5e: 'Toon_ShadingGradeMap_AngelRing_Tess_Light',
  '79d3dc54c32b69b42be17c48d33575f2': 'Toon_ShadingGradeMap_AngelRing_Tess_Light_StencilOut',
  '18c9172cdf36a344f9aca9bbc0e7002d': 'Toon_ShadingGradeMap_AngelRing_Tess_StencilOut',
  b2a70923168ea0c40a3051a013c93a8a: 'Toon_ShadingGradeMap_AngelRing_TransClipping',
  d1e11a558d143f14c864edf263332764: 'Toon_ShadingGradeMap_AngelRing_TransClipping_StencilOut',
  '54a94f776a43a074c8c2d205bb934005': 'Toon_ShadingGradeMap_AngelRing_TransClipping_Tess',
  d496a1c70c797ad43836d5bfff575b5f: 'Toon_ShadingGradeMap_AngelRing_TransClipping_Tess_StencilOut',
  f90e11a40dcf4f745ae6b21b857943fa: 'Toon_ShadingGradeMap_Mobile',
  '206c554c8b0c60041a9d242385f543d3': 'Toon_ShadingGradeMap_Mobile_StencilMask',
  cfc201757f2519c4bb6ef9265a046582: 'Toon_ShadingGradeMap_Mobile_StencilOut',
  cce1da34c52aff745adf0222f56a356c: 'Toon_ShadingGradeMap_Mobile_TransClipping',
  e88039bab21b7894e918126e8fce5d1b: 'Toon_ShadingGradeMap_Mobile_TransClipping_StencilMask',
  aa2e05ed58ca15441bd0989f008da78b: 'Toon_ShadingGradeMap_StencilMask',
  '923058fda1b61544b93d91eeee772086': 'Toon_ShadingGradeMap_StencilOut',
  '183ea557143786346b1bfc862ad22636': 'Toon_ShadingGradeMap_Tess',
  '356dd5af8f0d40e41b647d3d0a0555c1': 'Toon_ShadingGradeMap_Tess_Light',
  ffadecfbd9e31f840ba4109fea0f0436: 'Toon_ShadingGradeMap_Tess_Light_StencilMask',
  '98ac5d198a471494da681b7b8d1e1727': 'Toon_ShadingGradeMap_Tess_Light_StencilOut',
  '0d799eb857c0e2c45bbdfb2c033d33e6': 'Toon_ShadingGradeMap_Tess_StencilMask',
  e667137c8b6fd3d4390fc364b2e5c70b: 'Toon_ShadingGradeMap_Tess_StencilOut',
  aebd33b74ef849a4882b4a8d55f0f0c9: 'Toon_ShadingGradeMap_TransClipping',
  '0a05dd221bacbb448afac3d63e6bd833': 'Toon_ShadingGradeMap_TransClipping_StencilMask',
  '67212ac11ff43b04a833d3986b997a9f': 'Toon_ShadingGradeMap_TransClipping_StencilOut',
  feba437d8ff93f745a78828529e9a272: 'Toon_ShadingGradeMap_TransClipping_Tess',
  '8d1395a9f4bfad44d8fddd0f2af19b1e': 'Toon_ShadingGradeMap_TransClipping_Tess_StencilMask',
  '08c6bb334aed21c4198cf46b71ebca2d': 'Toon_ShadingGradeMap_TransClipping_Tess_StencilOut',
  be891319084e9d147b09d89e80ce60e0: 'UnityToon',
  e4468eb8a8320f7488ddbb0e591f9fbc: 'UnityToonTessellation',
};

const BUILT_IN = /^0{16}/;

export function isUtsShader(shader: string): boolean {
  return /^(Toon(Color)?_(DoubleShadeWithFeather|ShadingGradeMap)|UnityToon)/.test(SHADERS[shader] ?? shader);
}

export function utsVariant(shader: string, floats: Record<string, number>): UtsVariant | null {
  const name = SHADERS[shader] ?? shader;
  if (isUtsShader(shader) && !name.startsWith('UnityToon')) {
    const mode = /Trans(Clipping|parent)/.test(name) ? 'transparent' : name.includes('Clipping') ? 'cutout' : 'opaque';
    return { mode, outline: !name.startsWith('ToonColor'), graded: name.includes('ShadingGradeMap'), ring: name.includes('AngelRing') };
  }
  if (!isUtsShader(shader) && (floats._utsVersion === undefined || BUILT_IN.test(shader))) return null;
  const graded = floats._utsTechnique === 1;
  const clipping = floats._ClippingMode ?? (floats._Tweak_transparency !== undefined ? 2 : floats._Clipping_Level !== undefined ? 1 : 0);
  const isBlended = floats._TransparentEnabled === 1 || clipping === 2 || (graded && clipping === 1);
  return { mode: isBlended ? 'transparent' : clipping === 1 ? 'cutout' : 'opaque', outline: true, graded, ring: graded };
}

export function utsStencil(shader: string, floats: Record<string, number>): UnityStencil | null {
  const name = SHADERS[shader] ?? shader;
  const ref = floats._StencilNo ?? 1;
  if (/_StencilMask$/.test(name)) return { ref, compare: 8, pass: 2, fail: 2 };
  if (/_StencilOut$/.test(name)) return { ref, compare: 6, pass: 0, fail: 0 };
  if (!name.startsWith('UnityToon') || !(floats._StencilMode > 0)) return null;
  return { ref, compare: floats._StencilComp ?? 8, pass: floats._StencilOpPass ?? 0, fail: floats._StencilOpFail ?? 0 };
}

export function utsQueue(shader: string, { mode }: UtsVariant): number {
  const name = SHADERS[shader] ?? shader;
  if (/_Transparent(_|$)/.test(name)) return 3000;
  if (name.endsWith('_StencilMask')) return 2449;
  return mode === 'opaque' && !name.endsWith('_StencilOut') ? 2000 : 2450;
}

const TEXTURES = {
  Main: '_MainTex',
  Clip: '_ClippingMask',
  Shade1: '_1st_ShadeMap',
  Shade2: '_2nd_ShadeMap',
  Place1: '_Set_1st_ShadePosition',
  Place2: '_Set_2nd_ShadePosition',
  Grade: '_ShadingGradeMap',
  Bump: '_NormalMap',
  High: '_HighColor_Tex',
  HighMask: '_Set_HighColorMask',
  RimMask: '_Set_RimLightMask',
  Cap: '_MatCap_Sampler',
  CapMask: '_Set_MatcapMask',
  CapBump: '_NormalMapForMatCap',
  Ring: '_AngelRing_Sampler',
  Glow: '_Emissive_Tex',
} as const;

type Slot = keyof typeof TEXTURES;
type Feature = 'Graded' | 'Bump' | 'High' | 'Rim' | 'Cap' | 'CapBump' | 'Ring' | 'Glow' | 'Flow';
const FEATURES: Feature[] = ['Graded', 'Bump', 'High', 'Rim', 'Cap', 'CapBump', 'Ring', 'Glow', 'Flow'];

export function utsValues(source: ToonSource, graded: boolean): Record<string, Vec4> {
  const { f, color, raw, withW } = toonReader(source);
  const step1 = f('_1st_ShadeColor_Step', 0.5);
  const step2 = f('_2nd_ShadeColor_Step');
  const feather1 = f('_1st_ShadeColor_Feather', 0.0001);
  const feather2 = f('_2nd_ShadeColor_Feather', 0.0001);
  const steps: Vec4 = graded ? [step1, feather1, step2, feather2] : [f('_BaseColor_Step', step1), f('_BaseShade_Feather', feather1), f('_ShadeColor_Step', step2), f('_1st2nd_Shades_Feather', feather2)];
  return {
    Color: color('_BaseColor', WHITE),
    Alpha: [f('_IsBaseMapAlphaAsClippingMask'), f('_Inverse_Clipping'), f('_Clipping_Level'), f('_Tweak_transparency')],
    ShadeColor1: withW(color('_1st_ShadeColor', WHITE), f('_Use_BaseAs1st')),
    ShadeColor2: withW(color('_2nd_ShadeColor', WHITE), f('_Use_1stAs2nd')),
    Steps: [steps[0], Math.max(steps[1], 0.0001), steps[2], Math.max(steps[3], 0.0001)],
    Light: [f('_Is_NormalMapToBase'), f('_Set_SystemShadowsToBase', 1), f('_Tweak_SystemShadowsLevel'), f('_BumpScale', 1)],
    Grade: [f('_Tweak_ShadingGradeMapLevel'), f('_BlurLevelSGM'), 0, 0],
    HighColor: withW(color('_HighColor', [0, 0, 0, 1]), f('_HighColor_Power')),
    HighMix: [f('_Is_SpecularToHighColor'), f('_Is_BlendAddToHiColor'), f('_Is_UseTweakHighColorOnShadow'), f('_TweakHighColorOnShadow')],
    HighMore: [f('_Is_NormalMapToHighColor'), f('_Tweak_HighColorMaskLevel'), 0, 0],
    RimColor: withW(color('_RimLightColor', WHITE), f('_RimLight_Power', 0.1)),
    RimBack: withW(color('_Ap_RimLightColor', WHITE), f('_Ap_RimLight_Power', 0.1)),
    RimMix: [Math.min(f('_RimLight_InsideMask', 0.0001), 0.9999), f('_RimLight_FeatherOff'), f('_Ap_RimLight_FeatherOff'), f('_Is_NormalMapToRimLight')],
    RimMore: [f('_LightDirection_MaskOn'), f('_Tweak_LightDirection_MaskLevel'), f('_Add_Antipodean_RimLight'), f('_Tweak_RimLightMaskLevel')],
    CapColor: withW(color('_MatCapColor', WHITE), f('_BlurLevelMatcap')),
    CapMix: [f('_Is_BlendAddToMatCap', 1), f('_Is_UseTweakMatCapOnShadow'), f('_TweakMatCapOnShadow'), f('_Is_Ortho')],
    CapView: [f('_Tweak_MatCapUV'), f('_Rotate_MatCapUV') * Math.PI, f('_Rotate_NormalMapForMatCapUV') * Math.PI, f('_BumpScaleMatcap', 1)],
    CapMore: [f('_Inverse_MatcapMask'), f('_Tweak_MatcapMaskLevel'), 0, 0],
    RingColor: color('_AngelRing_Color', WHITE),
    RingMix: [f('_AR_OffsetU'), f('_AR_OffsetV', 0.3), f('_ARSampler_AlphaOn'), 0],
    GlowColor: raw('_Emissive_Color', [0, 0, 0, 1]),
    GlowShift: withW(raw('_ColorShift', [0, 0, 0, 1]), f('_ColorShift_Speed')),
    GlowView: withW(raw('_ViewShift', [0, 0, 0, 1]), f('_Is_ViewCoord_Scroll')),
    GlowFlow: [f('_Base_Speed'), f('_Scroll_EmissiveU'), f('_Scroll_EmissiveV'), f('_Rotate_EmissiveUV') * Math.PI],
    GlowMix: [f('_Is_PingPong_Base'), f('_Is_ColorShift'), f('_Is_ViewShift'), 0],
  };
}

function utsFeatures({ floats, colors, keywords }: ToonSource, { graded, ring }: UtsVariant): Feature[] {
  const isOn = (name: string) => floats[name] > 0.5;
  const isLit = (name: string) => (colors[name] ?? []).slice(0, 3).some((channel) => channel > 0);
  const isFlowing = keywords?.includes('_EMISSIVE_ANIMATION') ?? false;
  const enabled: Record<Feature, boolean> = {
    Graded: graded,
    Bump: ['_Is_NormalMapToBase', '_Is_NormalMapToHighColor', '_Is_NormalMapToRimLight'].some(isOn),
    High: isLit('_HighColor'),
    Rim: isOn('_RimLight'),
    Cap: isOn('_MatCap'),
    CapBump: isOn('_MatCap') && isOn('_Is_NormalMapForMatCap'),
    Ring: ring && isOn('_AngelRing'),
    Glow: isLit('_Emissive_Color') || (isFlowing && ((isOn('_Is_ColorShift') && isLit('_ColorShift')) || (isOn('_Is_ViewShift') && isLit('_ViewShift')))),
    Flow: isFlowing,
  };
  return FEATURES.filter((name) => enabled[name]);
}

function utsSlots(source: ToonSource, variant: UtsVariant): Slot[] {
  const { floats } = source;
  const features = new Set(utsFeatures(source, variant));
  const isBaseFirst = floats._Use_BaseAs1st > 0.5;
  const isMaskedByBase = variant.mode === 'transparent' && floats._IsBaseMapAlphaAsClippingMask > 0.5;
  const needed: Record<Slot, boolean> = {
    Main: true,
    Clip: variant.mode !== 'opaque' && !isMaskedByBase,
    Shade1: !isBaseFirst,
    Shade2: !(floats._Use_1stAs2nd > 0.5),
    Place1: !variant.graded,
    Place2: !variant.graded,
    Grade: variant.graded,
    Bump: features.has('Bump'),
    High: features.has('High'),
    HighMask: true,
    RimMask: features.has('Rim'),
    Cap: features.has('Cap'),
    CapMask: features.has('Cap'),
    CapBump: features.has('CapBump'),
    Ring: features.has('Ring'),
    Glow: features.has('Glow'),
  };
  return (Object.keys(TEXTURES) as Slot[]).filter((slot) => needed[slot]);
}

export function utsTextureNames(source: ToonSource, variant: UtsVariant): string[] {
  const outline = source.floats._Is_OutlineTex > 0.5 ? ['_OutlineTex', '_Outline_Sampler'] : ['_Outline_Sampler'];
  return [...utsSlots(source, variant).map((slot) => TEXTURES[slot]), ...(variant.outline ? outline : [])];
}

const { sample, ifTexture } = toonSnippets<Slot>('uts', 'utsUV');

const FUNCTIONS = `
vec2 utsTurn(vec2 uv, float angle) {
vec2 p = uv - 0.5;
return vec2(p.x * cos(angle) + p.y * sin(angle), p.y * cos(angle) - p.x * sin(angle)) + 0.5;
}
vec2 utsFacingUV(mat3 toView, vec3 n, vec3 v, float flatten) {
vec3 detail = toView * n * vec3(-1.0, -1.0, 1.0);
vec3 axis = toView * v * vec3(-1.0, -1.0, 1.0) + vec3(0.0, 0.0, 1.0);
vec3 unskewed = axis * dot(axis, detail) / max(axis.z, 0.0001) - detail;
return mix(unskewed.xy, -detail.xy, flatten) * 0.5 + 0.5;
}
float utsShade(float value, float edge, float feather, float place) { return toonSat(1.0 - (value - edge + feather) * place / feather); }
float utsRim(float area, float power, float inside, float hard) {
float rim = pow(max(area, 0.0), exp2(mix(3.0, 0.0, power)));
return mix((rim - inside) / (1.0 - inside), step(inside, rim), hard);
}`;

const CLIP = `
float utsA = 1.0;
#ifndef UTS_OPAQUE
float utsMask = 1.0;
${ifTexture('Clip', `utsMask = ${sample('Clip')}.r;`)}
#ifdef UTS_TRANSPARENT
utsMask = mix(utsMask, utsBase.a, utsAlpha.x);
#endif
utsMask = mix(utsMask, 1.0 - utsMask, utsAlpha.y);
if (toonSat(utsMask + utsAlpha.z) < 0.5) discard;
#ifdef UTS_TRANSPARENT
utsA = toonSat(utsMask + utsAlpha.w);
if (utsA < 0.002) discard;
#endif
#endif`;

const SHADE = `
vec3 utsFirst = vec3(1.0);
${ifTexture('Shade1', `utsFirst = ${sample('Shade1')}.rgb;`)}
utsFirst = mix(utsFirst, utsBase.rgb, utsShadeColor1.w);
vec3 utsSecond = vec3(1.0);
${ifTexture('Shade2', `utsSecond = ${sample('Shade2')}.rgb;`)}
utsSecond = mix(utsSecond, utsFirst, utsShadeColor2.w);
float utsHalf = 0.5 * dot(normalize(mix(utsFlatN, utsN, utsLight.x)), utsL) + 0.5;
float utsLit = utsHalf * mix(1.0, toonSat(1.0 + utsLight.z), utsLight.y);
#ifdef UTS_GRADED
${ifTexture('Grade', `vec4 utsGradeTexel = toonDecode(texture2DLodEXT(utsGradeSampler, utsUV * utsGradeST.xy + utsGradeST.zw, utsGrade.y), utsGradeSrgb);
utsLit *= utsGradeTexel.r < 0.95 ? toonSat(utsGradeTexel.r + utsGrade.x) : 1.0;`)}
float utsDark = utsShade(utsLit, utsSteps.x, utsSteps.y, 1.0);
float utsDeep = utsShade(utsLit, utsSteps.z, utsSteps.w, 1.0);
#else
float utsPlace1 = 1.0;
float utsPlace2 = 1.0;
${ifTexture('Place1', `utsPlace1 = ${sample('Place1')}.r;`)}
${ifTexture('Place2', `utsPlace2 = ${sample('Place2')}.r;`)}
float utsDark = utsShade(utsLit, utsSteps.x, utsSteps.y, utsPlace1);
float utsDeep = utsShade(utsHalf, utsSteps.z, utsSteps.w, utsPlace2);
#endif
vec3 utsCol = mix(utsBase.rgb * utsColor.rgb, mix(utsFirst * utsShadeColor1.rgb, utsSecond * utsShadeColor2.rgb, utsDeep), utsDark);`;

const HIGH = `
float utsSpec = 0.5 * dot(normalize(utsV + utsL), normalize(mix(utsFlatN, utsN, utsHighMore.x))) + 0.5;
float utsHighMasked = 1.0;
${ifTexture('HighMask', `utsHighMasked = ${sample('HighMask')}.g;`)}
float utsGloss = toonSat(utsHighMasked + utsHighMore.y) * mix(1.0 - step(utsSpec, 1.0 - pow(utsHighColor.w, 5.0)), pow(toonSat(utsSpec), exp2(mix(11.0, 1.0, utsHighColor.w))), utsHighMix.x);
utsCol = mix(clamp(utsCol - utsGloss, 0.0, 1.0), utsCol, max(utsHighMix.x, utsHighMix.y));
#ifdef UTS_HIGH
vec3 utsShine = utsHighColor.rgb * utsGloss;
${ifTexture('High', `utsShine *= ${sample('High')}.rgb;`)}
utsCol += utsShine * mix(1.0, mix(1.0, utsHighMix.w, utsDark), utsHighMix.z);
#endif`;

const RIM = `
vec3 utsEdge = vec3(0.0);
#ifdef UTS_RIM
float utsArea = 1.0 - dot(normalize(mix(utsFlatN, utsN, utsRimMix.w)), utsV);
float utsFacingLight = 0.5 * dot(utsFlatN, utsL) + 0.5;
float utsFront = toonSat(utsRim(utsArea, utsRimColor.w, utsRimMix.x, utsRimMix.y));
utsFront = mix(utsFront, toonSat(utsFront - (1.0 - utsFacingLight + utsRimMore.y)), utsRimMore.x);
float utsRear = toonSat(utsRim(utsArea, utsRimBack.w, utsRimMix.x, utsRimMix.z) - (toonSat(utsFacingLight) + utsRimMore.y));
float utsRimMasked = 1.0;
${ifTexture('RimMask', `utsRimMasked = ${sample('RimMask')}.g;`)}
utsEdge = toonSat(utsRimMasked + utsRimMore.w) * (utsRimColor.rgb * utsFront + utsRimBack.rgb * utsRear * utsRimMore.z);
#endif`;

const MATCAP = `
#ifdef UTS_CAP
vec3 utsCapN = utsFlatN;
#if defined(UTS_CAPBUMP) && defined(UTS_TEX_CAPBUMP)
vec2 utsCapBumpUV = utsTurn(utsUV, utsCapView.z) * utsCapBumpST.xy + utsCapBumpST.zw;
vec3 utsCapDent = texture2D(utsCapBumpSampler, utsCapBumpUV).xyz * 2.0 - 1.0;
utsCapDent.xy *= utsCapView.w;
utsCapN = toonPerturb(utsFlatN, vPositionW, utsCapBumpUV, utsCapDent);
#endif
vec2 utsCapUV = utsFacingUV(utsToView, utsCapN, utsV, utsCapMix.w);
utsCapUV = utsTurn((utsCapUV - utsCapView.x) / max(1.0 - 2.0 * utsCapView.x, 0.0001), utsCapView.y) * utsCapST.xy + utsCapST.zw;
vec3 utsCapTint = vec3(0.0);
${ifTexture('Cap', 'utsCapTint = toonDecode(texture2DLodEXT(utsCapSampler, utsCapUV, utsCapColor.w), utsCapSrgb).rgb * utsCapColor.rgb;')}
float utsCapMasked = 1.0;
${ifTexture('CapMask', `utsCapMasked = ${sample('CapMask')}.g;`)}
utsCapMasked = toonSat(mix(utsCapMasked, 1.0 - utsCapMasked, utsCapMore.x) + utsCapMore.y);
float utsCapLit = mix(1.0, mix(1.0, utsCapMix.z, utsDark), utsCapMix.y);
utsCapTint = utsCapTint * utsCapLit + utsCol * (1.0 - utsCapLit) * (1.0 - utsCapMix.x);
utsCol = mix(utsCol * mix(vec3(1.0), utsCapTint, utsCapMasked * utsCapLit), utsCol + utsCapTint * utsCapMasked, utsCapMix.x);
#endif`;

const RING = `
#ifdef UTS_RING
vec2 utsRingUV = mix(utsToView * utsFlatN, vec3(0.0, 0.0, 1.0), utsRingMix.x).xy * 0.5 + 0.5;
#ifdef MAINUV2
utsRingUV.y = mix(vMainUV2.y, utsRingUV.y, utsRingMix.y);
#endif
vec4 utsHalo = vec4(0.0);
${ifTexture('Ring', `utsHalo = ${sample('Ring', 'utsRingUV')};`)}
vec3 utsHaloTint = utsHalo.rgb * utsRingColor.rgb;
utsCol = mix(utsCol + utsHaloTint, utsCol * (1.0 - utsHalo.a) + utsHaloTint * utsHalo.a, utsRingMix.z);
#endif`;

const GLOW = `
#ifdef UTS_GLOW
vec4 utsEmission = vec4(1.0);
${ifTexture('Glow', `utsEmission = ${sample('Glow')};`)}
vec3 utsGlowTint = utsGlowColor.rgb;
#ifdef UTS_FLOW
float utsPhase = utsClock * utsGlowFlow.x;
utsPhase = mix(utsPhase, sin(utsPhase), utsGlowMix.x);
vec2 utsGlowUV = mix(utsUV, utsFacingUV(utsToView, utsFlatN, utsV, 0.0), utsGlowView.w);
utsGlowUV = utsTurn(utsGlowUV - utsGlowFlow.yz * utsPhase, utsGlowFlow.w * utsPhase);
${ifTexture('Glow', `utsEmission.rgb = ${sample('Glow', 'utsGlowUV')}.rgb;`)}
utsGlowTint = mix(utsGlowTint, mix(utsGlowTint, utsGlowShift.rgb, 1.0 - cos(utsClock * utsGlowShift.w)), utsGlowMix.y);
utsGlowTint = mix(utsGlowTint, mix(utsGlowView.rgb, utsGlowTint, smoothstep(0.0, 1.0, max(dot(utsN, utsV), 0.0))), utsGlowMix.z);
#endif
utsCol += utsEmission.rgb * utsGlowTint * utsEmission.a;
#endif`;

const MAIN = `
#if defined(UTS_TOON) && defined(DIFFUSE) && defined(NORMAL)
vec2 utsUV = vDiffuseUV;
vec4 utsBase = toonTexel(diffuseSampler, utsUV, utsMainST, utsMainSrgb);
${CLIP}
vec3 utsV = normalize(vEyePosition.xyz - vPositionW);
vec3 utsFlatN = normalize(vNormalW);
${keyLightGlsl('utsL', 'utsKeyAt', 'utsKeyAxis', 'utsFlatN')}
vec3 utsN = utsFlatN;
#if defined(UTS_BUMP) && defined(UTS_TEX_BUMP)
vec2 utsBumpUV = utsUV * utsBumpST.xy + utsBumpST.zw;
vec3 utsDent = texture2D(utsBumpSampler, utsBumpUV).xyz * 2.0 - 1.0;
utsDent.xy *= utsLight.w;
utsN = toonPerturb(utsFlatN, vPositionW, utsBumpUV, utsDent);
#endif
vec3 utsCameraRight = cross(utsCameraBack, utsCameraUp);
mat3 utsToView = mat3(
utsCameraRight.x, utsCameraUp.x, utsCameraBack.x,
utsCameraRight.y, utsCameraUp.y, utsCameraBack.y,
utsCameraRight.z, utsCameraUp.z, utsCameraBack.z);
${SHADE}
${HIGH}
${RIM}
${MATCAP}
utsCol += utsEdge;
${RING}
utsCol = clamp(utsCol, 0.0, 1.0);
${GLOW}
color = vec4(toGammaSpace(clamp(utsCol, 0.0, 1.0)), utsA);
#endif`;

const SHADER: ToonShader<Slot> = {
  name: 'Uts',
  prefix: 'uts',
  textures: TEXTURES,
  values: Object.keys(utsValues({ floats: {}, colors: {} }, false)),
  flags: ['UTS_OPAQUE', 'UTS_TRANSPARENT', ...FEATURES.map((name) => `UTS_${name.toUpperCase()}`)],
  functions: FUNCTIONS,
  main: MAIN,
};

export function addUts(material: Material, source: ToonSource, textures: Record<string, ToonTexture>, variant: UtsVariant) {
  const features = utsFeatures(source, variant);
  const flags = features.map((name) => `UTS_${name.toUpperCase()}`);
  if (variant.mode !== 'cutout') flags.push(`UTS_${variant.mode.toUpperCase()}`);
  return new ToonPlugin(material, SHADER, { values: utsValues(source, variant.graded), flags, slots: utsSlots(source, variant), textures, hasSecondUV: features.includes('Ring') });
}
