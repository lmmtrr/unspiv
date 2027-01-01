import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Node } from "@babylonjs/core/node";
import type { Material } from "@babylonjs/core/Materials/material";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { interpolate } from "./animation_interpolator";
import { EMISSION_COLOR, emissionOf } from "./emission";
import { paint, shownTint, type Tint } from "./material_tint";
import { computeCRC32, computeJoinedCRC32, utf8Bytes } from "./utils";
import { CONSTRAINT_KINDS, readConstraintField, type Constraint, type ConstraintField, type ConstraintKind, type ConstraintTrack } from "./constraints";
import type { SpriteField, SpriteLayer, SpriteTrack } from "./sprites";
import type { AnimationCurveKey, AnimationData } from "./types";
import type { Vec4 } from "../toonPlugin";
import { child, type Json } from "./json_values";

export type PropertyBinding = { path: number; kind: "active" | "enabled" | "material" | "constraint" | "lens" | "sprite"; sprite?: SpriteField; lens?: LensField; property?: MaterialProperty; target?: ConstraintTarget; keys: AnimationCurveKey[] };
export type LensField = "fov" | "roll";
export type ConstraintTarget = { kind: ConstraintKind; field: ConstraintField };
export type MaterialProperty = { hash: number; component: number };
export type UnityMaterialSource = {
  baseTexture: string;
  colors: Record<string, { r: number; g: number; b: number; a: number }>;
  blended: boolean;
  tint?: Tint | null;
};
export type VisibilityTrack = { curves: AnimationCurveKey[][]; revealed?: boolean };
export type MaterialTrack = {
  material: StandardMaterial;
  color: Array<AnimationCurveKey[] | undefined>;
  transform: Array<AnimationCurveKey[] | undefined>;
  glow: Array<AnimationCurveKey[] | undefined>;
  rest?: { glow?: Rgb; rgb: Rgb; alpha: number; texture: BaseTexture | null; lil?: { color: Rgb & { a?: number }; transform: Vec4 } };
  texture?: Texture;
};

type Rgb = { r: number; g: number; b: number };
type ColorPlugin = { baseColor: Rgb & { a?: number }; mainTransform?: Vec4 };

const MONO_BEHAVIOUR = 114;
const LENS_FIELDS: Record<string, LensField> = { "m_Lens.FieldOfView": "fov", "m_Lens.Dutch": "roll" };
const LENS_HASHES = new Map(Object.entries(LENS_FIELDS).map(([name, lens]) => [computeCRC32(name), lens]));
const GAME_OBJECT = 1;
const RENDERERS = new Set([23, 137]);
const SPRITE_RENDERER = 212;
const SPRITE_BINDING = 23;
const SPRITE_FIELDS: Record<string, SpriteField> = {
  "m_Color.r": { name: "color", axis: 0 },
  "m_Color.g": { name: "color", axis: 1 },
  "m_Color.b": { name: "color", axis: 2 },
  "m_Color.a": { name: "color", axis: 3 },
  m_FlipX: { name: "flip", axis: 0 },
  m_FlipY: { name: "flip", axis: 1 },
  "m_Size.x": { name: "size", axis: 0 },
  "m_Size.y": { name: "size", axis: 1 },
};
const SPRITE_HASHES = new Map(Object.entries(SPRITE_FIELDS).map(([name, field]) => [computeCRC32(name), field]));
const MATERIAL_BINDING = 22;
const HASH_MASK = 0x0fffffff;
const ACTIVE_HASH = computeCRC32("m_IsActive");
const ENABLED_HASH = computeCRC32("m_Enabled");
const CONSTRAINT_BINDING = 35;
const CONSTRAINT_FIELDS: Record<string, ConstraintField> = { m_Enabled: { name: "enabled" }, m_Active: { name: "active" }, m_Weight: { name: "weight" } };
const GLOW_HASH = computeCRC32(EMISSION_COLOR) & HASH_MASK;
const COMPONENTS: Record<string, number> = { r: 0, g: 1, b: 2, a: 3, x: 0, y: 1, z: 2, w: 3 };
const TYPE_IDS: Record<string, number> = { GameObject: GAME_OBJECT, MonoBehaviour: MONO_BEHAVIOUR, MeshRenderer: 23, SpriteRenderer: SPRITE_RENDERER, SkinnedMeshRenderer: 137, ...Object.fromEntries(Object.entries(CONSTRAINT_KINDS).map(([id, name]) => [name, Number(id)])) };
export const SCENE_ROOTS = new Set(["sceneRoot", "fileRoot"]);

