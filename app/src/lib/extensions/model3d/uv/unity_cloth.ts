import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { ClothSolver, defaultParticle, findTethers, type ClothLink } from "./cloth_solver";
import { ClothSurface } from "./cloth_surface";
import { collectObjects, nodeOfGameObject, RoundCollider, surfaceBody, type ClothBody, type ClothRig, type Json, type RoundEnd } from "./cloth_system";
import { num, ptrId, vec } from "./dynamic_bone";
import type { JSONValue } from "./types";

const GRAVITY = 9.81;
const STIFFNESS_FREQUENCY = 10;
const RANDOM_INTERVAL = 1 / 50;
const UNLIMITED = 1e30;
const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];

const limitOf = (value: JSONValue | undefined): number => {
  const limit = num(value, Infinity);
  return limit >= UNLIMITED ? Infinity : Math.max(limit, 0);
};

const clamp01 = (value: number): number => Math.min(Math.max(value, 0), 1);

const createRandom = () => {
  let seed = 0x2545f491;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x80000000 - 1;
  };
};

const readColliders = (rig: ClothRig, cloth: Json): RoundCollider[] => {
  const spheres = new Map<string, RoundEnd>();
  for (const data of collectObjects(rig.objects, "SphereCollider")) {
    const node = nodeOfGameObject(rig, data.m_GameObject);
    if (node) spheres.set(String(data.path_id), { node, center: vec(data.m_Center), radius: num(data.m_Radius, 0.5) });
  }
  const pairs = ((cloth.m_SphereColliders ?? []) as JSONValue[]).flatMap((pair) => {
    const pointers = Array.isArray(pair) ? pair : [(pair as Json)?.first, (pair as Json)?.second];
    const ends = pointers.map((pointer) => spheres.get(ptrId(pointer))).filter((end): end is RoundEnd => !!end);
    return ends.length > 0 ? [new RoundCollider(ends)] : [];
  });
  const wanted = new Set(((cloth.m_CapsuleColliders ?? []) as JSONValue[]).map(ptrId));
  const capsules = collectObjects(rig.objects, "CapsuleCollider").flatMap((data) => {
    const node = wanted.has(String(data.path_id)) ? nodeOfGameObject(rig, data.m_GameObject) : null;
    if (!node) return [];
    const radius = num(data.m_Radius, 0.5);
    const center = vec(data.m_Center);
    const reach = (AXES[num(data.m_Direction, 1)] ?? AXES[1]).scale(Math.max(num(data.m_Height) / 2 - radius, 0));
    if (reach.lengthSquared() === 0) return [new RoundCollider([{ node, center, radius }])];
    return [new RoundCollider([{ node, center: center.add(reach), radius }, { node, center: center.subtract(reach), radius }])];
  });
  return [...pairs, ...capsules];
};

export const setupUnityCloths = (rig: ClothRig): ClothBody[] =>
  collectObjects(rig.objects, "Cloth").flatMap((cloth) => {
    const gameObject = ptrId(cloth.m_GameObject);
    const mesh = rig.meshes.find((m) => String(m.metadata?.gameObjectId ?? "") === gameObject);
    const renderer = collectObjects(rig.objects, "SkinnedMeshRenderer").find((r) => ptrId(r.m_GameObject) === gameObject);
    const owner = nodeOfGameObject(rig, cloth.m_GameObject);
    const surface = mesh && owner ? ClothSurface.create(mesh, renderer?.transformedPositions as never) : null;
    if (!surface || !owner) return [];
    const coefficients = (cloth.m_Coefficients ?? []) as Json[];
    if (coefficients.length !== surface.count) {
      console.warn(`[model3d] Cloth on "${mesh!.name}" skipped: ${coefficients.length} coefficients for ${surface.count} vertices`);
      return [];
    }
    const rate = Math.min(Math.max(num(cloth.m_SolverFrequency, 120), 30), 240);
    const perStep = (value: number) => 1 - Math.pow(1 - clamp01(value), STIFFNESS_FREQUENCY / rate);
    const particles = coefficients.map((c) => {
      const maxDistance = limitOf(c.maxDistance);
      return { ...defaultParticle(), fixed: maxDistance === 0, maxDistance, backstop: limitOf(c.collisionSphereDistance), damping: perStep(num(cloth.m_Damping)) };
    });
    if (particles.every((p) => p.fixed) || particles.every((p) => p.maxDistance === Infinity)) return [];
    const target = new Float64Array(surface.count * 3);
    surface.pose(target, new Float64Array(target.length));
    const lengthOf = (a: number, b: number) => Math.hypot(target[a * 3] - target[b * 3], target[a * 3 + 1] - target[b * 3 + 1], target[a * 3 + 2] - target[b * 3 + 2]);
    const { sides, bends } = surface.edges();
    const link = (pairs: Array<[number, number]>, stiffness: number): ClothLink[] => (stiffness > 0 ? pairs.map(([a, b]) => ({ a, b, length: lengthOf(a, b), stiffness })) : []);
    if (num(cloth.m_UseTethers, 1) !== 0) {
      findTethers(surface.count, sides, (i) => particles[i].fixed, lengthOf).forEach(({ root, distance }, i) => {
        if (!particles[i].fixed && root >= 0) Object.assign(particles[i], { root, tetherMax: distance });
      });
    }
    const gravity = num(cloth.m_UseGravity, 1) !== 0 ? GRAVITY : 0;
    const steady = vec(cloth.m_ExternalAcceleration);
    steady.y -= gravity;
    const spread = vec(cloth.m_RandomAcceleration);
    const random = createRandom();
    const gust = new Vector3();
    let age = Infinity;
    const acceleration = (out: Vector3) => {
      age += 1 / rate;
      if (age >= RANDOM_INTERVAL) {
        gust.set(random() * spread.x, random() * spread.y, random() * spread.z);
        age = 0;
      }
      out.copyFrom(steady).addInPlace(gust);
    };
    const solver = new ClothSolver(particles, [...link(sides, perStep(num(cloth.m_StretchingStiffness, 1))), ...link(bends, perStep(num(cloth.m_BendingStiffness)))], {
      rate,
      friction: clamp01(num(cloth.m_Friction, 0.5)),
      velocityAttenuation: 0,
      acceleration,
    });
    const frame = rig.transformNodes.get(ptrId(renderer?.m_RootBone)) ?? owner;
    return [surfaceBody(surface, { solver, colliders: readColliders(rig, cloth), frame, followShare: 1 - clamp01(num(cloth.m_WorldVelocityScale, 0.5)) })];
  });
