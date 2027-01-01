import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { ClothSolver, defaultParticle, findTethers, type ClothLink, type ClothParticle, type SpeedLimits, type Tether } from "./cloth_solver";
import { ClothSurface, findEdges, worldSync } from "./cloth_surface";
import { collectObjects, nodeOfGameObject, RoundCollider, type ClothBody, type ClothRig, type Json } from "./cloth_system";
import { curveKeys, evaluateCurve, lossyScaleX, num, ptrId, setWorldRotation, syncWorld, vec, type Collider } from "./dynamic_bone";
import type { JSONValue } from "./types";

const enum ClothType {
  Mesh = 0,
  Bone = 1,
  Spring = 10,
}

const enum Connection {
  Line = 0,
  Automatic = 1,
  Loop = 2,
  Open = 3,
}

const RATE = 90;
const STRETCH = 1.03;
const MOVE = 2;
const WELD = 1e-4;
const INFLUENCES = 4;
const DEG = Math.PI / 180;
const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];

const record = (v: JSONValue | undefined): Json => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Json;
const list = (v: JSONValue | undefined): JSONValue[] => (Array.isArray(v) ? v : []);
const isOn = (v: JSONValue | undefined): boolean => num(v) !== 0;
const clamp01 = (value: number): number => Math.min(Math.max(value, 0), 1);

const curve = (v: JSONValue | undefined, fallback: number): ((depth: number) => number) => {
  const data = record(v);
  const value = num(data.value, fallback);
  const keys = isOn(data.useCurve) ? curveKeys(data.curve) : [];
  return keys.length > 0 ? (depth) => value * evaluateCurve(keys, depth) : () => value;
};

class PlaneCollider implements Collider {
  private readonly normal = new Vector3();
  private readonly point = new Vector3();

  constructor(
    readonly node: TransformNode,
    private center: Vector3,
  ) {}

  prepare() {
    syncWorld(this.node);
    AXES[1].rotateByQuaternionToRef(this.node.absoluteRotationQuaternion, this.normal);
    Vector3.TransformCoordinatesToRef(this.center, this.node.getWorldMatrix(), this.point);
  }

  collide(p: Vector3, radius: number): boolean {
    const depth = radius - Vector3.Dot(p.subtract(this.point), this.normal);
    if (depth <= 0) return false;
    p.addInPlace(this.normal.scale(depth));
    return true;
  }
}

const readCollider = (node: TransformNode, data: Json): Collider => {
  const center = vec(data.center);
  const size = vec(data.size);
  const script = String(data.script ?? "");
  if (script.includes("Plane") || (!script && data.direction === undefined && size.x <= 0)) return new PlaneCollider(node, center);
  if (data.direction === undefined) return new RoundCollider([{ node, center, radius: size.x }]);
  const axis = (AXES[num(data.direction)] ?? AXES[0]).scale(isOn(data.reverseDirection) ? -1 : 1);
  const start = size.x;
  const end = isOn(data.radiusSeparation) ? size.y : size.x;
  const centered = num(data.alignedOnCenter, 1) !== 0;
  const from = centered ? Math.max(size.z / 2 - start, 0) : 0;
  const to = centered ? Math.max(size.z / 2 - end, 0) : Math.max(size.z - end, 0);
  if (from + to === 0) return new RoundCollider([{ node, center, radius: Math.max(start, end) }]);
  return new RoundCollider([
    { node, center: center.subtract(axis.scale(from)), radius: start },
    { node, center: center.add(axis.scale(to)), radius: end },
  ]);
};

interface Setup {
  data: Json;
  owner: TransformNode;
  colliders: Collider[];
  selection: Selection | null;
}

interface Selection {
  points: Vector3[];
  isMovable: (world: Vector3) => boolean;
}