export const gateOf = (node: TransformNode): TransformNode | null => {
  for (let at = node; at.parent && !SCENE_ROOTS.has(at.parent.name); at = at.parent as TransformNode) {
    if (at.metadata?.activeSelf === false) return at;
  }
  return null;
};

const typeOf = (value: unknown): number => TYPE_IDS[String(value)] ?? Number(value);

export const readHashedBinding = (
  { typeID, attribute, customType, path }: { typeID: unknown; attribute: unknown; customType: unknown; path: unknown },
  keys: AnimationCurveKey[],
): PropertyBinding | null => {
  const type = typeOf(typeID);
  const hash = Number(attribute) >>> 0;
  const at = Number(path ?? 0) >>> 0;
  const constraint = CONSTRAINT_KINDS[type];
  if (constraint) {
    const field = Number(customType) === CONSTRAINT_BINDING ? readConstraintField(hash) : hash === ENABLED_HASH ? CONSTRAINT_FIELDS.m_Enabled : null;
    return field && { path: at, kind: "constraint", target: { kind: constraint, field }, keys };
  }
  if (type === MONO_BEHAVIOUR) {
    const lens = LENS_HASHES.get(hash);
    return lens ? { path: at, kind: "lens", lens, keys } : null;
  }
  if (type === SPRITE_RENDERER) {
    const sprite: SpriteField | undefined = Number(customType) === SPRITE_BINDING ? { name: "image" } : SPRITE_HASHES.get(hash);
    if (sprite) return { path: at, kind: "sprite", sprite, keys };
    return hash === ENABLED_HASH ? { path: at, kind: "enabled", keys } : null;
  }
  if (type === GAME_OBJECT) return hash === ACTIVE_HASH ? { path: at, kind: "active", keys } : null;
  if (!RENDERERS.has(type)) return null;
  if (Number(customType) === MATERIAL_BINDING) {
    if (hash >>> 31) return null;
    return { path: at, kind: "material", property: { hash: hash & HASH_MASK, component: (hash >>> 28) & 3 }, keys };
  }
  return hash === ENABLED_HASH ? { path: at, kind: "enabled", keys } : null;
};

export const readNamedBinding = (classID: number, attribute: string, path: string, keys: AnimationCurveKey[]): PropertyBinding | null => {
  const at = path ? computeCRC32(path) : 0;
  const constraint = CONSTRAINT_KINDS[classID];
  if (constraint) {
    const field = CONSTRAINT_FIELDS[attribute];
    return field ? { path: at, kind: "constraint", target: { kind: constraint, field }, keys } : null;
  }
  if (classID === MONO_BEHAVIOUR) {
    const lens = LENS_FIELDS[attribute];
    return lens ? { path: at, kind: "lens", lens, keys } : null;
  }
  if (classID === SPRITE_RENDERER) {
    const sprite = SPRITE_FIELDS[attribute];
    if (sprite) return { path: at, kind: "sprite", sprite, keys };
    return attribute === "m_Enabled" ? { path: at, kind: "enabled", keys } : null;
  }
  if (classID === GAME_OBJECT) return attribute === "m_IsActive" ? { path: at, kind: "active", keys } : null;
  if (!RENDERERS.has(classID)) return null;
  if (attribute === "m_Enabled") return { path: at, kind: "enabled", keys };
  const match = /^material\.(.+)\.([rgbaxyzw])$/.exec(attribute);
  return match ? { path: at, kind: "material", property: { hash: computeCRC32(match[1]) & HASH_MASK, component: COMPONENTS[match[2]] }, keys } : null;
};

