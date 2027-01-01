import { Scene } from "@babylonjs/core/scene";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { Bone } from "@babylonjs/core/Bones/bone";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import { Material } from "@babylonjs/core/Materials/material";
import { MorphTargetManager } from "@babylonjs/core/Morph/morphTargetManager";
import { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import { Constants } from "@babylonjs/core/Engines/constants";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { createRGBATexture } from "../../renderer_utils";
import { rememberUnrealRestPose } from "./animation";
import type { JSONValue, LoadedFile } from "../../types";
import { createHullMaterial, drawnLine } from "../../outline";
import { coversSurface } from "./outline_slot";
import { LevelFogPlugin, fogUniforms } from "./level_fog";
import { LevelLightPlugin, lightingFor } from "./level_light";
import type { UnrealLight, UnrealMesh, UnrealPlacement, UnrealSocket, UnrealTexture } from "./types";
import { unrealData } from "./file_data";
import { bakeCutout, bakeOverlayPixels, isLens, isUntexturedOverlay, overlayBlend, pickFlatColor, pickSurfaceMap, unpackSurfacePixels, type OverlayBlend, type SurfaceMap } from "./materials";
import { GLOW_UV_KIND, GlowPlugin } from "./glow";
import { MetalPlugin } from "./metal";
import { createRain, METAL_BEADS, WET_CLING_KIND, WetPlugin } from "../../wet/plugin";
import { computeWetCling, isClothWetTarget, pickCharacterSkinColor } from "./wetness";
import { isHairMaterial, skinMaterialRole, wetPattern, wetSettings, type Rgb } from "../../wet/settings";
import { sceneFacingYaw } from "./facing";
import { copyMatrices, frameOfCopies, isLevel, splitMirrored } from "./level";

const createSkeleton = (data: UnrealMesh, scene: Scene): Skeleton => {
  const skeleton = new Skeleton(`${data.name}_skeleton`, data.id, scene);
  const bones: Bone[] = [];
  const nodes: TransformNode[] = [];
  data.bones.forEach((b) => {
    const local = Matrix.Compose(
      new Vector3(...b.scale),
      new Quaternion(...b.rotation),
      new Vector3(...b.translation),
    );
    const parent = b.parent ?? -1;
    const bone = new Bone(b.name, skeleton, parent >= 0 ? bones[parent] : null, local);
    const node = new TransformNode(b.name, scene);
    node.position = new Vector3(...b.translation);
    node.rotationQuaternion = new Quaternion(...b.rotation);
    node.scaling = new Vector3(...b.scale);
    if (parent >= 0) node.parent = nodes[parent];
    rememberUnrealRestPose(node);
    bone.linkTransformNode(node);
    bones.push(bone);
    nodes.push(node);
  });
  return skeleton;
};

const OUTLINE_MATERIAL = /(^|_)OL(_|$)|outline|^MatLine/i;
const NO_LINE_MATERIAL = /no_?(out)?line/i;

const isOutlineSlot = ({ material, slot_name }: UnrealMesh["materials"][number]): boolean =>
  OUTLINE_MATERIAL.test(material?.split(/[./]/).pop() ?? "") || OUTLINE_MATERIAL.test(slot_name);

type TextureLookup = {
  get: (path: string | null | undefined, overlay?: OverlayBlend | null) => Texture | null;
  cutout: (path: string | null | undefined, mask: string | null | undefined) => Texture | null;
  surface: (map: SurfaceMap | null) => Texture | null;
  source: (path: string | null | undefined) => UnrealTexture | undefined;
};

const sceneResources = new WeakMap<Scene, Array<{ dispose: () => void }>>();

const trackResource = (scene: Scene, resource: { dispose: () => void }): void => {
  let list = sceneResources.get(scene);
  if (!list) {
    list = [];
    sceneResources.set(scene, list);
    scene.onDisposeObservable.addOnce(() => {
      const items = sceneResources.get(scene);
      sceneResources.delete(scene);
      items?.forEach((r) => r.dispose());
    });
  }
  list.push(resource);
};
const alphaCache = new WeakMap<UnrealTexture, boolean>();

const hasTranslucentPixels = (pixels: Uint8Array): boolean => {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] < 250) return true;
  }
  return false;
};

