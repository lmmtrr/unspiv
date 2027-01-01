import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import '@babylonjs/core/Culling/ray';
import type { MeshProjector } from './meshProjector';
import type { ModelView } from './modelPart';
import { defaultKeyLight, KEY_LIGHT_SPREAD, keyLightOf } from './uv/key_light';
import { setKeyLight } from './uv/shader_style';
import { state } from './uv/state';
import { STYLE_PLUGIN } from './uv/unity_toon';
import { canGetWet, setShower } from './uv/wet/plugin';
import { findShower, isShowerPlaced, resetShower } from './uv/wet/shower';
import { SPRAY_SPREAD, type Aim } from './uv/wet/water';

export class ModelAim {
  constructor(private view: ModelView, private projector: MeshProjector) {}

  get tools(): string[] {
    if (!this.view.scene) return [];
    const lit = this.view.scene.materials.some((material) => material.pluginManager?.getPlugin(STYLE_PLUGIN));
    return [...(canGetWet(this.view.scene) ? ['shower'] : []), ...(lit ? ['light'] : [])];
  }

  setOn(tool: string, on: boolean) {
    if (tool === 'shower') setShower(this.view.scene, on);
  }

  private keyLight() {
    const base = this.view.baseCamera;
    if (!this.view.scene || !base) return null;
    const camera = this.view.scene.activeCamera;
    return keyLightOf(this.view.scene) ?? defaultKeyLight(camera, base.target.add(state.followOffset), (base.radius * Math.tan((camera?.fov || 0.8) / 2)) / 1.2);
  }

  reset(tool: string) {
    if (tool === 'light' && this.view.scene) setKeyLight(this.view.scene, null);
    if (tool === 'shower') resetShower(this.view.scene);
  }

  isPlaced(tool: string): boolean {
    return tool === 'light' ? keyLightOf(this.view.scene) !== null : tool === 'shower' && isShowerPlaced();
  }

  private showerFor(tool: string) {
    return tool === 'shower' && this.view.scene ? findShower(this.view.scene) : null;
  }

  get(tool: string): (Aim & { spread: number }) | null {
    const light = tool === 'light' ? this.keyLight() : null;
    if (light) return { from: light.from.asArray() as Aim['from'], target: light.target.asArray() as Aim['target'], spread: KEY_LIGHT_SPREAD };
    const aim = this.showerFor(tool)?.aim();
    return aim ? { ...aim, spread: SPRAY_SPREAD } : null;
  }

  set(tool: string, { from, target }: { from: [number, number, number]; target: [number, number, number] }) {
    if (tool === 'light' && this.view.scene) setKeyLight(this.view.scene, { from: Vector3.FromArray(from), target: Vector3.FromArray(target) });
    this.showerFor(tool)?.place({ from, target });
  }

  private rayAt(x: number, y: number) {
    const ratio = this.view.canvas.width / this.view.width;
    return this.view.scene?.activeCamera ? this.view.scene.createPickingRay(x * ratio, y * ratio, Matrix.Identity(), this.view.scene.activeCamera) : null;
  }

  surfaceAt(x: number, y: number) {
    return this.modelPointAt(x, y)?.asArray() ?? null;
  }

  private modelPointAt(x: number, y: number): Vector3 | null {
    const ray = this.rayAt(x, y);
    if (!ray || !this.view.scene) return null;
    const viewProjection = this.view.scene.getTransformMatrix();
    let nearest = Infinity;
    for (const mesh of new Set(this.view.parts.flatMap((part) => part.meshes))) {
      const indices = mesh.isEnabled() && mesh.isVisible ? mesh.getIndices() : null;
      const projection = indices ? this.projector.project(mesh, viewProjection) : null;
      if (!indices || !projection) continue;
      for (const depth of this.projector.hitsAt(mesh, projection, indices, x, y).values()) nearest = Math.min(nearest, depth);
    }
    if (!Number.isFinite(nearest)) return null;
    const { m } = viewProjection;
    const depthOf = ({ x, y, z }: Vector3, w: number) => x * m[3] + y * m[7] + z * m[11] + w * m[15];
    return ray.origin.add(ray.direction.scale((nearest - depthOf(ray.origin, 1)) / depthOf(ray.direction, 0)));
  }

  pointAt(tool: string, x: number, y: number) {
    const light = tool === 'light' ? this.keyLight() : null;
    const target = light ? this.modelPointAt(x, y) : null;
    if (this.view.scene && light && target) setKeyLight(this.view.scene, { from: light.from.subtract(light.target).add(target), target });
    const ray = this.rayAt(x, y);
    if (ray) this.showerFor(tool)?.pointAt(ray);
  }

  overlayView() {
    const camera = this.view.scene?.activeCamera;
    if (!this.view.scene || !camera) return null;
    const { m } = this.view.scene.getTransformMatrix();
    return {
      eye: camera.globalPosition.asArray(),
      project: ([x, y, z]: number[]) => {
        const w = x * m[3] + y * m[7] + z * m[11] + m[15];
        if (w <= 1e-4) return null;
        const sx = (x * m[0] + y * m[4] + z * m[8] + m[12]) / w;
        const sy = (x * m[1] + y * m[5] + z * m[9] + m[13]) / w;
        return [((sx + 1) / 2) * this.view.width, ((1 - sy) / 2) * this.view.height];
      },
      ray: (x: number, y: number) => {
        const ray = this.rayAt(x, y)!;
        return { origin: ray.origin.asArray(), dir: ray.direction.asArray() };
      },
    };
  }
}