export const chainOf = (owner: Node): Node[] => {
  const chain: Node[] = [];
  for (let at: Node | null = owner; at && !SCENE_ROOTS.has(at.name); at = at.parent) chain.unshift(at);
  return chain;
};

const pathHashes = (chain: Node[], isAnimated: (node: Node) => boolean): Set<number> => {
  const names = chain.map((n) => utf8Bytes(n.name));
  const hashes = new Set(names.map((_, start) => computeJoinedCRC32(names, start)));
  if (chain.length === 1 || isAnimated(chain[chain.length - 1])) hashes.add(0);
  return hashes;
};

const materialsOf = (mesh: Mesh): StandardMaterial[] => {
  const material = mesh.material as (Material & { subMaterials?: Array<Material | null> }) | null;
  return (material?.subMaterials ?? [material]).filter((m): m is StandardMaterial => !!m?.metadata?.unityMaterial);
};

const colorNameOf = (material: StandardMaterial): string | null => {
  const { colors, tint } = material.metadata.unityMaterial as UnityMaterialSource;
  if (lilOf(material)) return "_Color";
  if (tint !== undefined && !pluginOf(material)) return tint?.name ?? null;
  return colors._BaseColor || !colors._Color ? "_BaseColor" : "_Color";
};

export const buildPropertyTracks = (
  bindings: PropertyBinding[],
  meshes: Mesh[],
  ownerOf: (mesh: Mesh) => Node | undefined,
  isAnimated: (node: Node) => boolean,
): Pick<AnimationData, "visibility" | "materials"> => {
  const visibility = new Map<Mesh, VisibilityTrack>();
  const materials = new Map<StandardMaterial, MaterialTrack>();
  if (bindings.length === 0) return { visibility, materials };
  const activeCurves = new Map(bindings.filter((b) => b.kind === "active").map((b) => [b.path, b.keys]));
  for (const mesh of meshes) {
    const owner = mesh.metadata?.isBest === false || mesh.metadata?.isOutlineHull ? undefined : ownerOf(mesh);
    if (!owner) continue;
    const chain = chainOf(owner);
    const own = pathHashes(chain, isAnimated);
    const curves: AnimationCurveKey[][] = [];
    let blocked = false;
    chain.forEach((node, depth) => {
      const hashes = depth === chain.length - 1 ? own : pathHashes(chain.slice(0, depth + 1), isAnimated);
      const path = [...hashes].find((h) => h !== 0 && activeCurves.has(h));
      if (path !== undefined) curves.push(activeCurves.get(path)!);
      else if (depth > 0 && node.metadata?.activeSelf === false) blocked = true;
    });
    const enabled = bindings.find((b) => b.kind === "enabled" && own.has(b.path));
    if (enabled) curves.push(enabled.keys);
    else if (mesh.metadata?.rendererDisabled) blocked = true;
    if (curves.length > 0 && !blocked) visibility.set(mesh, { curves });
    const properties = bindings.filter((b) => b.kind === "material" && own.has(b.path));
    if (properties.length === 0) continue;
    for (const material of materialsOf(mesh)) {
      const source = material.metadata.unityMaterial as UnityMaterialSource;
      const colorName = colorNameOf(material);
      const color = colorName ? computeCRC32(colorName) & HASH_MASK : null;
      const transform = computeCRC32(`${source.baseTexture}_ST`) & HASH_MASK;
      const track: MaterialTrack = materials.get(material) ?? { material, color: [], transform: [], glow: [] };
      for (const { property, keys } of properties) {
        if (property!.hash === color) track.color[property!.component] = keys;
        else if (property!.hash === transform && material.diffuseTexture) track.transform[property!.component] = keys;
        else if (property!.hash === GLOW_HASH && property!.component < 3 && emissionOf(material)) track.glow[property!.component] = keys;
      }
      if (track.color.length + track.transform.length + track.glow.length > 0) materials.set(material, track);
    }
  }
  return { visibility, materials };
};