const createTextureLookup = (scene: Scene, files: LoadedFile[]): TextureLookup => {
  const sources = new Map<string, UnrealTexture>();
  files.forEach((f) => unrealData(f)?.textures.forEach((t) => sources.set(t.path, t)));
  const created = new Map<string, Texture>();
  const get = (path: string | null | undefined, overlay: OverlayBlend | null = null): Texture | null => {
    if (!path) return null;
    const key = overlay ? `${path}:${overlay}` : path;
    const cached = created.get(key);
    if (cached) return cached;
    const src = sources.get(path);
    if (!src) return null;
    let hasAlpha = alphaCache.get(src);
    if (hasAlpha === undefined) {
      hasAlpha = hasTranslucentPixels(src.pixels);
      alphaCache.set(src, hasAlpha);
    }
    const name = path.split("/").pop() || path;
    const texture = createRGBATexture(
      overlay ? bakeOverlayPixels(src.pixels, overlay) : src.pixels,
      src.width,
      src.height,
      name,
      scene,
      Texture.TRILINEAR_SAMPLINGMODE,
    );
    texture.hasAlpha = hasAlpha && !overlay;
    texture.wrapU = Texture.WRAP_ADDRESSMODE;
    texture.wrapV = Texture.WRAP_ADDRESSMODE;
    created.set(key, texture);
    trackResource(scene, texture);
    return texture;
  };
  const cutouts = new Map<string, Texture | null>();
  const cutout = (path: string | null | undefined, mask: string | null | undefined): Texture | null => {
    const src = path && sources.get(path);
    const cover = mask && sources.get(mask);
    if (!src || !cover || get(path)?.hasAlpha) return null;
    const key = `${path}:${mask}`;
    const cached = cutouts.get(key);
    if (cached !== undefined) return cached;
    const baked = bakeCutout(src, cover);
    const texture = baked && createRGBATexture(baked.pixels, baked.width, baked.height, path.split("/").pop()!, scene, Texture.TRILINEAR_SAMPLINGMODE);
    if (texture) {
      texture.hasAlpha = true;
      texture.wrapU = Texture.WRAP_ADDRESSMODE;
      texture.wrapV = Texture.WRAP_ADDRESSMODE;
      trackResource(scene, texture);
    }
    cutouts.set(key, texture);
    return texture;
  };
  const surfaces = new Map<string, Texture | null>();
  const surface = (map: SurfaceMap | null): Texture | null => {
    const src = map && sources.get(map.texture);
    if (!src) return null;
    const cached = surfaces.get(map.texture);
    if (cached !== undefined) return cached;
    const pixels = unpackSurfacePixels(src.pixels, map.channels);
    const texture = pixels && createRGBATexture(pixels, src.width, src.height, map.texture.split("/").pop()!, scene, Texture.TRILINEAR_SAMPLINGMODE);
    if (texture) {
      texture.wrapU = Texture.WRAP_ADDRESSMODE;
      texture.wrapV = Texture.WRAP_ADDRESSMODE;
      trackResource(scene, texture);
    }
    surfaces.set(map.texture, texture);
    return texture;
  };
  return { get, cutout, surface, source: (path) => (path ? sources.get(path) : undefined) };
};

const TRANSLUCENT_ALPHA = 250;

const texelAt = (tex: UnrealTexture, u: number, v: number, channel: number): number => {
  const x = Math.min(tex.width - 1, Math.floor((u - Math.floor(u)) * tex.width));
  const y = Math.min(tex.height - 1, Math.floor((v - Math.floor(v)) * tex.height));
  return tex.pixels[(y * tex.width + x) * 4 + channel];
};

const DEPTH_WRITE_MAX_RATIO = 0.5;
const INVISIBLE_ALPHA = 8;
const HIGHLIGHT_MIN_RATIO = 0.9;

const texelRatioBelow = (data: UnrealMesh, materialIndex: number, tex: UnrealTexture, limit: number): number => {
  const { uvs, indices } = data;
  let low = 0;
  let all = 0;
  const sample = (u: number, v: number) => {
    if (texelAt(tex, u, v, 3) < limit) low++;
    all++;
  };
  for (const section of data.sections) {
    if (section.material_index !== materialIndex) continue;
    const end = section.first_index + section.index_count;
    for (let t = section.first_index; t + 2 < end; t += 3) {
      let cu = 0;
      let cv = 0;
      for (let k = 0; k < 3; k++) {
        const i = indices[t + k];
        sample(uvs[i * 2], uvs[i * 2 + 1]);
        cu += uvs[i * 2] / 3;
        cv += uvs[i * 2 + 1] / 3;
      }
      sample(cu, cv);
    }
  }
  return all > 0 ? low / all : 0;
};