const readSetups = (rig: ClothRig): Setup[] => {
  const known = new Map(collectObjects(rig.objects, "MagicaCollider").map((data) => [String(data.path_id), data]));
  return collectObjects(rig.objects, "MagicaCloth").flatMap((cloth) => {
    const owner = nodeOfGameObject(rig, cloth.m_GameObject);
    if (!owner) return [];
    const data = record(cloth.serializeData);
    const collision = record(data.colliderCollisionConstraint);
    const colliders = num(collision.mode, 1) === 0 ? [] : list(collision.colliderList).flatMap((pointer) => {
      const collider = known.get(ptrId(pointer));
      const node = collider ? nodeOfGameObject(rig, collider.m_GameObject) : null;
      return collider && node ? [readCollider(node, collider)] : [];
    });
    syncWorld(owner);
    return [{ data, owner, colliders, selection: readSelection(record(record(cloth.serializeData2).selectionData), owner) }];
  });
};

const readSelection = (selection: Json, owner: TransformNode): Selection | null => {
  const points = list(selection.positions).map(vec);
  const moves = list(selection.attributes).map((a) => (num(typeof a === "object" ? Object.values(record(a))[0] : a) & MOVE) !== 0);
  if (points.length === 0 || points.length !== moves.length) return null;
  const placed = points.map((p) => Vector3.TransformCoordinates(p, owner.getWorldMatrix()));
  const isMovable = (world: Vector3) => {
    let best = 0;
    let nearest = Infinity;
    placed.forEach((p, i) => {
      const distance = Vector3.DistanceSquared(p, world);
      if (distance >= nearest) return;
      nearest = distance;
      best = i;
    });
    return moves[best];
  };
  return { points: placed, isMovable };
};

const pointAt = (list: Float64Array, i: number): Vector3 => new Vector3(list[i * 3], list[i * 3 + 1], list[i * 3 + 2]);

const readLimits = (data: Json, owner: TransformNode): SpeedLimits => {
  const inertia = record(data.inertiaConstraint);
  const limit = (v: JSONValue | undefined): number => (isOn(record(v).use) ? Math.max(num(record(v).value), 0) : Infinity);
  const scale = lossyScaleX(owner);
  return {
    center: () => owner.getAbsolutePosition().clone(),
    movement: limit(inertia.movementSpeedLimit) * scale,
    rotation: limit(inertia.rotationSpeedLimit) * DEG,
    particle: limit(inertia.particleSpeedLimit) * scale,
  };
};

const createSolver = ({ data, owner }: Setup, target: Float64Array, fixed: boolean[], tethers: Tether[], links: { along: Array<[number, number]>; bends: Array<[number, number]> }, hasNormals: boolean): ClothSolver => {
  const scale = lossyScaleX(owner);
  const lengthOf = (a: number, b: number) => Vector3.Distance(pointAt(target, a), pointAt(target, b));
  const restoration = record(data.angleRestorationConstraint);
  const limit = record(data.angleLimitConstraint);
  const motion = record(data.motionConstraint);
  const damping = curve(data.damping, 0.05);
  const radius = curve(data.radius, 0.02);
  const stiffness = curve(record(data.distanceConstraint).stiffness, 1);
  const angleStiffness = curve(restoration.stiffness, 0.2);
  const limitAngle = curve(limit.limitAngle, 60);
  const maxDistance = curve(motion.maxDistance, 0.3);
  const backstop = curve(motion.backstopDistance, 0);
  const compression = clamp01(num(record(data.tetherConstraint).distanceCompression, 0.4));
  const deepest = tethers.reduce((most, { distance }) => (distance < Infinity ? Math.max(most, distance) : most), 0) || 1;
  const depths = tethers.map(({ distance }) => clamp01(distance / deepest));
  const particles = tethers.map(({ parent, root }, i): ClothParticle => {
    const depth = depths[i];
    const reach = root >= 0 && root !== i ? lengthOf(i, root) : 0;
    return {
      ...defaultParticle(),
      fixed: fixed[i],
      parent,
      root: reach > 0 ? root : -1,
      tetherMin: reach * (1 - compression),
      tetherMax: reach * STRETCH,
      damping: clamp01(damping(depth)),
      radius: Math.max(radius(depth), 0) * scale,
      maxDistance: isOn(motion.useMaxDistance) ? Math.max(maxDistance(depth), 0) * scale : Infinity,
      backstop: hasNormals && isOn(motion.useBackstop) ? Math.max(backstop(depth), 0) * scale : Infinity,
      backstopRadius: Math.max(num(motion.backstopRadius, 10), 0.1) * scale,
      restoration: num(restoration.useAngleRestoration, 1) !== 0 ? clamp01(angleStiffness(depth)) : 0,
      angleLimit: isOn(limit.useAngleLimit) ? Math.max(limitAngle(depth), 0) * DEG : Infinity,
    };
  });
  const bend = clamp01(num(record(data.triangleBendingConstraint).stiffness, 1));
  const connect = (pairs: Array<[number, number]>, strength: (depth: number) => number): ClothLink[] =>
    pairs.map(([a, b]) => ({ a, b, length: lengthOf(a, b), stiffness: clamp01(strength((depths[a] + depths[b]) / 2)) }));
  const pull = (data.gravityDirection === undefined ? new Vector3(0, -1, 0) : vec(data.gravityDirection)).scaleInPlace(num(data.clothType) === ClothType.Spring ? 0 : num(data.gravity, 5));
  return new ClothSolver(particles, [...connect(links.along, stiffness), ...connect(links.bends, () => bend)], {
    rate: RATE,
    friction: clamp01(num(record(data.colliderCollisionConstraint).friction, 0.05)),
    velocityAttenuation: clamp01(num(restoration.velocityAttenuation, 0.8)),
    acceleration: (out) => out.copyFrom(pull),
    limits: readLimits(data, owner),
  });
};

