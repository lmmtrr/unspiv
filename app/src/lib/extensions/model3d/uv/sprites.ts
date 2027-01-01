import { Color3 } from "@babylonjs/core/Maths/math.color";
import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import { interpolate } from "./animation_interpolator";
import { resolvePointer, type ExternalRefIndex } from "./external_refs";
import { getRawPathId } from "./id_space";
import { child, isOn, num, type Json, type Rgba } from "./json_values";
import { gateOf } from "./property_tracks";
import { resolveTexture } from "./renderer_utils";
import { createSpriteMaterial, UNITY_BLEND } from "./sprite_material";
import { state } from "./state";
import type { BlendFactors } from "./texture_resolver";
import type { UnityMaterialInfo } from "./unity_toon";
import type { AnimationCurveKey, TextureMeta, UnityObject } from "./types";

type Pair = [number, number];
type SpriteSource = { texture: Json | null; rect: number[]; shift: number[]; rotation: number };
export type SpriteData = {
  path_id: string;
  raw_path_id?: string;
  sourceFileName?: string;
  unit: number;
  size: number[];
  offset: number[];
  border: number[];
  positions: number[][];
  uvs: number[][] | null;
  indices: number[];
  source: SpriteSource;
  key: string | null;
  atlas: Json | null;
  tag: string | null;
};
type AtlasData = { path_id: string; raw_path_id?: string; sourceFileName?: string; name: string; entries: Record<string, SpriteSource> };
export type SpriteImage = { sprite: SpriteData; source: SpriteSource; isOwnSource: boolean; texture: Texture; textureSize: Pair };
export type SpriteLook = { color: Rgba; flip: Pair; size: Pair };
export type SpriteField = { name: "color" | "flip" | "size"; axis: number } | { name: "image" };
export type SpriteTrack = {
  color: Array<AnimationCurveKey[] | undefined>;
  flip: Array<AnimationCurveKey[] | undefined>;
  size: Array<AnimationCurveKey[] | undefined>;
  image?: { keys: AnimationCurveKey[]; images: Array<SpriteImage | null | undefined> };
};
type Shape = { positions: number[]; uvs: number[]; indices: number[] };
type Lookup = {
  transformsByGo: Map<string, Json>;
  textures: Map<string, TextureMeta>;
  texturesByFile?: Map<string, Map<string, TextureMeta>>;
  externalRefs?: ExternalRefIndex;
};

const SLICED = 1;
const TILED = 2;
const MAX_TILES = 64;
const ROTATED = 4;
const LAYER_STEP = 100000;

const texelOf = ({ rect: [x, y, w, h], shift, rotation }: SpriteSource, px: number, py: number): Pair => {
  const [qx, qy] = [px - shift[0], py - shift[1]];
  if (rotation === ROTATED) return [x + qy, y + h - qx];
  return [x + (rotation & 1 ? w - qx : qx), y + (rotation & 2 ? h - qy : qy)];
};

const piecesOf = (total: number, pixels: number, low: number, high: number, unit: number, isTiled: boolean): Array<[number, number, number, number]> => {
  const fit = low + high > 0 ? Math.min(1, (total * unit) / (low + high)) : 1;
  const [start, end] = [(low / unit) * fit, total - (high / unit) * fit];
  const pieces: Array<[number, number, number, number]> = low > 0 ? [[0, start, 0, low]] : [];
  const center = pixels - low - high;
  const step = center / unit;
  if (end > start && center > 0) {
    const count = isTiled ? Math.ceil((end - start) / step - 1e-4) : 1;
    const tiles = count > MAX_TILES ? 1 : count;
    for (let i = 0; i < tiles; i++) {
      const from = start + i * step;
      const to = isTiled && tiles === count ? Math.min(end, from + step) : end;
      const used = isTiled && tiles === count ? (to - from) * unit : center;
      pieces.push([from, to, low, low + used]);
    }
  }
  if (high > 0) pieces.push([end, total, pixels - high, pixels]);
  return pieces;
};