const createMaterials = (
  data: UnrealMesh,
  scene: Scene,
  textures: TextureLookup,
  skinColor: Rgb | null,
  lights: UnrealLight[],
  drawsLines = false,
): MultiMaterial => {
  const lighting = lights.length > 0 ? lightingFor(lights, data.channels ?? undefined) : null;
  const multi = new MultiMaterial(`${data.name}_materials`, scene);
  trackResource(scene, multi);
  data.materials.forEach((slot, i) => {
    const name = slot.material?.split(/[./]/).pop() || slot.slot_name || `Material ${i + 1}`;
    const isOutline = isOutlineSlot(slot);
    const line = isOutline ? textures.get(slot.lineColor) : null;
    if (isOutline && !NO_LINE_MATERIAL.test(name) && coversSurface(data, i)) {
      const hull = createHullMaterial(scene, name, { unit: "pixels", width: 1, color: line ? Color3.White() : Color3.Black(), texture: line ?? undefined });
      hull.metadata = { ...hull.metadata, isOutline: true };
      trackResource(scene, hull);
      multi.subMaterials.push(hull);
      return;
    }
    const mat = new StandardMaterial(name, scene);
    trackResource(scene, mat);
    mat.specularColor = new Color3(0.05, 0.05, 0.05);
    const info = slot.info;
    if (isOutline) {
      mat.diffuseColor = Color3.Black();
      mat.disableLighting = true;
      mat.cullBackFaces = false;
      if (NO_LINE_MATERIAL.test(name)) mat.disableColorWrite = mat.disableDepthWrite = true;
      else mat.metadata = { isOutline: true };
      if (line) mat.emissiveTexture = line;
      multi.subMaterials.push(mat);
      return;
    }
    const overlay = overlayBlend(info);
    const base = textures.cutout(slot.baseColor, slot.cutout) ?? textures.get(slot.baseColor, overlay);
    if (base) {
      mat.diffuseTexture = base;
      mat.diffuseColor = Color3.White();
    } else {
      const flat = info && !overlay ? pickFlatColor(info) : null;
      const hue = (i * 0.61803398875) % 1;
      mat.diffuseColor = flat ? new Color3(...flat.color) : Color3.FromHSV(hue * 360, 0.15, 0.95);
      if (flat && flat.opacity < 1) {
        mat.alpha = flat.opacity;
        mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
      }
    }
    if (isUntexturedOverlay(info)) mat.disableColorWrite = mat.disableDepthWrite = true;
    if (info?.two_sided) mat.backFaceCulling = false;
    if (base && overlay) {
      mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
      mat.alphaMode = overlay === "additive" ? Constants.ALPHA_ADD : Constants.ALPHA_MULTIPLY;
      mat.disableDepthWrite = true;
      mat.specularColor = Color3.Black();
    } else if (base && info?.blend_mode === "BLEND_Masked" && base.hasAlpha) {
      mat.transparencyMode = Material.MATERIAL_ALPHATEST;
      mat.useAlphaFromDiffuseTexture = true;
      mat.alphaCutOff = info.opacity_mask_clip_value ?? 0.3333;
    } else if (base && info?.blend_mode === "BLEND_Translucent" && base.hasAlpha) {
      const source = textures.source(slot.baseColor)!;
      const lens = isLens(info);
      const ratio = texelRatioBelow(data, i, source, TRANSLUCENT_ALPHA);
      if (lens && texelRatioBelow(data, i, source, INVISIBLE_ALPHA) >= HIGHLIGHT_MIN_RATIO) {
        mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
        mat.forceDepthWrite = true;
        mat.disableLighting = true;
        mat.emissiveColor = Color3.White();
      } else if (ratio > 0) {
        mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
        mat.useAlphaFromDiffuseTexture = true;
        mat.forceDepthWrite = ratio < DEPTH_WRITE_MAX_RATIO;
      } else {
        mat.transparencyMode = Material.MATERIAL_OPAQUE;
        mat.disableDepthWrite = lens;
      }
    } else if (base) {
      mat.transparencyMode = Material.MATERIAL_OPAQUE;
    }
    if (base && (overlay === "modulate" || (overlay && info?.shading_model === "MSM_Unlit"))) {
      mat.disableLighting = true;
      mat.emissiveColor = Color3.White();
    } else if (info?.shading_model === "MSM_Unlit" && base) {
      mat.disableLighting = true;
      mat.emissiveTexture = base;
    }
    const surfaceMap = base && info && !overlay && !mat.disableLighting ? pickSurfaceMap(info) : null;
    const surface = textures.surface(surfaceMap);
    if (surface) new MetalPlugin(mat, surface);
    const glows = (slot.glows ?? []).flatMap((glow) => {
      const texture = textures.get(glow.texture);
      return texture ? [{ ...glow, texture }] : [];
    });
    if (glows.length > 0 && !overlay) new GlowPlugin(mat, glows);
    if (lighting && !overlay && !mat.disableLighting) new LevelLightPlugin(mat, lighting);
    const canWet = Boolean(!data.copies && base && info && !overlay && !mat.disableLighting && mat.transparencyMode !== Material.MATERIAL_ALPHABLEND);
    if (canWet) {
      const role = skinMaterialRole(slot.slot_name, slot.material, slot.info);
      const hair = isHairMaterial(slot.slot_name, slot.material, slot.info);
      const clothSkin = skinColor && isClothWetTarget(data, slot) ? skinColor : null;
      const metal = surface && surfaceMap ? textures.source(surfaceMap.texture) : undefined;
      const metalAt = metal && surfaceMap ? (u: number, v: number) => texelAt(metal, u, v, surfaceMap.channels[0]) / 255 : null;
      new WetPlugin(mat, wetSettings(role !== null || hair, wetPattern(role, hair), metalAt ? METAL_BEADS : 0), { skin: clothSkin, metalAt });
    }
    mat.metadata = { unrealMaterial: info ?? null, unityOutline: drawsLines && !data.isStatic && !data.copies ? drawnLine(mat) : null };
    multi.subMaterials.push(mat);
  });
  return multi;
};

