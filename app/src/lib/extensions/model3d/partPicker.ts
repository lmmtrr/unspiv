import type { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { GPUPicker } from '@babylonjs/core/Collisions/gpuPicker';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import '@babylonjs/core/Rendering/outlineRenderer';
import type { MeshProjector } from './meshProjector';
import { originalSubMeshes, PART_STRIDE, type ModelView } from './modelPart';

const HIGHLIGHT_COLOR = new Color3(0.25, 0.66, 1);
const HIGHLIGHT_ALPHA = 0.35;
const OUTLINE_SCALE = 0.003;

interface PickHit {
  id: number;
  part: number;
  sub: number;
  depth: number;
  hidden: boolean;
  mesh: Mesh;
}

export class PartPicker {
  private gpu: GPUPicker | null = null;
  private partOf = new Map<Mesh, number>();
  private picked = new Map<number, Mesh>();
  private highlight: { key: string; mesh: Mesh; material: StandardMaterial } | null = null;

  constructor(private view: Pick<ModelView, 'scene' | 'parts'>, private projector: MeshProjector) {}

  private ensureGpu(): GPUPicker | null {
    if (this.gpu || !this.view.scene || this.view.parts.length === 0) return this.gpu;
    this.partOf = new Map();
    this.view.parts.forEach((part, p) => part.meshes.forEach((mesh) => this.partOf.set(mesh, p)));
    this.gpu = new GPUPicker();
    this.gpu.setPickingList([...this.partOf.keys()]);
    return this.gpu;
  }

  async pick(x: number, y: number) {
    const scene = this.view.scene;
    if (!scene?.activeCamera) return [];
    const picker = this.ensureGpu();
    let picked: Mesh | null = null;
    try {
      picked = ((await picker?.pickAsync(x, y))?.mesh as Mesh | undefined) ?? null;
    } catch (e) {
      console.warn('[model3d] gpu pick', e);
    }
    if (this.view.scene !== scene) return [];
    const viewProjection = scene.getTransformMatrix();
    const hits = new Map<number, PickHit>();
    const add = (p: number, s: number, mesh: Mesh, depth: number, hidden: boolean) => {
      const id = p * PART_STRIDE + 1 + s;
      const existing = hits.get(id);
      if (!existing || depth < existing.depth) hits.set(id, { id, part: p, sub: s, depth, hidden, mesh });
      return hits.get(id)!;
    };
    this.view.parts.forEach((part, p) => {
      for (const mesh of part.meshes) {
        if (mesh.isDisposed() || !mesh.isVisible || mesh.visibility <= 0 || mesh.hasThinInstances) continue;
        const enabled = mesh.isEnabled();
        const stateOf = (s: number) =>
          enabled && part.visible.has(s) ? 'shown' : part.initial.has(s) && !part.visible.has(s) ? 'hidden' : null;
        const count = originalSubMeshes(mesh).length;
        let any = false;
        for (let s = 0; s < count && !any; s++) any = stateOf(s) !== null;
        if (!any || !this.projector.boxMayContain(mesh, viewProjection, x, y)) continue;
        if (!enabled) mesh.computeWorldMatrix();
        const indices = mesh.getIndices();
        const projection = indices ? this.projector.project(mesh, viewProjection) : null;
        if (!indices || !projection) continue;
        if (x < projection.minX || x > projection.maxX || y < projection.minY || y > projection.maxY) continue;
        for (const [s, depth] of this.projector.hitsAt(mesh, projection, indices, x, y)) {
          const st = stateOf(s);
          if (st) add(p, s, mesh, depth, st === 'hidden');
        }
      }
    });
    const pickedPart = picked ? this.partOf.get(picked) : undefined;
    if (picked && pickedPart !== undefined) {
      let front: PickHit | undefined;
      for (const hit of hits.values()) {
        if (hit.mesh === picked && !hit.hidden && (!front || hit.depth < front.depth)) front = hit;
      }
      if (!front) {
        const part = this.view.parts[pickedPart];
        const s = originalSubMeshes(picked).findIndex((_, i) => part.visible.has(i));
        if (s >= 0) front = add(pickedPart, s, picked, 0, false);
      }
      if (front) front.depth = -Infinity;
    }
    const sorted = [...hits.values()].sort((a, b) => a.depth - b.depth);
    return sorted.map((hit) => {
      this.picked.set(hit.id, hit.mesh);
      const part = this.view.parts[hit.part];
      return {
        id: hit.id,
        name: part.subNames.length > 1 ? `${part.name} / ${part.subNames[hit.sub]}` : part.name,
        hidden: hit.hidden,
      };
    });
  }

  setHighlight(target: { id: number; hidden: boolean } | null) {
    const key = target ? `${target.id}:${target.hidden}` : '';
    if ((this.highlight?.key ?? '') === key) return;
    this.clearHighlight();
    const scene = this.view.scene;
    const source = target ? this.picked.get(target.id) : undefined;
    const sub = source && target ? originalSubMeshes(source)[(target.id % PART_STRIDE) - 1] : undefined;
    const geometry = source?.geometry;
    if (!target || !scene || !source || source.isDisposed() || !sub || !geometry || source.hasThinInstances) return;
    const mesh = new Mesh('__pickHighlight', scene);
    mesh.metadata = { isPickHighlight: true };
    geometry.applyToMesh(mesh);
    mesh.subMeshes = [];
    new SubMesh(0, sub.verticesStart, sub.verticesCount, sub.indexStart, sub.indexCount, mesh);
    mesh.skeleton = source.skeleton;
    mesh.numBoneInfluencers = source.numBoneInfluencers;
    const world = source.getWorldMatrix();
    mesh.freezeWorldMatrix(world);
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.isPickable = false;
    mesh.renderingGroupId = 1;
    const color = target.hidden ? Color3.White() : HIGHLIGHT_COLOR;
    const material = new StandardMaterial('__pickHighlight', scene);
    material.disableLighting = true;
    material.diffuseColor = Color3.Black();
    material.specularColor = Color3.Black();
    material.emissiveColor = color;
    material.alpha = target.hidden ? 0 : HIGHLIGHT_ALPHA;
    material.backFaceCulling = false;
    mesh.material = material;
    const camera = scene.activeCamera as ArcRotateCamera | null;
    const scale = Math.hypot(world.m[0], world.m[1], world.m[2]) || 1;
    mesh.renderOutline = true;
    mesh.outlineColor = color;
    mesh.outlineWidth = ((camera?.radius ?? 1) * OUTLINE_SCALE) / scale;
    this.highlight = { key, mesh, material };
  }

  private clearHighlight() {
    if (!this.highlight) return;
    this.highlight.mesh.dispose();
    this.highlight.material.dispose();
    this.highlight = null;
  }

  dispose() {
    this.clearHighlight();
    this.gpu?.dispose();
    this.gpu = null;
    this.partOf.clear();
    this.picked.clear();
  }
}
