import type { Scene } from "@babylonjs/core/scene";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { MultiMaterial } from "@babylonjs/core/Materials/multiMaterial";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { Observer } from "@babylonjs/core/Misc/observable";

import type { OutlineWidthUnit, PaintedOutline } from "./unity_toon";
import { copyStencil } from "../unityState";
import { VERTEX_OUTLINE, UNITY_COLOR_KIND, UNITY_TANGENT_KIND } from "./layered_toon";

const OUTLINE_PIXELS_PER_UNIT = 0.6;
const MIN_SCREEN_SHARE = 1 / 600;
const PUSH_NEAR_PLANE = 0.1;
const DRAWN_LINE_SHADE = 0.3;

export interface UnityOutline {
  unit: OutlineWidthUnit;
  width: number;
  color: Color3;
  fixedWidth?: number;
  texture?: Texture;
  isTextureSquared?: boolean;
  widthMask?: Texture;
  cutoff?: number;
  painted?: PaintedOutline;
}

export const drawnLine = (mat: StandardMaterial): UnityOutline | null => {
  const isBlended = mat.transparencyMode === Material.MATERIAL_ALPHABLEND && !mat.metadata?.softDepth;
  if (isBlended || mat.disableDepthWrite) return null;
  const texture = mat.diffuseTexture instanceof Texture ? mat.diffuseTexture : undefined;
  const cutoff = mat.transparencyMode === Material.MATERIAL_ALPHATEST ? mat.alphaCutOff : undefined;
  return { unit: "pixels", width: 1, color: (texture ? Color3.White() : mat.diffuseColor).scale(DRAWN_LINE_SHADE), texture, cutoff };
};

export const getMaterialOutline = (
  material: Material | null | undefined,
): UnityOutline | null => {
  const outline = material?.metadata?.unityOutline as UnityOutline | undefined;
  if (!outline) return null;
  const { softDepth } = material!.metadata as { softDepth?: boolean };
  return softDepth ?? material!.alpha >= 1 ? outline : null;
};

class OutlineHullPlugin extends MaterialPluginBase {
  public unit: OutlineWidthUnit = "pixels";
  public width = 0;
  public color = new Color3();
  public fixedWidth = 0;
  public cutoff = 0;
  public textured = false;
  public squared = false;
  public widthMask: Texture | null = null;
  public painted: PaintedOutline | null = null;

  constructor(material: Material) {
    super(material, "UnityOutlineHull", 300, {
      UNITY_OUTLINE_HULL: false,
      UNITY_OUTLINE_VERTEX: false,
      UNITY_OUTLINE_TEXTURE: false,
      UNITY_OUTLINE_SQUARED: false,
      UNITY_OUTLINE_MASK: false,
      UNITY_OUTLINE_PAINTED: false,
      UNITY_OUTLINE_PROJECTED: false,
      UNITY_OUTLINE_WEIGHTED: false,
    });
    this._enable(true);
  }

  public override getClassName(): string {
    return "OutlineHullPlugin";
  }

  private usesVertexAttributes(mesh: AbstractMesh | undefined): boolean {
    return (
      this.unit === "vertex" &&
      !!mesh?.isVerticesDataPresent(UNITY_COLOR_KIND) &&
      !!mesh?.isVerticesDataPresent(UNITY_TANGENT_KIND)
    );
  }

  private usesWeights(mesh: AbstractMesh | undefined): boolean {
    return !!this.painted && !!mesh?.isVerticesDataPresent(UNITY_COLOR_KIND);
  }

  public override prepareDefinesBeforeAttributes(defines: MaterialDefines): void {
    defines._needNormals = true;
  }

  public override prepareDefines(
    defines: MaterialDefines,
    scene: Scene,
    mesh: AbstractMesh,
  ): void {
    defines["UNITY_OUTLINE_HULL"] = true;
    defines["UNITY_OUTLINE_VERTEX"] = this.usesVertexAttributes(mesh);
    defines["UNITY_OUTLINE_TEXTURE"] = this.textured;
    defines["UNITY_OUTLINE_SQUARED"] = this.squared;
    defines["UNITY_OUTLINE_MASK"] = !!this.widthMask;
    defines["UNITY_OUTLINE_PAINTED"] = !!this.painted;
    defines["UNITY_OUTLINE_PROJECTED"] = !!this.painted?.isProjected;
    defines["UNITY_OUTLINE_WEIGHTED"] = this.usesWeights(mesh);
  }

  public override isReadyForSubMesh(): boolean {
    return !this.widthMask || this.widthMask.isReady();
  }