const followShareOf = (data: Json): number => {
  const inertia = record(data.inertiaConstraint);
  return 1 - clamp01(num(inertia.worldInertia ?? inertia.movementInertia, 1));
};

const blendOf = (data: Json): number => clamp01(num(data.blendWeight, 1));

interface Layer {
  surface: ClothSurface;
  target: Float64Array;
  normal: Float64Array;
}

interface Proxy {
  sources: Array<{ layer: Layer; vertex: number }>;
  triangles: number[];
  bindings: Array<{ slots: Int32Array; weights: Float64Array }>;
}

const weldLayers = (layers: Layer[]): Proxy => {
  const known = new Map<string, number>();
  const sources: Proxy["sources"] = [];
  const bindings = layers.map((layer) => {
    const slots = Int32Array.from({ length: layer.surface.count }, (_, vertex) => {
      const key = [0, 1, 2].map((k) => Math.round(layer.target[vertex * 3 + k] / WELD)).join();
      const slot = known.get(key) ?? sources.push({ layer, vertex }) - 1;
      known.set(key, slot);
      return slot;
    });
    return { slots, weights: new Float64Array(slots.length).fill(1) };
  });
  const triangles = layers.flatMap(({ surface }, n) => surface.triangles.map((i) => bindings[n].slots[i]));
  return { sources, triangles, bindings };
};

const reduceLayers = (layers: Layer[], points: Vector3[]): Proxy => {
  const nearest = points.map(() => Infinity);
  const found: Array<Proxy["sources"][number] | undefined> = points.map(() => undefined);
  const owners = layers.map((layer) =>
    Int32Array.from({ length: layer.surface.count }, (_, vertex) => {
      const position = pointAt(layer.target, vertex);
      const distances = points.map((p) => Vector3.DistanceSquared(p, position));
      const best = distances.reduce((least, distance, i) => (distance < distances[least] ? i : least), 0);
      if (distances[best] < nearest[best]) {
        nearest[best] = distances[best];
        found[best] = { layer, vertex };
      }
      return best;
    }),
  );
  const sources: Proxy["sources"] = [];
  const slotOf = found.map((source) => (source ? sources.push(source) - 1 : -1));
  const triangles: number[] = [];
  layers.forEach(({ surface }, n) => {
    for (let t = 0; t < surface.triangles.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => slotOf[owners[n][surface.triangles[t + k]]]);
      if (a !== b && b !== c && c !== a) triangles.push(a, b, c);
    }
  });
  const rests = sources.map(({ layer, vertex }) => pointAt(layer.target, vertex));
  const bindings = layers.map(({ surface, target }) => {
    const slots = new Int32Array(surface.count * INFLUENCES);
    const weights = new Float64Array(slots.length);
    for (let i = 0; i < surface.count; i++) {
      const position = pointAt(target, i);
      const near = rests.map((rest, slot) => ({ slot, distance: Vector3.Distance(rest, position) })).sort((a, b) => a.distance - b.distance);
      const reach = near[INFLUENCES]?.distance ?? Infinity;
      const chosen = near.slice(0, INFLUENCES).map(({ slot, distance }) => ({ slot, weight: Math.max(1 / Math.max(distance, 1e-6) - 1 / Math.max(reach, 1e-6), 0) }));
      const total = chosen.reduce((sum, { weight }) => sum + weight, 0);
      chosen.forEach(({ slot, weight }, k) => {
        slots[i * INFLUENCES + k] = slot;
        weights[i * INFLUENCES + k] = total > 0 ? weight / total : 1 / chosen.length;
      });
    }
    return { slots, weights };
  });
  return { sources, triangles, bindings };
};