const createMorphTargets = (data: UnrealMesh, mesh: Mesh, scene: Scene): void => {
  if (data.morphNames.length === 0) return;
  const manager = new MorphTargetManager(scene);
  manager.areUpdatesFrozen = true;
  let offset = 0;
  data.morphNames.forEach((name, i) => {
    const positions = new Float32Array(data.positions);
    const normals = new Float32Array(data.normals);
    const touched: number[] = [];
    for (let k = 0; k < data.morphCounts[i]; k++, offset += 7) {
      const v = data.morphData[offset] * 3;
      for (let c = 0; c < 3; c++) {
        positions[v + c] += data.morphData[offset + 1 + c];
        normals[v + c] += data.morphData[offset + 4 + c];
      }
      touched.push(v);
    }
    for (const v of touched) {
      const len = Math.hypot(normals[v], normals[v + 1], normals[v + 2]) || 1;
      normals[v] /= len;
      normals[v + 1] /= len;
      normals[v + 2] /= len;
    }
    const target = new MorphTarget(name, 0, scene);
    target.setPositions(positions);
    target.setNormals(normals);
    manager.addTarget(target);
  });
  manager.areUpdatesFrozen = false;
  mesh.morphTargetManager = manager;
};

const buildMesh = (
  data: UnrealMesh,
  scene: Scene,
  textures: TextureLookup,
  skinColor: Rgb | null,
  lights: UnrealLight[],
  drawsLines: boolean,
): Mesh => {
  const mesh = new Mesh(data.name, scene);
  mesh.alwaysSelectAsActiveMesh = true;
  const vertexData = new VertexData();
  vertexData.positions = data.positions;
  vertexData.normals = data.normals;
  vertexData.uvs = data.uvs;
  vertexData.indices = data.indices;
  if (!data.isStatic) {
    vertexData.matricesIndices = Float32Array.from(data.skinIndices);
    vertexData.matricesWeights = data.skinWeights;
  }
  vertexData.applyToMesh(mesh);
  if (data.uvs2?.length && data.materials.some((slot) => slot.glows?.length)) mesh.setVerticesData(GLOW_UV_KIND, data.uvs2, false, 2);
  if (!data.isStatic) {
    mesh.skeleton = createSkeleton(data, scene);
    createMorphTargets(data, mesh, scene);
    mesh.numBoneInfluencers = 4;
    if (skinColor && data.materials.some((slot) => isClothWetTarget(data, slot))) {
      const cling = computeWetCling(data.bones, data.positions, data.skinIndices, data.skinWeights);
      if (cling) mesh.setVerticesData(WET_CLING_KIND, cling, false, 1);
    }
  }
  mesh.material = createMaterials(data, scene, textures, skinColor, lights, drawsLines);
  const rain = createRain(mesh, () => ({ ...data, skinIndices: data.isStatic ? null : data.skinIndices }), scene);
  if (rain) trackResource(scene, rain);
  const vertexCount = data.positions.length / 3;
  mesh.subMeshes = [];
  data.sections.forEach((section, i) => {
    const sub = new SubMesh(
      section.material_index,
      0,
      vertexCount,
      section.first_index,
      section.index_count,
      mesh,
    );
    const slot = data.materials[section.material_index];
    (sub as SubMesh & { friendlyName?: string }).friendlyName = slot?.slot_name || `Section ${i + 1}`;
  });
  mesh.metadata = {
    rendererPathId: data.id,
    unrealPath: data.path,
    unrealVersion: data.version,
    unrealSkeleton: data.skeleton?.split(".")[0] ?? null,
    unrealPhysicsBones: data.physicsBones,
  };
  return mesh;
};