export const buildConstraintTracks = (bindings: PropertyBinding[], constraints: Constraint[], isAnimated: (node: Node) => boolean): ConstraintTrack[] => {
  const wanted = bindings.filter((b) => b.kind === "constraint");
  if (wanted.length === 0) return [];
  return constraints.flatMap((constraint) => {
    const hashes = pathHashes(chainOf(constraint.node), isAnimated);
    return wanted.filter((b) => b.target!.kind === constraint.kind && hashes.has(b.path)).map((b) => ({ constraint, field: b.target!.field, keys: b.keys }));
  });
};

export const buildSpriteTracks = (bindings: PropertyBinding[], layers: SpriteLayer[], isAnimated: (node: Node) => boolean, clip: Json): Map<SpriteLayer, SpriteTrack> => {
  const tracks = new Map<SpriteLayer, SpriteTrack>();
  const wanted = bindings.filter((b) => b.kind === "sprite");
  if (wanted.length === 0) return tracks;
  const pointers = (child(clip, "m_ClipBindingConstant").pptrCurveMapping ?? []) as Json[];
  for (const layer of layers) {
    const hashes = pathHashes(chainOf(layer.node), isAnimated);
    const own = wanted.filter((b) => hashes.has(b.path));
    if (own.length === 0) continue;
    const track: SpriteTrack = { color: [], flip: [], size: [] };
    for (const { sprite, keys } of own) {
      if (sprite!.name !== "image") {
        track[sprite!.name][sprite!.axis] = keys;
        continue;
      }
      const images: NonNullable<SpriteTrack["image"]>["images"] = [];
      track.image = { keys, images };
      for (const at of new Set(keys.map((key) => Math.round(key.value)))) layer.library.load(pointers[at], clip).then((image) => (images[at] = image));
    }
    tracks.set(layer, track);
  }
  return tracks;
};

const setVisible = (mesh: Mesh, visible: boolean): void => {
  mesh.isVisible = visible;
  mesh.getChildMeshes(true).forEach((child) => {
    if (child.metadata?.isOutlineHull) child.isVisible = visible;
  });
};

const lilOf = (material: StandardMaterial): Required<ColorPlugin> | null => (material.pluginManager?.getPlugin("LilToon") ?? null) as Required<ColorPlugin> | null;

const pluginOf = (material: StandardMaterial): ColorPlugin | null =>
  lilOf(material) ?? (material.pluginManager?.getPlugin("UnityToon") ?? material.pluginManager?.getPlugin("LayeredToon") ?? null) as ColorPlugin | null;

const setColor = (material: StandardMaterial, color: Rgb): void => {
  const plugin = pluginOf(material);
  if (plugin) plugin.baseColor = { ...plugin.baseColor, ...color };
  else paint(material, color);
};

export const isCurveOn = (curve: AnimationCurveKey[], frame: number): boolean => (interpolate(curve, frame) ?? 1) > 0.5;

export const isEverVisible = (track: VisibilityTrack): boolean =>
  track.curves.every((curve) => curve.length === 0 || curve.some((key) => key.value > 0.5));

export const hasPropertyTracks = (data: AnimationData): boolean => !!data.visibility?.size || !!data.materials?.size || !!data.constraints?.length || !!data.sprites?.size || !!data.camera;