  public override getSamplers(samplers: string[]): void {
    samplers.push("outlineMaskSampler");
  }

  public override getAttributes(
    attributes: string[],
    scene: Scene,
    mesh: AbstractMesh,
  ): void {
    if (this.usesVertexAttributes(mesh))
      attributes.push(UNITY_COLOR_KIND, UNITY_TANGENT_KIND);
    else if (this.usesWeights(mesh)) attributes.push(UNITY_COLOR_KIND);
  }

  public override getUniforms() {
    return {
      ubo: [
        { name: "outlineOffset", size: 1, type: "float" },
        { name: "outlineColor", size: 3, type: "vec3" },
        { name: "outlineCutoff", size: 1, type: "float" },
        { name: "outlinePaint", size: 4, type: "vec4" },
        { name: "outlineDepth", size: 1, type: "float" },
      ],
      vertex: `#ifdef UNITY_OUTLINE_HULL
uniform float outlineOffset;
uniform vec4 outlinePaint;
uniform float outlineDepth;
#endif`,
      fragment: `#ifdef UNITY_OUTLINE_HULL
uniform vec3 outlineColor;
uniform float outlineCutoff;
#endif`,
    };
  }

  public override bindForSubMesh(
    uniformBuffer: UniformBuffer,
    scene: Scene,
    engine: AbstractEngine,
    subMesh: SubMesh,
  ): void {
    const camera = scene.activeCamera;
    let offset = this.unit === "world" ? this.width : 0;
    const world = subMesh.getMesh().getWorldMatrix();
    const scale = Vector3.TransformNormal(Vector3.Up(), world).length() || 1;
    const center = subMesh.getMesh().getBoundingInfo().boundingSphere.centerWorld;
    const reach = camera ? Vector3.Distance(camera.globalPosition, center) : 0;
    const halfScreenWorld = camera ? reach * Math.tan(camera.fov / 2) : 0;
    const least = (2 * halfScreenWorld * MIN_SCREEN_SHARE) / scale;
    if (this.painted) {
      const { isProjected, floor, fade, push } = this.painted;
      const projection = camera?.getProjectionMatrix().m;
      offset = (this.width * (isProjected && camera ? Math.tan(camera.fov / 2) : 1)) / scale;
      uniformBuffer.updateFloat4("outlinePaint", floor, fade, push, least);
      uniformBuffer.updateFloat("outlineDepth", projection && projection[11] !== 0 ? projection[14] : 0);
    } else if (this.unit === "object") {
      const distance = camera
        ? Vector3.Distance(camera.globalPosition, world.getTranslation())
        : 1;
      offset = (this.width * (1 + (Math.min(distance, 1) - 1) * this.fixedWidth)) / scale;
    } else if (camera && this.unit !== "world") {
      const far = Math.min(reach * VERTEX_OUTLINE.distanceScale, 1);
      offset =
        this.unit === "vertex"
          ? (VERTEX_OUTLINE.near + (VERTEX_OUTLINE.far - VERTEX_OUTLINE.near) * far) * 0.01
          : this.unit === "screen"
            ? this.width * halfScreenWorld
            : (this.width * OUTLINE_PIXELS_PER_UNIT * 2 * halfScreenWorld) /
              Math.max(1, engine.getRenderHeight());
    }
    uniformBuffer.updateFloat("outlineOffset", this.painted ? offset : Math.max(offset, least));
    uniformBuffer.updateColor3("outlineColor", this.color);
    uniformBuffer.updateFloat("outlineCutoff", this.cutoff);
    if (this.widthMask)
      uniformBuffer.setTexture("outlineMaskSampler", this.widthMask);
  }

