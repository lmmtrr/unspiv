import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { ClothSolver } from "./cloth_solver";
import type { ClothSurface } from "./cloth_surface";
import { capsule2, lossyScaleX, num, outsideSphere, ptrId, syncWorld, type Collider, type DynamicBoneSystem } from "./dynamic_bone";
import type { JSONValue, UnityObject } from "./types";

export type Json = Record<string, JSONValue>;

export interface ClothBody {
  solver: ClothSolver;
  colliders: Collider[];
  frame: TransformNode;
  followShare: number;
  nodes: TransformNode[];
  isActive(): boolean;
  read(): void;
  write(): void;
  restore(): void;
  release(): void;
}

export interface ClothRig {
  objects: UnityObject[];
  meshes: Mesh[];
  transformNodes: Map<string, TransformNode>;
  transformsByGo: Map<string, Json>;
}

export const nodeOfGameObject = (rig: ClothRig, pointer: JSONValue | undefined): TransformNode | null => {
  const transform = rig.transformsByGo.get(ptrId(pointer));
  return transform ? rig.transformNodes.get(String(transform.path_id ?? "")) ?? null : null;
};

export const collectObjects = (objects: UnityObject[], type: string): Json[] =>
  objects.flatMap((obj) => {
    const data = obj?.[type] as Json | undefined;
    return data && typeof data === "object" && num(data.m_Enabled, 1) !== 0 ? [data] : [];
  });

export interface RoundEnd {
  node: TransformNode;
  center: Vector3;
  radius: number;
}

export class RoundCollider implements Collider {
  readonly node: TransformNode;
  private readonly points = [new Vector3(), new Vector3()];
  private readonly radii = [0, 0];

  constructor(private ends: RoundEnd[]) {
    this.node = ends[0].node;
  }

  prepare() {
    this.ends.forEach(({ node, center, radius }, i) => {
      syncWorld(node);
      Vector3.TransformCoordinatesToRef(center, node.getWorldMatrix(), this.points[i]);
      this.radii[i] = radius * lossyScaleX(node);
    });
  }

  collide(point: Vector3, particleRadius: number): boolean {
    const [a, b] = this.points;
    if (this.ends.length === 1) return outsideSphere(point, particleRadius, a, this.radii[0]);
    return capsule2(point, particleRadius, a, b, this.radii[0], this.radii[1], Vector3.Distance(a, b), false);
  }
}

export const surfaceBody = (surface: ClothSurface, body: Pick<ClothBody, "solver" | "colliders" | "frame" | "followShare">): ClothBody => ({
  ...body,
  nodes: [],
  isActive: () => surface.mesh.isEnabled() && !surface.mesh.isDisposed(),
  read: () => surface.pose(body.solver.target, body.solver.normal),
  write: () => surface.write(body.solver.position, body.solver.target),
  restore: () => {},
  release: () => surface.release(),
});

export const createClothSystem = (bodies: ClothBody[]): DynamicBoneSystem | null => {
  if (bodies.length === 0) return null;
  const frames = new Map<ClothBody, Matrix>();
  const frameOf = (body: ClothBody): Matrix => {
    syncWorld(body.frame);
    return body.frame.getWorldMatrix().clone();
  };
  const restart = (body: ClothBody) => {
    body.read();
    body.solver.reset();
    frames.set(body, frameOf(body));
  };
  return {
    reset: () => bodies.filter((body) => body.isActive()).forEach(restart),
    initTransforms: () => bodies.forEach((body) => body.restore()),
    update: (dt) => {
      for (const body of bodies) {
        if (!body.isActive()) {
          frames.delete(body);
          continue;
        }
        const last = frames.get(body);
        if (!last) restart(body);
        body.read();
        const frame = frameOf(body);
        if (last && !last.equals(frame)) {
          if (Math.abs(last.determinant()) > 1e-8) {
            body.solver.follow(Matrix.Invert(last).multiply(frame), body.followShare);
          } else {
            restart(body);
          }
        }
        frames.set(body, frame);
        body.colliders.forEach((collider) => collider.prepare());
        body.solver.advance(dt, body.colliders);
        body.write();
      }
    },
    moveParticles: (q: Quaternion, from: Vector3, to: Vector3) => {
      for (const { solver, nodes } of bodies) {
        const { center, radius } = solver.bounds();
        if (nodes.length > 0 || Vector3.Distance(center, to) <= radius * 2) solver.move(q, from, to);
      }
    },
    release: () => bodies.forEach((body) => body.release()),
    nodes: [...new Set(bodies.flatMap((body) => body.nodes))],
    stats: {
      bones: bodies.length,
      particles: bodies.reduce((sum, { solver }) => sum + solver.particles.length, 0),
      colliders: bodies.reduce((sum, { colliders }) => sum + colliders.length, 0),
    },
  };
};