export const beginPropertyTracks = (data: AnimationData): void => {
  data.visibility?.forEach((track, mesh) => {
    track.revealed = !mesh.isEnabled(false) && !!(mesh.metadata?.hiddenByObject || mesh.metadata?.rendererDisabled);
    if (track.revealed) mesh.setEnabled(true);
  });
  data.materials?.forEach((track) => {
    const { material } = track;
    const { r, g, b } = pluginOf(material)?.baseColor ?? material.diffuseColor;
    track.rest = { glow: emissionOf(material)?.color, rgb: { r, g, b }, alpha: material.alpha, texture: material.diffuseTexture };
    const lil = lilOf(material);
    if (lil) track.rest.lil = { color: lil.baseColor, transform: lil.mainTransform };
    if (track.transform.length === 0 || lil) return;
    const source = material.diffuseTexture as Texture;
    const texture = source.clone();
    texture.name = source.name;
    texture.hasAlpha = source.hasAlpha;
    track.texture = texture;
    material.diffuseTexture = texture;
  });
};

export const applyPropertyTracks = (data: AnimationData, frame: number): void => {
  data.sprites?.forEach((track, layer) => layer.apply(track, frame));
  data.visibility?.forEach(({ curves }, mesh) => setVisible(mesh, curves.every((curve) => isCurveOn(curve, frame))));
  data.materials?.forEach(({ material, color, transform, glow, rest, texture }) => {
    if (!rest) return;
    const source = material.metadata.unityMaterial as UnityMaterialSource;
    if (color.length > 0) {
      const isToon = !!pluginOf(material);
      const stored = source.colors[colorNameOf(material) ?? ""] ?? { r: 1, g: 1, b: 1, a: 1 };
      const base = isToon || source.tint ? stored : { ...rest.rgb, a: stored.a };
      const tint = (isToon && source.colors._FinalTint) || { r: 1, g: 1, b: 1, a: 1 };
      const [r, g, b] = source.tint?.neutral ?? [1, 1, 1];
      const neutral = [r, g, b, 1];
      const at = (i: number, fallback: number) => {
        const value = color[i] ? interpolate(color[i]!, frame) : null;
        return value == null ? fallback : value / neutral[i];
      };
      setColor(material, shownTint({ r: at(0, base.r) * tint.r, g: at(1, base.g) * tint.g, b: at(2, base.b) * tint.b }, !isToon && !!source.tint?.hdr));
      const lil = lilOf(material);
      if (lil && color[3]) lil.baseColor = { ...lil.baseColor, a: at(3, base.a) };
      else if (source.blended && color[3]) material.alpha = Math.max(0, Math.min(1, at(3, base.a)));
    }
    if (glow.length > 0 && rest.glow) {
      const at = (i: number, fallback: number) => (glow[i] ? interpolate(glow[i]!, frame) : null) ?? fallback;
      emissionOf(material)!.color = { r: at(0, rest.glow.r), g: at(1, rest.glow.g), b: at(2, rest.glow.b) };
    }
    const at = (i: number) => (transform[i] ? interpolate(transform[i]!, frame) : null);
    if (rest.lil && transform.length > 0) lilOf(material)!.mainTransform = rest.lil.transform.map((value, i) => at(i) ?? value) as Vec4;
    if (!texture) return;
    texture.uScale = at(0) ?? texture.uScale;
    texture.vScale = at(1) ?? texture.vScale;
    texture.uOffset = at(2) ?? texture.uOffset;
    texture.vOffset = at(3) ?? texture.vOffset;
  });
};

export const resetPropertyTracks = (data: AnimationData | null): void => {
  data?.sprites?.forEach((_, layer) => layer.reset());
  data?.visibility?.forEach((track, mesh) => {
    if (mesh.isDisposed()) return;
    setVisible(mesh, true);
    if (track.revealed) mesh.setEnabled(false);
    track.revealed = false;
  });
  data?.materials?.forEach((track) => {
    if (!track.rest) return;
    setColor(track.material, track.rest.rgb);
    if (track.rest.lil) Object.assign(lilOf(track.material)!, { baseColor: track.rest.lil.color, mainTransform: track.rest.lil.transform });
    if (track.rest.glow) emissionOf(track.material)!.color = track.rest.glow;
    track.material.alpha = track.rest.alpha;
    track.material.diffuseTexture = track.rest.texture;
    track.texture?.dispose();
    track.texture = undefined;
    track.rest = undefined;
  });
};