  public override getCustomCode(
    shaderType: string,
  ): { [pointName: string]: string } | null {
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `
#ifdef UNITY_OUTLINE_MASK
uniform sampler2D outlineMaskSampler;
#endif
#ifdef UNITY_OUTLINE_VERTEX
attribute vec4 ${UNITY_COLOR_KIND};
attribute vec3 ${UNITY_TANGENT_KIND};
varying vec3 vOutlineVertexColor;
#endif
#ifdef UNITY_OUTLINE_WEIGHTED
attribute vec4 ${UNITY_COLOR_KIND};
#endif`,
        CUSTOM_VERTEX_MAIN_END: `
#ifdef UNITY_OUTLINE_PAINTED
float outlinePush = outlinePaint.z;
#ifdef UNITY_OUTLINE_WEIGHTED
outlinePush *= 1.0 - ${UNITY_COLOR_KIND}.a;
#endif
#ifdef UNITY_OUTLINE_PROJECTED
gl_Position.z += outlineDepth * (1.0 / (1.0 + outlinePush / max(gl_Position.w, 1e-4)) - 1.0);
#else
gl_Position.z -= outlineDepth * min(outlinePush * gl_Position.w / ${(2 * PUSH_NEAR_PLANE).toFixed(3)}, 0.9);
#endif
#endif`,
        CUSTOM_VERTEX_UPDATE_POSITION: `
#if defined(UNITY_OUTLINE_VERTEX)
vec3 outlineHi = floor(${UNITY_COLOR_KIND}.rgb * 15.9375 + 0.03125);
vec2 outlineLo = floor(${UNITY_COLOR_KIND}.rb * 255.0 + 0.5) - 16.0 * outlineHi.rb;
positionUpdated += ${UNITY_TANGENT_KIND} * (outlineOffset * outlineLo.y / 15.0);
vOutlineVertexColor = vec3(outlineHi.r, outlineLo.x, outlineHi.g) / 15.0;
#elif defined(UNITY_OUTLINE_HULL) && defined(NORMAL)
float outlineWidth = outlineOffset;
#if defined(UNITY_OUTLINE_MASK) && defined(UV1)
outlineWidth *= texture2D(outlineMaskSampler, uv).r;
#endif
#ifdef UNITY_OUTLINE_PAINTED
float outlineWeight = 1.0;
#ifdef UNITY_OUTLINE_WEIGHTED
outlineWeight = ${UNITY_COLOR_KIND}.r;
#endif
#ifdef UNITY_OUTLINE_PROJECTED
outlineWidth *= mix(outlinePaint.x, 1.0, outlineWeight);
outlineWidth = mix(outlineWidth, max(outlineWidth, outlinePaint.w), smoothstep(0.0, 0.3 * outlinePaint.w, outlineWidth));
#else
outlineWidth = max(outlineWidth * outlineWeight, outlinePaint.w * outlinePaint.x) * outlinePaint.y;
#endif
#endif
positionUpdated += normalize(normalUpdated) * outlineWidth;
#endif`,
      };
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef UNITY_OUTLINE_VERTEX
varying vec3 vOutlineVertexColor;
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#if defined(UNITY_OUTLINE_HULL) && defined(NORMAL)
if (dot(normalize(vNormalW), vEyePosition.xyz - vPositionW) > 0.0) discard;
#endif
#if defined(UNITY_OUTLINE_VERTEX)
color = vec4(toGammaSpace(vOutlineVertexColor * toLinearSpace(outlineColor)), 1.0);
#elif defined(UNITY_OUTLINE_TEXTURE) && defined(DIFFUSE)
vec4 outlineTexel = texture2D(diffuseSampler, vDiffuseUV);
if (outlineTexel.a < outlineCutoff) discard;
#ifdef UNITY_OUTLINE_SQUARED
outlineTexel.rgb *= outlineTexel.rgb;
#endif
color = vec4(outlineTexel.rgb * outlineColor, 1.0);
#elif defined(UNITY_OUTLINE_HULL)
color = vec4(outlineColor, 1.0);
#endif`,
    };
  }
}

export const createHullMaterial = (
  scene: Scene,
  name: string,
  outline: UnityOutline,
  source?: Material,
): StandardMaterial => {
  const mat = new StandardMaterial(name, scene);
  mat.backFaceCulling = false;
  mat.zOffset = 1;
  mat.zOffsetUnits = 4;
  mat.specularColor = new Color3(0, 0, 0);
  const plugin = new OutlineHullPlugin(mat);
  plugin.unit = outline.unit;
  plugin.width = outline.width;
  plugin.color = outline.color;
  plugin.fixedWidth = outline.fixedWidth ?? 0;
  plugin.cutoff = outline.cutoff ?? -1;
  plugin.textured = !!outline.texture;
  plugin.squared = !!outline.isTextureSquared;
  plugin.widthMask = outline.widthMask ?? null;
  plugin.painted = outline.painted ?? null;
  mat.diffuseTexture = outline.texture ?? outline.widthMask ?? null;
  if (outline.painted) mat.transparencyMode = Material.MATERIAL_OPAQUE;
  if (source?.metadata?.softDepth) {
    mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
    mat.forceDepthWrite = true;
    mat.metadata = { unityQueue: source.metadata.unityQueue + 0.5 };
  }
  if (source) copyStencil(source, mat);
  return mat;
};