export const shapeOf = ({ sprite, source, isOwnSource, textureSize: [width, height] }: Omit<SpriteImage, "texture">, mode: number, { size, flip }: Pick<SpriteLook, "size" | "flip">): Shape => {
  const unit = sprite.unit || 100;
  const pivot = [sprite.size[0] / 2 + sprite.offset[0], sprite.size[1] / 2 + sprite.offset[1]];
  const shape: Shape = { positions: [], uvs: [], indices: [] };
  const [signX, signY] = [flip[0] > 0.5 ? -1 : 1, flip[1] > 0.5 ? -1 : 1];
  const add = (x: number, y: number, px: number, py: number) => {
    const [u, v] = texelOf(source, px, py);
    shape.positions.push(x * signX, y * signY, 0);
    shape.uvs.push(u / width, v / height);
  };
  if (mode !== SLICED && mode !== TILED) {
    sprite.positions.forEach(([x, y]) => add(x, y, x * unit + pivot[0], y * unit + pivot[1]));
    if (isOwnSource && sprite.uvs) shape.uvs = sprite.uvs.flat();
    shape.indices = [...sprite.indices];
    return shape;
  }
  const [left, bottom, right, top] = sprite.border;
  const columns = piecesOf(size[0], sprite.size[0], left, right, unit, mode === TILED);
  const rows = piecesOf(size[1], sprite.size[1], bottom, top, unit, mode === TILED);
  const [originX, originY] = [(pivot[0] / sprite.size[0]) * size[0], (pivot[1] / sprite.size[1]) * size[1]];
  for (const [y0, y1, v0, v1] of rows) {
    for (const [x0, x1, u0, u1] of columns) {
      const first = shape.positions.length / 3;
      add(x0 - originX, y0 - originY, u0, v0);
      add(x1 - originX, y0 - originY, u1, v0);
      add(x1 - originX, y1 - originY, u1, v1);
      add(x0 - originX, y1 - originY, u0, v1);
      shape.indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
    }
  }
  return shape;
};

export class SpriteLibrary {
  private readonly sprites = new Map<string, SpriteData>();
  private readonly spritesByFile = new Map<string, Map<string, SpriteData>>();
  private readonly atlases = new Map<string, AtlasData>();
  private readonly atlasesByFile = new Map<string, Map<string, AtlasData>>();
  private readonly images = new Map<SpriteData, Promise<SpriteImage | null>>();

  constructor(objects: UnityObject[], private readonly lookup: Lookup, private readonly scene: Scene) {
    const index = <T extends SpriteData | AtlasData>(data: T, all: Map<string, T>, byFile: Map<string, Map<string, T>>) => {
      const file = String(data.sourceFileName ?? "");
      all.set(String(data.path_id), data);
      byFile.set(file, (byFile.get(file) ?? new Map<string, T>()).set(getRawPathId(data as never), data));
    };
    objects.forEach((obj) => {
      if (obj?.Sprite) index(obj.Sprite as never as SpriteData, this.sprites, this.spritesByFile);
      else if (obj?.SpriteAtlas) index(obj.SpriteAtlas as never as AtlasData, this.atlases, this.atlasesByFile);
    });
  }

  load(pointer: Json | null | undefined, owner: Json): Promise<SpriteImage | null> {
    const sprite = resolvePointer(this.lookup.externalRefs, pointer, owner, this.spritesByFile, this.sprites);
    if (!sprite) return Promise.resolve(null);
    const known = this.images.get(sprite) ?? this.open(sprite);
    this.images.set(sprite, known);
    return known;
  }

  private packedSource(sprite: SpriteData): { source: SpriteSource; owner: AtlasData } | null {
    const linked = resolvePointer(this.lookup.externalRefs, sprite.atlas, sprite as never as Json, this.atlasesByFile, this.atlases);
    const tagged = () => [...(this.atlasesByFile.get(String(sprite.sourceFileName ?? ""))?.values() ?? [])].find((atlas) => atlas.name === sprite.tag);
    const owner = linked ?? (sprite.tag ? tagged() : undefined);
    const source = sprite.key ? owner?.entries[sprite.key] : undefined;
    return owner && source && String(source.texture?.path_id ?? "0") !== "0" ? { source, owner } : null;
  }

  private async open(sprite: SpriteData): Promise<SpriteImage | null> {
    const packed = this.packedSource(sprite);
    const source = packed?.source ?? sprite.source;
    const owner = (packed?.owner ?? sprite) as never as Json;
    const meta = resolvePointer(this.lookup.externalRefs, source.texture, owner, this.lookup.texturesByFile, this.lookup.textures);
    const texture = await resolveTexture(meta, this.scene, state.textureCache, true).catch(() => null);
    if (!meta || !texture) return null;
    return { sprite, source, isOwnSource: !packed, texture, textureSize: [meta.m_Width || 1, meta.m_Height || 1] };
  }
}

const blendOf = (blend: BlendFactors | null | undefined): BlendFactors | null => {
  if (!blend) return null;
  if (blend.dst === UNITY_BLEND.one) return { src: UNITY_BLEND.srcAlpha, dst: UNITY_BLEND.one };
  return blend.src === UNITY_BLEND.one && blend.dst === UNITY_BLEND.oneMinusSrcAlpha ? null : blend;
};

const copyLook = ({ color, flip, size }: SpriteLook): SpriteLook => ({ color: [...color], flip: [...flip], size: [...size] });

const imageAt = (keys: AnimationCurveKey[], frame: number): number => Math.round((keys.findLast((key) => key.frame <= frame + 1e-3) ?? keys[0])?.value ?? 0);

export class SpriteLayer {
  private readonly material: StandardMaterial;
  readonly rest: SpriteLook;
  private shown = "";
  private image: SpriteImage;
  private readonly mode: number;
  private readonly tint: { r: number; g: number; b: number; a: number };