const meshBody = (rig: ClothRig, setup: Setup): ClothBody | null => {
  const { selection } = setup;
  if (!selection) return null;
  const surfaces = list(setup.data.sourceRenderers).flatMap((pointer) => {
    const id = ptrId(pointer);
    const mesh = id ? rig.meshes.find((m) => m.metadata?.rendererPathId === id) : undefined;
    const surface = mesh ? ClothSurface.create(mesh, undefined) : null;
    return surface ? [surface] : [];
  });
  const layers = surfaces.map((surface): Layer => ({ surface, target: new Float64Array(surface.count * 3), normal: new Float64Array(surface.count * 3) }));
  const pose = () => layers.forEach(({ surface, target, normal }) => surface.pose(target, normal));
  pose();
  const welded = weldLayers(layers);
  const reduced = selection.points.length < welded.sources.length ? reduceLayers(layers, selection.points) : welded;
  const { sources, triangles, bindings } = reduced.triangles.length > 0 ? reduced : welded;
  const gather = (kind: "target" | "normal", out: Float64Array) =>
    sources.forEach(({ layer, vertex }, i) => out.set(layer[kind].subarray(vertex * 3, vertex * 3 + 3), i * 3));
  const count = sources.length;
  const target = new Float64Array(count * 3);
  gather("target", target);
  const fixed = Array.from({ length: count }, (_, i) => !selection.isMovable(pointAt(target, i)));
  if (fixed.every((f) => f) || !fixed.includes(true)) return null;
  const { sides, bends } = findEdges(triangles, count);
  const tethers = findTethers(count, sides, (i) => fixed[i], (a, b) => Vector3.Distance(pointAt(target, a), pointAt(target, b)));
  const pinned = tethers.map(({ root }, i) => fixed[i] || root < 0);
  const blend = blendOf(setup.data);
  const solver = createSolver(setup, target, pinned, tethers, { along: sides, bends }, true);
  return {
    solver,
    colliders: setup.colliders,
    frame: setup.owner,
    followShare: followShareOf(setup.data),
    nodes: [],
    isActive: () => surfaces.some(({ mesh }) => mesh.isEnabled() && !mesh.isDisposed()),
    read: () => {
      pose();
      gather("target", solver.target);
      gather("normal", solver.normal);
    },
    write: () => {
      const shift = solver.position.map((value, k) => (value - solver.target[k]) * blend);
      layers.forEach(({ surface, target: own }, n) => {
        const { slots, weights } = bindings[n];
        const influences = slots.length / surface.count;
        const moved = own.slice();
        slots.forEach((slot, i) => {
          const o = Math.floor(i / influences) * 3;
          for (let k = 0; k < 3; k++) moved[o + k] += shift[slot * 3 + k] * weights[i];
        });
        surface.write(moved, own);
      });
    },
    restore: () => {},
    release: () => surfaces.forEach((surface) => surface.release()),
  };
};

interface Joint {
  node: TransformNode;
  parent: number;
  chain: number;
  level: number;
  distance: number;
}

