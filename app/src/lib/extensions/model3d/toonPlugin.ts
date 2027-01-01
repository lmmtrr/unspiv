import { MaterialPluginBase } from '@babylonjs/core/Materials/materialPluginBase';
import type { MaterialDefines } from '@babylonjs/core/Materials/materialDefines';
import type { Material } from '@babylonjs/core/Materials/material';
import type { BaseTexture } from '@babylonjs/core/Materials/Textures/baseTexture';
import type { UniformBuffer } from '@babylonjs/core/Materials/uniformBuffer';
import type { Scene } from '@babylonjs/core/scene';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { bindKeyLight } from './uv/key_light';

export type Vec4 = [number, number, number, number];
export type ToonMode = 'opaque' | 'cutout' | 'transparent';

export interface ToonSource {
  keywords?: string[];
  textures?: Record<string, unknown>;
  floats: Record<string, number>;
  colors: Record<string, Vec4>;
}

export interface ToonTexture {
  texture: BaseTexture;
  transform: Vec4;
  srgb: boolean;
}

export interface ToonShader<Slot extends string> {
  name: string;
  prefix: string;
  textures: Record<Slot, string>;
  untransformed?: ReadonlySet<Slot>;
  values: string[];
  flags: string[];
  functions: string;
  main: string;
}

export interface ToonSettings<Slot extends string> {
  values: Record<string, Vec4>;
  flags: string[];
  slots: Slot[];
  textures: Record<string, ToonTexture>;
  hasSecondUV?: boolean;
}

export const WHITE: Vec4 = [1, 1, 1, 1];

export const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

export const toGamma = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

export function toonReader({ floats, colors }: ToonSource) {
  const raw = (name: string, fallback: Vec4) => colors[name] ?? fallback;
  return {
    f: (name: string, fallback = 0) => floats[name] ?? fallback,
    raw,
    color: (name: string, fallback: Vec4): Vec4 => {
      const [r, g, b, a] = raw(name, fallback);
      return [toLinear(r), toLinear(g), toLinear(b), a];
    },
    withW: ([r, g, b]: Vec4, w: number): Vec4 => [r, g, b, w],
  };
}

export const TOON_FUNCTIONS = `
float toonSat(float v) { return clamp(v, 0.0, 1.0); }
vec4 toonDecode(vec4 texel, float srgb) { return vec4(mix(texel.rgb, toLinearSpace(texel.rgb), srgb), texel.a); }
vec4 toonTexel(sampler2D source, vec2 uv, vec4 transform, float srgb) { return toonDecode(texture2D(source, uv * transform.xy + transform.zw), srgb); }
vec3 toonPerturb(vec3 n, vec3 position, vec2 uv, vec3 bump) {
vec3 dp1 = dFdx(position);
vec3 dp2 = dFdy(position);
vec2 duv1 = dFdx(uv);
vec2 duv2 = dFdy(uv);
vec3 dp2perp = cross(dp2, n);
vec3 dp1perp = cross(n, dp1);
float side = dot(dp1, dp2perp) < 0.0 ? -1.0 : 1.0;
vec3 t = (dp2perp * duv1.x + dp1perp * duv2.x) * side;
vec3 b = (dp2perp * duv1.y + dp1perp * duv2.y) * side;
float longest = max(dot(t, t), dot(b, b));
if (longest <= 0.0) return n;
float invmax = inversesqrt(longest);
return normalize(mat3(t * invmax, b * invmax, n) * bump);
}`;

export function toonSnippets<Slot extends string>(prefix: string, uv: string) {
  return {
    sample: (slot: Slot, at = uv) => `toonTexel(${prefix}${slot}Sampler, ${at}, ${prefix}${slot}ST, ${prefix}${slot}Srgb)`,
    ifTexture: (slot: Slot, code: string, otherwise = '') => `
#ifdef ${prefix.toUpperCase()}_TEX_${slot.toUpperCase()}
${code}
#else
${otherwise}
#endif`,
  };
}

const VECTORS = ['CameraBack', 'CameraUp', 'FaceFront'];
const FACE_FRONT = new Vector3(0, 0.25, 1).normalize();

const slotsOf = <Slot extends string>(shader: ToonShader<Slot>) => Object.keys(shader.textures) as Slot[];
const textureFlag = (prefix: string, slot: string) => `${prefix.toUpperCase()}_TEX_${slot.toUpperCase()}`;
const toonFlag = (prefix: string) => `${prefix.toUpperCase()}_TOON`;
const allFlags = <Slot extends string>(shader: ToonShader<Slot>) => [toonFlag(shader.prefix), ...shader.flags, ...slotsOf(shader).map((slot) => textureFlag(shader.prefix, slot))];

export class ToonPlugin<Slot extends string> extends MaterialPluginBase {
  private shader: ToonShader<Slot>;
  private values: Record<string, Vec4>;
  private active: Set<string>;
  private slots = new Map<Slot, ToonTexture>();
  private hasSecondUV: boolean;