  constructor(readonly mesh: Mesh, readonly node: TransformNode, readonly library: SpriteLibrary, private readonly own: SpriteImage, renderer: Json, scene: Scene) {
    const slot = (renderer.textures as never as Array<{ blend?: BlendFactors | null; unity?: UnityMaterialInfo } | null> | undefined)?.[0];
    const { r, g, b, a } = child(renderer, "m_Color");
    const size = child(renderer, "m_Size");
    this.image = own;
    this.rest = { color: [num(r, 1), num(g, 1), num(b, 1), num(a, 1)], flip: [Number(isOn(renderer.m_FlipX ?? false)), Number(isOn(renderer.m_FlipY ?? false))], size: [num(size.x, 1), num(size.y, 1)] };
    this.mode = num(renderer.m_DrawMode);
    this.tint = slot?.unity?.colors?._Color ?? { r: 1, g: 1, b: 1, a: 1 };
    this.material = createSpriteMaterial(`sprite|${mesh.uniqueId}`, own.texture, blendOf(slot?.blend), scene);
    state.materialCache.set(this.material.name, this.material);
    mesh.material = this.material;
    this.draw(this.rest, own);
  }

  apply({ color, flip, size, image }: SpriteTrack, frame: number): void {
    const look = copyLook(this.rest);
    const read = (curves: Array<AnimationCurveKey[] | undefined>, into: number[]) =>
      curves.forEach((curve, i) => {
        if (curve) into[i] = interpolate(curve, frame) ?? into[i];
      });
    read(color, look.color);
    read(flip, look.flip);
    read(size, look.size);
    const swapped = image ? image.images[imageAt(image.keys, frame)] : this.own;
    this.draw(look, swapped === undefined ? this.image : swapped);
  }

  reset(): void {
    if (!this.mesh.isDisposed()) this.draw(this.rest, this.own);
  }

  private draw({ color: [r, g, b, a], flip, size }: SpriteLook, image: SpriteImage | null): void {
    this.material.emissiveColor = new Color3(r * this.tint.r, g * this.tint.g, b * this.tint.b);
    this.material.alpha = image ? Math.max(0, Math.min(1, a * this.tint.a)) : 0;
    const drawn = image ?? this.image;
    const key = `${drawn.sprite.sourceFileName}|${drawn.sprite.path_id}|${flip.map((v) => v > 0.5)}|${this.mode ? size : ""}`;
    this.image = drawn;
    if (key === this.shown) return;
    this.shown = key;
    if (this.material.diffuseTexture !== drawn.texture) this.material.diffuseTexture = drawn.texture;
    const data = new VertexData();
    Object.assign(data, shapeOf(drawn, this.mode, { size, flip }));
    data.applyToMesh(this.mesh, true);
    if (this.mesh.metadata?.originalSubMeshes) this.mesh.metadata.originalSubMeshes = [...this.mesh.subMeshes];
  }
}

export const collectSprites = (objects: UnityObject[], mainFiles: Set<string>): Json[] =>
  objects.flatMap((obj) => {
    const renderer = obj?.SpriteRenderer as Json | undefined;
    return renderer && mainFiles.has(String(renderer.sourceFileName ?? "")) ? [renderer] : [];
  });

export const createSpriteLayers = async (renderers: Json[], objects: UnityObject[], lookup: Lookup, transformNodes: Map<string, TransformNode>, scene: Scene): Promise<SpriteLayer[]> => {
  if (renderers.length === 0) return [];
  const library = new SpriteLibrary(objects, lookup, scene);
  const images = await Promise.all(renderers.map((renderer) => library.load(child(renderer, "m_Sprite"), renderer)));
  if (scene.isDisposed) return [];
  return renderers.flatMap((renderer, i) => {
    const transform = lookup.transformsByGo.get(String(child(renderer, "m_GameObject").path_id ?? ""));
    const node = transformNodes.get(String(transform?.path_id ?? ""));
    const image = images[i];
    if (!node || !image) return [];
    const mesh = new Mesh(node.name, scene);
    const isHidden = gateOf(node) !== null;
    const isDisabled = !isOn(renderer.m_Enabled ?? true);
    mesh.parent = node;
    mesh.hasVertexAlpha = false;
    mesh.alphaIndex = num(renderer.m_SortingLayer) * LAYER_STEP + num(renderer.m_SortingOrder);
    mesh.metadata = {
      isSprite: true,
      gameObjectId: node.metadata?.gameObjectId,
      rendererPathId: String(renderer.path_id ?? ""),
      transformPathId: String(transform?.path_id ?? ""),
      hiddenByObject: isHidden,
      rendererDisabled: isDisabled,
      rendererSource: { file: String(renderer.sourceFileName ?? ""), pathId: getRawPathId(renderer) },
    };
    const layer = new SpriteLayer(mesh, node, library, image, renderer, scene);
    mesh.setEnabled(!isHidden && !isDisabled);
    return [layer];
  });
};