const collectJoints = (roots: TransformNode[], known: Set<TransformNode>, isDeep: boolean): Joint[] => {
  const joints: Joint[] = [];
  const seen = new Set<TransformNode>();
  const add = (node: TransformNode, parent: number, chain: number) => {
    if (seen.has(node)) return;
    seen.add(node);
    const above = joints[parent];
    const distance = above ? above.distance + Vector3.Distance(above.node.getAbsolutePosition(), node.getAbsolutePosition()) : 0;
    const index = joints.push({ node, parent, chain, level: above ? above.level + 1 : 0, distance }) - 1;
    if (isDeep) node.getChildren((c) => known.has(c as TransformNode), true).forEach((child) => add(child as TransformNode, index, chain));
  };
  roots.forEach((root, chain) => {
    worldSync([root, ...(root.getChildren((c) => known.has(c as TransformNode), false) as TransformNode[])])();
    add(root, -1, chain);
  });
  return joints;
};

const sideLinks = (joints: Joint[], connection: number, chains: number): Array<[number, number]> => {
  if (connection === Connection.Line || chains < 2) return [];
  const links = new Map<string, [number, number]>();
  const link = (a: number, b: number) => links.set(`${Math.min(a, b)},${Math.max(a, b)}`, [a, b]);
  const distance = (a: number, b: number) => Vector3.Distance(joints[a].node.getAbsolutePosition(), joints[b].node.getAbsolutePosition());
  const nearest = (i: number, isWanted: (chain: number) => boolean, count: number) =>
    joints
      .flatMap((other, k) => (other.level === joints[i].level && other.chain !== joints[i].chain && isWanted(other.chain) ? [k] : []))
      .sort((a, b) => distance(i, a) - distance(i, b))
      .slice(0, count)
      .forEach((k) => link(i, k));
  joints.forEach(({ chain }, i) => {
    if (connection === Connection.Automatic) nearest(i, () => true, 2);
    else if (chain + 1 < chains) nearest(i, (other) => other === chain + 1, 1);
    else if (connection === Connection.Loop && chains > 2) nearest(i, (other) => other === 0, 1);
  });
  return [...links.values()];
};