const buildCopies = (data: UnrealMesh, scene: Scene, textures: TextureLookup, lights: UnrealLight[]): Mesh[] =>
  splitMirrored(copyMatrices(data.copies!)).map(({ matrices, mirrored }) => {
    const mesh = buildMesh(data, scene, textures, null, lights, false);
    if (mirrored) mesh.scaling.x = -1;
    mesh.thinInstanceSetBuffer("matrix", matrices, 16, true);
    mesh.thinInstanceRefreshBoundingInfo(true);
    return mesh;
  });

type BuiltMesh = { data: UnrealMesh; mesh: Mesh };

const absoluteRotation = (data: UnrealMesh, index: number): Quaternion => {
  let q = Quaternion.Identity();
  for (let i = index; i >= 0; i = data.bones[i].parent ?? -1) {
    q = new Quaternion(...data.bones[i].rotation).multiply(q);
  }
  return q;
};

const socketKeyMatches = (socketName: string, meshName: string): boolean => {
  const key = socketName.toLowerCase().replace(/^socket_?/, "");
  return key.length > 0 && meshName.includes(key);
};

const HEAD_BONE = /(^|[-_ ])head$/i;
const HEAD_PART = /face|head/i;
const HEAD_SOCKET_BONE = /^socket[-_ ]?(head|face)$/i;
const UPRIGHT_MIN_W = 0.92;

const isUpright = (q: Quaternion): boolean => Math.abs(q.w) >= UPRIGHT_MIN_W;

const uprightOffset = (data: UnrealMesh, index: number): Quaternion | null => {
  const abs = absoluteRotation(data, index);
  return isUpright(abs) ? null : Quaternion.Inverse(abs);
};

const setTransform = (mesh: Mesh, at: Pick<UnrealPlacement, "translation" | "rotation" | "scale">): void => {
  mesh.position = new Vector3(...at.translation);
  mesh.rotationQuaternion = new Quaternion(...at.rotation);
  mesh.scaling = new Vector3(...at.scale);
};

const applyPlacement = (built: BuiltMesh[], mesh: Mesh, placement: UnrealPlacement): boolean => {
  if (placement.host) {
    const host = built.find((h) => h.data.path === placement.host)?.mesh;
    const bone = host?.skeleton?.bones.find((b) => b.name === placement.bone);
    if (!host || !bone) return false;
    mesh.attachToBone(bone, host);
    mesh.metadata.attachedTo = `${host.name}:${bone.name}`;
  }
  setTransform(mesh, placement);
  return true;
};