  constructor(material: Material, shader: ToonShader<Slot>, { values, flags, slots, textures, hasSecondUV = false }: ToonSettings<Slot>) {
    super(material, shader.name, 200, Object.fromEntries(allFlags(shader).map((flag) => [flag, false])), false);
    this.shader = shader;
    this.values = values;
    this.hasSecondUV = hasSecondUV;
    const units = material.getScene().getEngine().getCaps().maxTexturesImageUnits;
    const maxPluginSlots = Math.max(0, units - 2);
    let bound = 0;
    for (const slot of slots) {
      const texture = textures[shader.textures[slot]];
      if (!texture) continue;
      if (slot !== 'Main') {
        if (bound >= maxPluginSlots) continue;
        bound++;
      }
      this.slots.set(slot, shader.untransformed?.has(slot) ? { ...texture, transform: [1, 1, 0, 0] } : texture);
    }
    this.active = new Set([toonFlag(shader.prefix), ...flags, ...[...this.slots.keys()].map((slot) => textureFlag(shader.prefix, slot))]);
    this._pluginManager._addPlugin(this);
    this._enable(true);
  }

  get baseColor() {
    const [r, g, b, a] = this.values.Color;
    return { r: toGamma(r), g: toGamma(g), b: toGamma(b), a };
  }

  set baseColor({ r, g, b, a }: { r: number; g: number; b: number; a: number }) {
    this.values = { ...this.values, Color: [toLinear(r), toLinear(g), toLinear(b), a] };
  }

  get mainTransform(): Vec4 {
    return this.slots.get('Main' as Slot)?.transform ?? [1, 1, 0, 0];
  }

  set mainTransform(transform: Vec4) {
    const main = this.slots.get('Main' as Slot);
    if (main) this.slots.set('Main' as Slot, { ...main, transform });
  }

  private get sampled() {
    return [...this.slots].filter(([slot]) => slot !== 'Main');
  }

  private get uniforms() {
    const { prefix, values } = this.shader;
    const slots = slotsOf(this.shader);
    return [
      ...[...values, 'KeyAt', 'KeyAxis'].map((name) => ({ name: `${prefix}${name}`, size: 4, type: 'vec4' })),
      ...slots.map((slot) => ({ name: `${prefix}${slot}ST`, size: 4, type: 'vec4' })),
      ...slots.map((slot) => ({ name: `${prefix}${slot}Srgb`, size: 1, type: 'float' })),
      ...VECTORS.map((name) => ({ name: `${prefix}${name}`, size: 3, type: 'vec3' })),
      { name: `${prefix}Clock`, size: 1, type: 'float' },
    ];
  }

  override getClassName() {
    return `${this.shader.name}Plugin`;
  }

  override prepareDefinesBeforeAttributes(defines: MaterialDefines) {
    defines._needNormals = true;
  }

  override prepareDefines(defines: MaterialDefines) {
    for (const flag of allFlags(this.shader)) defines[flag] = this.active.has(flag);
    if (this.hasSecondUV) defines.MAINUV2 = defines.UV2;
  }

  override isReadyForSubMesh() {
    return this.sampled.every(([, { texture }]) => texture.isReady());
  }

  override getSamplers(samplers: string[]) {
    for (const slot of slotsOf(this.shader)) if (slot !== 'Main') samplers.push(`${this.shader.prefix}${slot}Sampler`);
  }

  override getUniforms() {
    const uniforms = this.uniforms;
    return {
      ubo: uniforms,
      fragment: `#ifdef ${toonFlag(this.shader.prefix)}\n${uniforms.map(({ name, type }) => `uniform ${type} ${name};`).join('\n')}\n#endif`,
    };
  }

  override bindForSubMesh(buffer: UniformBuffer, scene: Scene) {
    const { prefix, values } = this.shader;
    for (const name of values) buffer.updateFloat4(`${prefix}${name}`, ...this.values[name]);
    for (const slot of slotsOf(this.shader)) {
      const texture = this.slots.get(slot);
      buffer.updateFloat4(`${prefix}${slot}ST`, ...(texture?.transform ?? ([1, 1, 0, 0] as Vec4)));
      buffer.updateFloat(`${prefix}${slot}Srgb`, texture?.srgb ? 1 : 0);
    }
    const camera = scene.activeCamera;
    bindKeyLight(buffer, camera, `${prefix}KeyAt`, `${prefix}KeyAxis`);
    buffer.updateVector3(`${prefix}CameraBack`, camera ? camera.getDirection(Vector3.Backward()) : Vector3.Backward());
    buffer.updateVector3(`${prefix}CameraUp`, camera ? camera.getDirection(Vector3.Up()) : Vector3.Up());
    buffer.updateVector3(`${prefix}FaceFront`, FACE_FRONT);
    buffer.updateFloat(`${prefix}Clock`, performance.now() / 1000);
    for (const [slot, { texture }] of this.sampled) buffer.setTexture(`${prefix}${slot}Sampler`, texture);
  }

  override getActiveTextures(active: BaseTexture[]) {
    for (const [, { texture }] of this.sampled) active.push(texture);
  }

  override hasTexture(texture: BaseTexture) {
    return this.sampled.some(([, slot]) => slot.texture === texture);
  }

  override getCustomCode(shaderType: string): Record<string, string> | null {
    if (shaderType !== 'fragment') return null;
    const { prefix, functions, main } = this.shader;
    const samplers = slotsOf(this.shader).filter((slot) => slot !== 'Main').map((slot) => `\n#ifdef ${textureFlag(prefix, slot)}\nuniform sampler2D ${prefix}${slot}Sampler;\n#endif`);
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `#ifdef ${toonFlag(prefix)}${samplers.join('')}${TOON_FUNCTIONS}${functions}\n#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: main,
    };
  }
}