interface Hull {
  hull: Mesh;
  subMeshMap: Map<SubMesh, SubMesh>;
  observer: Observer<Scene> | null;
}
const hulls = new Map<Mesh, Hull>();

const createHull = (scene: Scene, mesh: Mesh): Hull | null => {
  const source = mesh.material;
  const subMaterials =
    source instanceof MultiMaterial ? source.subMaterials : [source];
  const outlines = subMaterials.map((material) => getMaterialOutline(material));
  if (outlines.every((o) => !o)) return null;
  const hullMaterials = outlines.map((outline, i) =>
    outline
      ? createHullMaterial(
          scene,
          `${mesh.name}_outline_${i}`,
          outline,
          subMaterials[i]!,
        )
      : null,
  );
  const geometry = mesh.geometry;
  if (!geometry) return null;
  const hull = new Mesh(`${mesh.name}_outline`, scene);
  geometry.applyToMesh(hull);
  hull.parent = mesh;
  hull.skeleton = mesh.skeleton;
  hull.numBoneInfluencers = mesh.numBoneInfluencers;
  if (mesh.morphTargetManager) hull.morphTargetManager = mesh.morphTargetManager;
  hull.metadata = { isOutlineHull: true };
  hull.isPickable = false;
  hull.alwaysSelectAsActiveMesh = true;
  if (source instanceof MultiMaterial) {
    const multi = new MultiMaterial(`${mesh.name}_outline`, scene);
    multi.subMaterials = hullMaterials;
    hull.material = multi;
  } else {
    hull.material = hullMaterials[0];
  }
  const originals: SubMesh[] =
    mesh.metadata?.originalSubMeshes || mesh.subMeshes;
  hull.subMeshes = [];
  const subMeshMap = new Map<SubMesh, SubMesh>();
  originals.forEach((sub) => {
    if (!hullMaterials[source instanceof MultiMaterial ? sub.materialIndex : 0])
      return;
    subMeshMap.set(
      sub,
      new SubMesh(
        sub.materialIndex,
        sub.verticesStart,
        sub.verticesCount,
        sub.indexStart,
        sub.indexCount,
        hull,
      ),
    );
  });
  const observer = scene.onBeforeRenderObservable.add(() => {
    if (mesh.isDisposed()) return;
    hull.setEnabled(mesh.isEnabled());
    hull.isVisible = mesh.isVisible;
    const visible = mesh.subMeshes
      .map((sub) => subMeshMap.get(sub))
      .filter((sub): sub is SubMesh => !!sub);
    if (
      visible.length !== hull.subMeshes.length ||
      visible.some((sub, i) => sub !== hull.subMeshes[i])
    ) {
      hull.subMeshes = visible;
    }
  });
  return { hull, subMeshMap, observer };
};

const disposeHull = (scene: Scene, entry: Hull): void => {
  scene.onBeforeRenderObservable.remove(entry.observer);
  if (!entry.hull.isDisposed()) {
    const material = entry.hull.material;
    entry.hull.dispose(false, false);
    if (material instanceof MultiMaterial) material.dispose(false, false, true);
    else material?.dispose();
  }
};

export const disposeOutlines = (scene: Scene): void => {
  hulls.forEach((entry) => disposeHull(scene, entry));
  hulls.clear();
};

const edged = new WeakSet<Material>();

const showOwnOutline = (material: Material & { renderOutline?: boolean }, enabled: boolean): void => {
  if (material.metadata?.isOutline) {
    material.disableColorWrite = !enabled;
    material.disableDepthWrite = !enabled;
  }
  if (material.renderOutline) edged.add(material);
  if (edged.has(material)) material.renderOutline = enabled;
};

const materialsOf = ({ material }: Mesh): Material[] =>
  (material instanceof MultiMaterial ? material.subMaterials : [material]).filter((m): m is Material => !!m);

export const applyOutlines = (
  scene: Scene,
  meshes: Mesh[],
  enabled: boolean,
): void => {
  new Set(meshes.flatMap(materialsOf)).forEach((material) => showOwnOutline(material, enabled));
  hulls.forEach((entry, mesh) => {
    if (mesh.isDisposed() || !enabled) {
      disposeHull(scene, entry);
      hulls.delete(mesh);
    }
  });
  if (!enabled) return;
  meshes.forEach((mesh) => {
    if (mesh.isDisposed() || hulls.has(mesh)) return;
    const entry = createHull(scene, mesh);
    if (entry) hulls.set(mesh, entry);
  });
};