const attachToSockets = (
  built: BuiltMesh[],
  looseSockets: UnrealSocket[],
  animatedSkeletons: Set<string>,
): void => {
  const rank = (h: BuiltMesh) =>
    (animatedSkeletons.has(h.mesh.metadata?.unrealSkeleton) ? 2 : 0) + (h.mesh.isEnabled() ? 1 : 0);
  built.forEach(({ data, mesh }) => {
    if (data.copies || (data.placement && applyPlacement(built, mesh, data.placement))) return;
    const rootBone = data.bones[0]?.name;
    const meshName = data.name.toLowerCase();
    const hosts = built
      .filter((h) => h.mesh !== mesh && h.mesh.skeleton && !h.data.bones.some((b) => b.name === rootBone))
      .sort((a, b) => rank(b) - rank(a));
    const attach = (host: BuiltMesh, boneName: string, label: string): Bone | null => {
      const bone = host.mesh.skeleton!.bones.find((b) => b.name === boneName);
      if (!bone) return null;
      mesh.attachToBone(bone, host.mesh);
      mesh.metadata.attachedTo = `${host.data.name}:${label}`;
      return bone;
    };
    for (const host of hosts) {
      const socket =
        host.data.sockets.find((s) => socketKeyMatches(s.name, meshName)) ??
        looseSockets.find(
          (s) => socketKeyMatches(s.name, meshName) && host.data.bones.some((b) => b.name === s.bone),
        );
      if (socket && attach(host, socket.bone, socket.name)) return setTransform(mesh, socket);
    }
    if (!HEAD_PART.test(meshName)) return;
    const isHeadSocket = (name: string) =>
      HEAD_SOCKET_BONE.test(name) || (/^socket/i.test(name) && socketKeyMatches(name, meshName));
    for (const host of hosts) {
      const candidates = host.data.bones
        .map((b, index) => ({ name: b.name, index }))
        .filter((b) => isHeadSocket(b.name))
        .sort((a, b) => Number(socketKeyMatches(b.name, meshName)) - Number(socketKeyMatches(a.name, meshName)));
      const socketBone = candidates[0];
      if (socketBone && attach(host, socketBone.name, socketBone.name)) {
        const offset = uprightOffset(host.data, socketBone.index);
        if (offset) mesh.rotationQuaternion = offset;
        return;
      }
    }
    for (const host of hosts) {
      const headIndex = host.data.bones.findIndex((b) => HEAD_BONE.test(b.name));
      if (headIndex < 0) continue;
      if (attach(host, host.data.bones[headIndex].name, `${host.data.bones[headIndex].name} (approximate)`)) {
        mesh.rotationQuaternion = Quaternion.Inverse(absoluteRotation(host.data, headIndex));
        console.warn(
          `[unreal] No socket found for ${data.name}; placed on ${host.data.name}'s head bone. ` +
            "Load the Skeleton asset that defines its socket for the exact position.",
        );
        return;
      }
    }
  });
};

export const buildUnrealMeshes = (scene: Scene, files: LoadedFile[]): Mesh[] => {
  const prev = sceneResources.get(scene);
  if (prev) {
    prev.forEach((r) => r.dispose());
    prev.length = 0;
  }
  const textures = createTextureLookup(scene, files);
  const activeMeshes = files.flatMap((f) => unrealData(f)?.meshes ?? []);
  const skinColor = pickCharacterSkinColor(activeMeshes, textures.source);
  const drawsLines = !activeMeshes.some((m) => m.materials.some(isOutlineSlot));
  const built: BuiltMesh[] = [];
  const looseSockets: UnrealSocket[] = [];
  files.forEach((file) => {
    const ue = unrealData(file);
    if (!ue) return;
    looseSockets.push(...ue.sockets);
    const lights = ue.lights ?? [];
    const fog = ue.fog ? fogUniforms(ue.fog, lights) : null;
    ue.meshes.forEach((data) => {
      const part = file.objects
        .map((obj) => (obj?.SkinnedMeshRenderer ?? obj?.MeshRenderer) as Record<string, JSONValue> | undefined)
        .find((r) => r && (r.raw_path_id ?? r.path_id) === data.id);
      if (!part) return;
      const meshes = data.copies ? buildCopies(data, scene, textures, lights) : [buildMesh(data, scene, textures, skinColor, lights, drawsLines)];
      for (const mesh of meshes) {
        mesh.metadata.rendererPathId = String(part.path_id);
        mesh.setEnabled(part.m_Enabled !== false);
        if (fog) (mesh.material as MultiMaterial).subMaterials.forEach((part) => part && new LevelFogPlugin(part, fog));
        built.push({ data, mesh });
      }
    });
  });
  const animatedSkeletons = new Set(
    files.flatMap((f) => (unrealData(f)?.animations ?? []).map((a) => a.skeleton ?? "")),
  );
  attachToSockets(built, looseSockets, animatedSkeletons);
  const level = isLevel(activeMeshes);
  const frame = level ? frameOfCopies(activeMeshes) : null;
  if (frame) built.forEach(({ mesh }) => (mesh.metadata.frame = frame));
  const yaw = level ? 0 : sceneFacingYaw(built.filter(({ data }) => !data.isStatic).map(({ data }) => data.bones));
  built.forEach(({ mesh }) => {
    if (yaw !== 0 && !mesh.parent) {
      const facing = Quaternion.RotationAxis(Vector3.Up(), -yaw);
      mesh.position = mesh.position.applyRotationQuaternion(facing);
      mesh.rotationQuaternion = facing.multiply(mesh.rotationQuaternion ?? Quaternion.Identity());
    }
  });
  return built.map((b) => b.mesh);
};