const boneBody = (rig: ClothRig, setup: Setup): ClothBody | null => {
  const { data, owner, colliders, selection } = setup;
  const isSpring = num(data.clothType) === ClothType.Spring;
  const roots = [...new Set(list(data.rootBones).map((b) => rig.transformNodes.get(ptrId(b))).filter((n): n is TransformNode => !!n))];
  const joints = collectJoints(roots, new Set(rig.transformNodes.values()), !isSpring);
  if (joints.length === 0 || (!isSpring && joints.length === roots.length)) return null;
  const target = new Float64Array(joints.length * 3);
  const sync = worldSync(joints.map(({ node }) => node));
  const read = (out: Float64Array) => {
    sync();
    joints.forEach(({ node }, i) => {
      const p = node.getAbsolutePosition();
      out.set([p.x, p.y, p.z], i * 3);
    });
  };
  read(target);
  const painted = joints.map(({ parent }, i) => (selection ? !selection.isMovable(pointAt(target, i)) : parent < 0));
  const fixed = isSpring ? joints.map(() => false) : joints.map(({ parent }, i) => parent < 0 || painted[i]);
  const tethers = joints.map(({ parent, distance }, i): Tether => {
    let root = i;
    while (!fixed[root] && joints[root].parent >= 0) root = joints[root].parent;
    return { parent, root, distance };
  });
  const along = joints.flatMap(({ parent }, i): Array<[number, number]> => (parent >= 0 ? [[parent, i]] : []));
  const solver = createSolver(setup, target, fixed, tethers, { along: [...along, ...sideLinks(joints, num(data.connectionMode), roots.length)], bends: [] }, false);
  if (isSpring) {
    const spring = record(data.springConstraint);
    const reach = num(spring.limitDistance, 0.1) * lossyScaleX(owner);
    solver.particles.forEach((p) => Object.assign(p, { spring: clamp01(num(spring.springPower, 0.03)), maxDistance: Math.min(p.maxDistance, reach) }));
  }
  const rests = joints.map(({ node }) => {
    const meta = node.metadata as { initialPosition?: Vector3; initialRotationQuaternion?: Quaternion } | null;
    return {
      position: (meta?.initialPosition ?? node.position).clone(),
      rotation: (meta?.initialRotationQuaternion ?? node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation)).clone(),
    };
  });
  const children = joints.map((_, i) => joints.flatMap(({ parent }, k) => (parent === i ? [k] : [])));
  const rootTurn = clamp01(num(data.rootRotation, 0.5));
  const restore = () =>
    joints.forEach(({ node }, i) => {
      node.position.copyFrom(rests[i].position);
      if (node.rotationQuaternion) node.rotationQuaternion.copyFrom(rests[i].rotation);
      else node.rotationQuaternion = rests[i].rotation.clone();
    });
  const turn = new Quaternion();
  const blend = blendOf(data);
  const solve = () =>
    joints.forEach(({ node }, i) => {
      node.computeWorldMatrix(true);
      if (isSpring || joints[i].parent >= 0) node.setAbsolutePosition(pointAt(solver.position, i));
      node.computeWorldMatrix(true);
      if (children[i].length === 0) return;
      const from = Vector3.Zero();
      const to = Vector3.Zero();
      for (const k of children[i]) {
        const now = Vector3.TransformCoordinates(joints[k].node.position, node.getWorldMatrix());
        from.addInPlace(now.subtractInPlace(node.getAbsolutePosition()));
        to.addInPlace(pointAt(solver.position, k).subtractInPlace(node.getAbsolutePosition()));
      }
      if (from.lengthSquared() < 1e-18 || to.lengthSquared() < 1e-18) return;
      Quaternion.FromUnitVectorsToRef(from.normalize(), to.normalize(), turn);
      if (fixed[i]) Quaternion.SlerpToRef(Quaternion.Identity(), turn, rootTurn, turn);
      setWorldRotation(node, turn.multiply(node.absoluteRotationQuaternion));
    });
  const write = () => {
    if (blend === 1) {
      solve();
      return;
    }
    const poses = joints.map(({ node }) => ({ position: node.position.clone(), rotation: (node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation)).clone() }));
    solve();
    joints.forEach(({ node }, i) => {
      const { position, rotation } = poses[i];
      const length = position.length() + (node.position.length() - position.length()) * blend;
      Vector3.LerpToRef(position, node.position, blend, node.position);
      if (!isSpring && node.position.lengthSquared() > 1e-18) node.position.normalize().scaleInPlace(length);
      node.rotationQuaternion = Quaternion.Slerp(rotation, node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation), blend);
      node.computeWorldMatrix(true);
    });
  };
  return {
    solver,
    colliders,
    frame: owner,
    followShare: followShareOf(data),
    nodes: joints.map(({ node }) => node),
    isActive: () => true,
    read: () => read(solver.target),
    write,
    restore,
    release: () => {},
  };
};

export const setupMagicaBones = (rig: ClothRig): ClothBody[] =>
  readSetups(rig)
    .filter(({ data }) => num(data.clothType) !== ClothType.Mesh)
    .map((setup) => boneBody(rig, setup))
    .filter((body): body is ClothBody => !!body);

export const setupMagicaMeshes = (rig: ClothRig): ClothBody[] =>
  readSetups(rig)
    .filter(({ data }) => num(data.clothType) === ClothType.Mesh)
    .map((setup) => meshBody(rig, setup))
    .filter((body): body is ClothBody => !!body);

export const clothedMeshIds = (objects: ClothRig["objects"]): { gameObjects: Set<string>; renderers: Set<string> } => ({
  gameObjects: new Set(collectObjects(objects, "Cloth").map((cloth) => ptrId(cloth.m_GameObject))),
  renderers: new Set(collectObjects(objects, "MagicaCloth").flatMap((cloth) => list(record(cloth.serializeData).sourceRenderers).map(ptrId))),
});
