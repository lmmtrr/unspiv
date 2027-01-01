export const RAIN_CELL = 0.01;
export const RAIN_BUCKETS = 16384;
export const RAIN_WIDTH = 512;
export const RAIN_HEIGHT = 256;
export const RAIN_REACH = 1.5;

const MAX_DROPS = 26000;
const MAX_RESTING = 9000;
const MAX_ENTITIES = 28000;
const DROPS_PER_AREA = 14000;
const HEADERS = RAIN_BUCKETS / 2;
export const RAIN_ENTITIES = HEADERS;
export const RAIN_REFS = HEADERS + MAX_ENTITIES * 2;
const MAX_ITEMS = (RAIN_WIDTH * RAIN_HEIGHT - RAIN_REFS) * 4;
const STEP = 1 / 30;
const STAGGER = 6;
const CRITICAL_RADIUS = 0.0031;
const MAX_RADIUS = 0.0052;
const FILM_LENGTH = 0.007;
const FILM_MAX_RADIUS = 0.0056;
const FILM_COST = 0.0009 ** 3;
const FILM_DRYING = 3;
const SETTLE_SECONDS = 9;
const CATCH_UP_STEPS = 5;
const CATCH_UP_MILLISECONDS = 6;
const CAPTURE_HOLD_SECONDS = 2;
const POOL_SLOPE = 0.12;
const POOL_DRAIN = 0.0008;
const BEAD_PACE = 2.5;
const BEAD_WANDER = 0.2;
const SHOWER_SPAWN = 1.4;
const SHOWER_RUNS = 3;
const UNFED_WATER = 0.05;
const UNFED_DRYING = 4;
const UNFED_LOSS = 0.0006;

const RESTING = 0;
const RUNNING = 1;
const TRAIL = 2;
const FADING = 3;

export interface RainSurface {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  skinIndices: ArrayLike<number> | null;
  sections: Array<{ first: number; count: number; weight: number; keep?: (a: number, b: number, c: number) => boolean; beads?: boolean }>;
}

export type DownOf = (bone: number, out: Float32Array) => unknown;

export const rainBucket = (x: number, y: number, z: number): number =>
  (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (RAIN_BUCKETS - 1);

const createRandom = (seed: number): (() => number) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const createRainClock = (): ((live: number, capture: number | null) => number) => {
  let lastLive = Infinity;
  let lastCapture = Infinity;
  let heldUntil = -Infinity;
  return (live, capture) => {
    const passed = capture === null ? live - lastLive : capture - lastCapture;
    const held = capture === null && live < heldUntil;
    lastLive = live;
    if (capture !== null) {
      lastCapture = capture;
      heldUntil = live + CAPTURE_HOLD_SECONDS;
    }
    return !held && passed > 0 && passed < 1 ? passed : 0;
  };
};

export class RainSimulation {
  readonly data = new Float32Array(RAIN_WIDTH * RAIN_HEIGHT * 4);
  count = 0;
  private readonly random = createRandom(20261222);
  private readonly corners: Uint32Array;
  private readonly neighbors: Int32Array;
  private readonly normals: Float32Array;
  private readonly bones: Uint32Array;
  private readonly cumulative: Float64Array;
  private readonly beads: Uint8Array;
  private readonly positions: Float32Array;
  private readonly capacity: number;
  private readonly downs = new Map<number, Float32Array>();
  private readonly x = new Float32Array(MAX_DROPS);
  private readonly y = new Float32Array(MAX_DROPS);
  private readonly z = new Float32Array(MAX_DROPS);
  private readonly radius = new Float32Array(MAX_DROPS);
  private readonly shown = new Float32Array(MAX_DROPS);
  private readonly limit = new Float32Array(MAX_DROPS);
  private readonly growth = new Float32Array(MAX_DROPS);
  private readonly life = new Float32Array(MAX_DROPS);
  private readonly wander = new Float32Array(MAX_DROPS);
  private readonly travelled = new Float32Array(MAX_DROPS);
  private readonly fromX = new Float32Array(MAX_DROPS);
  private readonly fromY = new Float32Array(MAX_DROPS);
  private readonly fromZ = new Float32Array(MAX_DROPS);
  private readonly triangle = new Int32Array(MAX_DROPS);
  private readonly mode = new Uint8Array(MAX_DROPS);
  private readonly heads = new Int32Array(RAIN_BUCKETS);
  private readonly links = new Int32Array(MAX_DROPS);
  private readonly starts = new Int32Array(RAIN_BUCKETS + 1);
  private readonly refBucket = new Int32Array(MAX_ITEMS);
  private readonly refDrop = new Int32Array(MAX_ITEMS);
  private readonly buckets = new Int32Array(64);
  private readonly showered: Float32Array;
  private readonly showerSums: Float64Array;
  private showering = false;
  private filmCount = 0;
  private pendingSpawn = 0;
  private remainder = 0;
  private settle = 0;
  private lastWetness = 0;
  private frame = 0;

  constructor(surface: RainSurface) {
    const { positions, normals, indices, skinIndices, sections } = surface;
    this.positions = positions;
    const corners: number[] = [];
    const areas: number[] = [];
    const faces: number[] = [];
    const beading: number[] = [];
    let area = 0;
    for (const { first, count, weight, keep, beads } of sections) {
      if (!(weight > 0)) continue;
      for (let i = first; i + 2 < first + count; i += 3) {
        if (keep && !keep(indices[i], indices[i + 1], indices[i + 2])) continue;
        const a = indices[i] * 3;
        const b = indices[i + 1] * 3;
        const c = indices[i + 2] * 3;
        const ux = positions[b] - positions[a];
        const uy = positions[b + 1] - positions[a + 1];
        const uz = positions[b + 2] - positions[a + 2];
        const vx = positions[c] - positions[a];
        const vy = positions[c + 1] - positions[a + 1];
        const vz = positions[c + 2] - positions[a + 2];
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const length = Math.hypot(nx, ny, nz);
        if (!(length > 1e-12)) continue;
        const outward = nx * normals[a] + ny * normals[a + 1] + nz * normals[a + 2] < 0 ? -1 : 1;
        if (outward > 0) corners.push(indices[i], indices[i + 1], indices[i + 2]);
        else corners.push(indices[i], indices[i + 2], indices[i + 1]);
        faces.push((nx / length) * outward, (ny / length) * outward, (nz / length) * outward);
        area += length * 0.5 * weight;
        areas.push(area);
        beading.push(beads ? 1 : 0);
      }
    }
    this.corners = Uint32Array.from(corners);
    this.normals = Float32Array.from(faces);
    this.cumulative = Float64Array.from(areas);
    this.beads = Uint8Array.from(beading);
    this.bones = new Uint32Array(areas.length);
    if (skinIndices) this.bones.forEach((_, t) => (this.bones[t] = skinIndices[corners[t * 3] * 4]));
    this.capacity = Math.min(MAX_RESTING, area * DROPS_PER_AREA);
    this.neighbors = this.connect();
    this.showered = new Float32Array(areas.length);
    this.showerSums = new Float64Array(areas.length);
  }

  setWater(waterAt: (vertex: number) => number): void {
    const { cumulative, corners, showered, showerSums } = this;
    this.showering = true;
    let sum = 0;
    for (let t = 0; t < showered.length; t++) {
      showered[t] = (waterAt(corners[t * 3]) + waterAt(corners[t * 3 + 1]) + waterAt(corners[t * 3 + 2])) / 3;
      sum += (cumulative[t] - (t > 0 ? cumulative[t - 1] : 0)) * showered[t];
      showerSums[t] = sum;
    }
  }

  private dryingAt(i: number): number {
    return this.showering && this.showered[this.triangle[i]] < UNFED_WATER ? UNFED_DRYING : 1;
  }

  private connect(): Int32Array {
    const { corners, positions } = this;
    const welded = new Map<string, number>();
    const ids = new Map<number, number>();
    const idOf = (vertex: number): number => {
      let id = ids.get(vertex);
      if (id === undefined) {
        const key = `${Math.round(positions[vertex * 3] * 2e4)},${Math.round(positions[vertex * 3 + 1] * 2e4)},${Math.round(positions[vertex * 3 + 2] * 2e4)}`;
        id = welded.get(key) ?? welded.size;
        welded.set(key, id);
        ids.set(vertex, id);
      }
      return id;
    };
    const neighbors = new Int32Array(corners.length).fill(-1);
    const edges = new Map<number, number>();
    for (let e = 0; e < corners.length; e++) {
      const t = Math.floor(e / 3);
      const a = idOf(corners[e]);
      const b = idOf(corners[t * 3 + ((e + 1) % 3)]);
      const key = Math.min(a, b) * 2 ** 24 + Math.max(a, b);
      const other = edges.get(key);
      if (other === undefined) {
        edges.set(key, e);
      } else if (neighbors[other] < 0) {
        neighbors[other] = t;
        neighbors[e] = Math.floor(other / 3);
      }
    }
    return neighbors;
  }

  drops(): Array<{ x: number; y: number; z: number; radius: number; running: boolean }> {
    return Array.from({ length: this.count }, (_, i) => ({ x: this.x[i], y: this.y[i], z: this.z[i], radius: this.radius[i], running: this.mode[i] === RUNNING, film: this.mode[i] === TRAIL })).filter((d) => !d.film);
  }

  filmArea(): number {
    let area = 0;
    for (let i = 0; i < this.count; i++) {
      if (this.mode[i] === TRAIL) area += Math.hypot(this.x[i] - this.fromX[i], this.y[i] - this.fromY[i], this.z[i] - this.fromZ[i]) * this.shown[i] * 2;
    }
    return area;
  }

  advance(seconds: number, wetness: number, downOf: DownOf): boolean {
    if (this.cumulative.length === 0) return false;
    if (wetness <= 0) {
      const changed = this.count > 0;
      this.count = 0;
      this.lastWetness = 0;
      this.settle = 0;
      if (changed) this.write(downOf);
      return changed;
    }
    if (!this.showering && Math.abs(wetness - this.lastWetness) > 1e-4) {
      this.settle = Math.min(SETTLE_SECONDS, this.settle + SETTLE_SECONDS * Math.min(1, Math.abs(wetness - this.lastWetness) * 2 + 0.2));
      this.lastWetness = wetness;
    }
    this.remainder = Math.min(this.remainder + seconds, STEP * 4);
    let steps = Math.floor(this.remainder / STEP);
    this.remainder -= steps * STEP;
    if (steps === 0) return false;
    for (let i = 0; i < steps; i++) this.step(wetness, downOf);
    const started = performance.now();
    for (let i = 0; i < CATCH_UP_STEPS && this.settle > 0 && performance.now() - started < CATCH_UP_MILLISECONDS; i++) {
      this.step(wetness, downOf);
      steps++;
    }
    this.settle = Math.max(0, this.settle - steps * STEP);
    this.write(downOf);
    return true;
  }

  private step(wetness: number, downOf: DownOf): void {
    this.frame++;
    this.downs.clear();
    this.link();
    const total = this.count;
    const crowd = 1 + 4 * (this.filmCount / (MAX_DROPS - MAX_RESTING)) ** 4;
    this.filmCount = 0;
    for (let i = 0; i < total; i++) {
      const mode = this.mode[i];
      if (mode === FADING) {
        this.shown[i] *= 0.72;
        continue;
      }
      if (mode === TRAIL) {
        this.filmCount++;
        this.life[i] -= STEP * crowd * this.dryingAt(i);
        if (this.life[i] <= 0) this.dry(i);
        else this.shown[i] += (this.radius[i] * Math.min(1, this.life[i] / FILM_DRYING) ** 0.7 - this.shown[i]) * 0.2;
        continue;
      }
      const pace = this.beads[this.triangle[i]] ? BEAD_PACE : 1;
      this.life[i] -= STEP * (mode === RUNNING ? this.dryingAt(i) : pace);
      if (mode === RUNNING && this.dryingAt(i) > 1) this.radius[i] -= STEP * UNFED_LOSS;
      if (mode === RUNNING) {
        this.run(i, wetness, downOf);
      } else {
        if (this.life[i] <= 0) this.radius[i] -= STEP * 0.00016 * pace;
        else if (this.radius[i] < this.limit[i]) this.radius[i] += this.growth[i] * (this.showering ? this.showered[this.triangle[i]] * SHOWER_RUNS : 1) * pace * STEP * (0.4 + 2.4 * wetness ** 1.4);
        if (this.radius[i] < 0.00016) this.mode[i] = FADING;
        else if ((i + this.frame) % STAGGER === 0) {
          this.collect(i, 0.8);
          if (this.radius[i] < 0.0015 && this.random() < 0.3) this.soak(i);
        }
        if (this.mode[i] === RESTING && this.radius[i] > this.criticalAt(i)) {
          const down = this.downAt(this.triangle[i], downOf);
          if (this.slopeAt(this.triangle[i], down) * this.radius[i] > this.criticalAt(i)) this.release(i);
        }
      }
      this.shown[i] += (this.radius[i] - this.shown[i]) * 0.22;
    }
    this.compact();
    this.spawn(wetness, downOf);
  }

  private criticalAt(i: number): number {
    const cx = Math.floor(this.x[i] * 60);
    const cy = Math.floor(this.y[i] * 60);
    const cz = Math.floor(this.z[i] * 60);
    return CRITICAL_RADIUS * (0.82 + 0.4 * (rainBucket(cx, cy, cz) / RAIN_BUCKETS));
  }

  private release(i: number): void {
    this.mode[i] = RUNNING;
    this.life[i] = 12;
    this.wander[i] = (this.random() - 0.5) * 0.4;
    this.anchor(i);
  }

  private anchor(i: number): void {
    this.travelled[i] = 0;
    this.fromX[i] = this.x[i];
    this.fromY[i] = this.y[i];
    this.fromZ[i] = this.z[i];
  }

  private dry(i: number): void {
    if (this.random() > 0.3) {
      this.mode[i] = FADING;
      return;
    }
    this.place(i, this.x[i], this.y[i], this.z[i], this.triangle[i], 0.0004 + 0.0006 * this.random());
    this.shown[i] = Math.min(this.shown[i], this.radius[i]);
    this.mode[i] = RESTING;
    this.life[i] = 3 + this.random() * 6;
  }

  private filmAt(x: number, y: number, z: number, t: number, contact: number): number {
    const n = this.normals;
    const reach = FILM_LENGTH + 0.002;
    let best = -1;
    let nearest = contact;
    for (let cx = Math.floor((x - reach) / RAIN_CELL); cx <= Math.floor((x + reach) / RAIN_CELL); cx++) {
      for (let cy = Math.floor((y - reach) / RAIN_CELL); cy <= Math.floor((y + reach) / RAIN_CELL); cy++) {
        for (let cz = Math.floor((z - reach) / RAIN_CELL); cz <= Math.floor((z + reach) / RAIN_CELL); cz++) {
          for (let j = this.heads[rainBucket(cx, cy, cz)]; j >= 0; j = this.links[j]) {
            if (this.mode[j] !== TRAIL) continue;
            const ax = this.fromX[j];
            const ay = this.fromY[j];
            const az = this.fromZ[j];
            const bx = this.x[j] - ax;
            const by = this.y[j] - ay;
            const bz = this.z[j] - az;
            const h = Math.max(0, Math.min(1, ((x - ax) * bx + (y - ay) * by + (z - az) * bz) / Math.max(1e-12, bx * bx + by * by + bz * bz)));
            const ratio = Math.hypot(x - ax - bx * h, y - ay - by * h, z - az - bz * h) / this.radius[j];
            const o = this.triangle[j] * 3;
            if (ratio < nearest && n[t * 3] * n[o] + n[t * 3 + 1] * n[o + 1] + n[t * 3 + 2] * n[o + 2] > 0) {
              nearest = ratio;
              best = j;
            }
          }
        }
      }
    }
    return best;
  }

  private soak(i: number): void {
    const film = this.filmAt(this.x[i], this.y[i], this.z[i], this.triangle[i], 0.95);
    if (film < 0 || this.life[film] < FILM_DRYING * 0.6) return;
    this.mode[i] = FADING;
    this.life[film] += 0.25;
  }

  private downAt(triangle: number, downOf: DownOf): Float32Array {
    const bone = this.bones[triangle];
    let down = this.downs.get(bone);
    if (!down) {
      down = new Float32Array([0, -1, 0]);
      downOf(bone, down);
      this.downs.set(bone, down);
    }
    return down;
  }

  private slopeAt(t: number, down: Float32Array): number {
    const n = this.normals;
    const facing = down[0] * n[t * 3] + down[1] * n[t * 3 + 1] + down[2] * n[t * 3 + 2];
    return Math.sqrt(Math.max(0, 1 - facing * facing));
  }

  private run(i: number, wetness: number, downOf: DownOf): void {
    const t = this.triangle[i];
    const down = this.downAt(t, downOf);
    const slope = this.slopeAt(t, down);
    const critical = this.criticalAt(i);
    const push = (this.radius[i] / critical) ** 2 * slope;
    if (push < 0.62 || this.life[i] <= 0) {
      if (this.travelled[i] > 0.0005) this.lay(i, wetness, 0, 0, 0);
      this.mode[i] = RESTING;
      this.limit[i] = this.radius[i];
      this.life[i] = 3 + this.random() * 6;
      return;
    }
    const n = this.normals;
    const nx = n[t * 3];
    const ny = n[t * 3 + 1];
    const nz = n[t * 3 + 2];
    const facing = down[0] * nx + down[1] * ny + down[2] * nz;
    const dx = (down[0] - nx * facing) / slope;
    const dy = (down[1] - ny * facing) / slope;
    const dz = (down[2] - nz * facing) / slope;
    this.wander[i] += (this.random() - 0.5) * 0.34 - this.wander[i] * 0.09;
    const bend = Math.max(-0.7, Math.min(0.7, this.wander[i])) * (this.beads[t] ? BEAD_WANDER : 1);
    const sx = ny * dz - nz * dy;
    const sy = nz * dx - nx * dz;
    const sz = nx * dy - ny * dx;
    const speed = Math.min(0.13, 0.014 + 0.034 * (push - 0.62)) * (0.35 + 1.3 * this.random()) * (0.75 + 1.1 * wetness);
    const distance = speed * STEP;
    const c = Math.cos(bend) * distance;
    const s = Math.sin(bend) * distance;
    const [x, y, z] = [this.x[i], this.y[i], this.z[i]];
    if (!this.walk(i, dx * c + sx * s, dy * c + sy * s, dz * c + sz * s, down)) {
      this.lay(i, wetness, 0, 0, 0);
      this.mode[i] = FADING;
      return;
    }
    if (Math.hypot(this.x[i] - x, this.y[i] - y, this.z[i] - z) < distance * POOL_SLOPE) this.radius[i] -= STEP * POOL_DRAIN;
    this.travelled[i] += distance;
    if (this.travelled[i] > FILM_LENGTH) this.lay(i, wetness, sx, sy, sz);
    this.collect(i, 0.92);
  }

  private lay(i: number, wetness: number, sx: number, sy: number, sz: number): void {
    const t = this.triangle[i];
    if (this.beads[t]) {
      this.anchor(i);
      return;
    }
    const life = 4 + 5 * wetness + this.random() * 3;
    const film = this.filmAt((this.x[i] + this.fromX[i]) / 2, (this.y[i] + this.fromY[i]) / 2, (this.z[i] + this.fromZ[i]) / 2, t, 0.75);
    if (film >= 0) {
      this.life[film] = Math.max(this.life[film], life);
      this.radius[film] = Math.min(FILM_MAX_RADIUS * (0.55 + 0.45 * wetness), Math.max(this.radius[film], this.radius[i] * 0.8) + 0.0002);
      const side = (this.x[film] - this.x[i]) * sx + (this.y[film] - this.y[i]) * sy + (this.z[film] - this.z[i]) * sz;
      this.wander[i] += Math.max(-0.4, Math.min(0.4, side * 160));
    } else if (this.count < MAX_DROPS) {
      const j = this.count++;
      this.place(j, this.x[i], this.y[i], this.z[i], t, this.radius[i] * (0.72 + 0.3 * this.random()));
      this.fromX[j] = this.fromX[i];
      this.fromY[j] = this.fromY[i];
      this.fromZ[j] = this.fromZ[i];
      this.shown[j] = this.radius[i] * 0.8;
      this.mode[j] = TRAIL;
      this.life[j] = life;
      this.radius[i] = Math.cbrt(Math.max(0, this.radius[i] ** 3 - FILM_COST));
    }
    this.anchor(i);
  }

  private place(i: number, x: number, y: number, z: number, t: number, radius: number): void {
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.triangle[i] = t;
    this.radius[i] = radius;
    this.limit[i] = radius;
    this.growth[i] = 0;
    this.wander[i] = 0;
    this.travelled[i] = 0;
    this.links[i] = -1;
  }

  private walk(i: number, mx: number, my: number, mz: number, down: Float32Array | null = null): boolean {
    const { positions: p, corners, normals: n, neighbors } = this;
    let t = this.triangle[i];
    let x = this.x[i];
    let y = this.y[i];
    let z = this.z[i];
    let groove = -1;
    for (let hop = 0; hop < 24; hop++) {
      const nx = n[t * 3];
      const ny = n[t * 3 + 1];
      const nz = n[t * 3 + 2];
      let nearest = 1;
      let exit = -1;
      for (let e = 0; e < 3; e++) {
        if (e === groove) continue;
        const a = corners[t * 3 + e] * 3;
        const b = corners[t * 3 + ((e + 1) % 3)] * 3;
        const ex = p[b] - p[a];
        const ey = p[b + 1] - p[a + 1];
        const ez = p[b + 2] - p[a + 2];
        const ix = ny * ez - nz * ey;
        const iy = nz * ex - nx * ez;
        const iz = nx * ey - ny * ex;
        const toward = mx * ix + my * iy + mz * iz;
        if (toward >= 0) continue;
        const here = Math.max(0, (x - p[a]) * ix + (y - p[a + 1]) * iy + (z - p[a + 2]) * iz);
        const at = here / -toward;
        if (at < nearest) {
          nearest = at;
          exit = e;
        }
      }
      x += mx * nearest;
      y += my * nearest;
      z += mz * nearest;
      if (exit < 0) break;
      const next = neighbors[t * 3 + exit];
      if (next < 0) return false;
      const left = Math.hypot(mx, my, mz) * (1 - nearest);
      if (down) {
        const a = corners[t * 3 + exit] * 3;
        const b = corners[t * 3 + ((exit + 1) % 3)] * 3;
        const ex = p[b] - p[a];
        const ey = p[b + 1] - p[a + 1];
        const ez = p[b + 2] - p[a + 2];
        const [ox, oy, oz] = [n[next * 3], n[next * 3 + 1], n[next * 3 + 2]];
        const onward = down[0] * (ey * oz - ez * oy) + down[1] * (ez * ox - ex * oz) + down[2] * (ex * oy - ey * ox);
        if (onward < 0) {
          const edge = ex * ex + ey * ey + ez * ez;
          const along = (down[0] * ex + down[1] * ey + down[2] * ez) / Math.max(edge, 1e-18);
          if (Math.abs(along) * Math.sqrt(edge) < POOL_SLOPE) break;
          [mx, my, mz] = [ex * along * left, ey * along * left, ez * along * left];
          groove = exit;
          continue;
        }
      }
      groove = -1;
      t = next;
      const lift = mx * n[t * 3] + my * n[t * 3 + 1] + mz * n[t * 3 + 2];
      mx -= n[t * 3] * lift;
      my -= n[t * 3 + 1] * lift;
      mz -= n[t * 3 + 2] * lift;
      const length = Math.hypot(mx, my, mz);
      if (left < 1e-9 || length < 1e-12) break;
      mx *= left / length;
      my *= left / length;
      mz *= left / length;
    }
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.triangle[i] = t;
    return true;
  }

  private collect(i: number, contact: number): void {
    const { x, y, z, radius, mode, normals: n } = this;
    const reach = radius[i] * 2;
    const x0 = Math.floor((x[i] - reach) / RAIN_CELL);
    const x1 = Math.floor((x[i] + reach) / RAIN_CELL);
    const y0 = Math.floor((y[i] - reach) / RAIN_CELL);
    const y1 = Math.floor((y[i] + reach) / RAIN_CELL);
    const z0 = Math.floor((z[i] - reach) / RAIN_CELL);
    const z1 = Math.floor((z[i] + reach) / RAIN_CELL);
    const t = this.triangle[i] * 3;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        for (let cz = z0; cz <= z1; cz++) {
          for (let j = this.heads[rainBucket(cx, cy, cz)]; j >= 0; j = this.links[j]) {
            if (j === i || mode[j] >= TRAIL || radius[j] > radius[i] || (radius[j] === radius[i] && j > i)) continue;
            if (mode[j] === RUNNING && mode[i] !== RUNNING) continue;
            const near = (radius[i] + radius[j]) * contact;
            const dx = x[j] - x[i];
            const dy = y[j] - y[i];
            const dz = z[j] - z[i];
            if (dx * dx + dy * dy + dz * dz > near * near) continue;
            const o = this.triangle[j] * 3;
            if (n[t] * n[o] + n[t + 1] * n[o + 1] + n[t + 2] * n[o + 2] < 0) continue;
            const own = radius[i] ** 3;
            const added = radius[j] ** 3;
            const joined = Math.min(MAX_RADIUS, Math.cbrt(own + added));
            const share = added / (own + added);
            if (mode[i] !== RUNNING) this.walk(i, dx * share, dy * share, dz * share);
            radius[i] = joined;
            this.limit[i] = Math.max(this.limit[i], joined);
            this.life[i] = Math.max(this.life[i], 3);
            mode[j] = FADING;
          }
        }
      }
    }
  }

  private spawn(wetness: number, downOf: DownOf): void {
    const cumulative = this.showering ? this.showerSums : this.cumulative;
    const area = cumulative[cumulative.length - 1];
    if (!(area > 0)) return;
    const target = this.capacity * wetness;
    const rate = this.showering ? area * DROPS_PER_AREA * SHOWER_SPAWN : target * (0.22 + 0.5 * wetness * wetness);
    this.pendingSpawn = Math.min(this.pendingSpawn + rate * STEP, 600);
    let resting = 0;
    for (let i = 0; i < this.count; i++) if (this.mode[i] !== TRAIL) resting++;
    if (resting > target) {
      this.pendingSpawn = 0;
      if (this.showering) return;
      const extra = Math.ceil((resting - target) * 0.03);
      for (let k = 0; k < extra; k++) {
        const i = Math.floor(this.random() * this.count);
        if (this.mode[i] === RESTING) this.life[i] = 0;
      }
      return;
    }
    const { corners, positions: p, normals: n } = this;
    for (; this.pendingSpawn >= 1 && this.count < MAX_DROPS; this.pendingSpawn--) {
      const pick = this.random() * area;
      let low = 0;
      let high = cumulative.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (cumulative[middle] < pick) low = middle + 1;
        else high = middle;
      }
      const down = this.downAt(low, downOf);
      const up = -(down[0] * n[low * 3] + down[1] * n[low * 3 + 1] + down[2] * n[low * 3 + 2]);
      if (!this.showering && this.random() > 0.62 + 0.55 * up) continue;
      let u = this.random();
      let v = this.random();
      if (u + v > 1) {
        u = 1 - u;
        v = 1 - v;
      }
      const a = corners[low * 3] * 3;
      const b = corners[low * 3 + 1] * 3;
      const c = corners[low * 3 + 2] * 3;
      const w = 1 - u - v;
      const i = this.count++;
      const x = p[a] * w + p[b] * u + p[c] * v;
      const y = p[a + 1] * w + p[b + 1] * u + p[c + 1] * v;
      const z = p[a + 2] * w + p[b + 2] * u + p[c + 2] * v;
      this.place(i, x, y, z, low, 0.0002 + 0.00025 * this.random());
      const size = this.random();
      const runs = this.random() < (0.008 + 0.075 * wetness ** 1.4) * (this.showering ? SHOWER_RUNS : 1) * (this.beads[low] ? BEAD_PACE : 1);
      this.shown[i] = 0;
      this.mode[i] = RESTING;
      this.limit[i] = runs ? MAX_RADIUS : 0.00045 + 0.0019 * size ** 4;
      this.growth[i] = runs ? 0.0003 + 0.0003 * this.random() : 0.0001 + 0.0002 * this.random();
      this.life[i] = runs ? 30 : 5 + this.random() * 13;
    }
  }

  private compact(): void {
    for (let i = 0; i < this.count; ) {
      if (this.mode[i] !== FADING || this.shown[i] > 0.0001) {
        i++;
        continue;
      }
      const last = --this.count;
      if (i === last) break;
      for (const list of [this.x, this.y, this.z, this.radius, this.shown, this.limit, this.growth, this.life, this.wander, this.travelled, this.fromX, this.fromY, this.fromZ, this.triangle, this.mode]) {
        list[i] = list[last];
      }
    }
  }

  private link(): void {
    this.heads.fill(-1);
    for (let i = 0; i < this.count; i++) {
      const bucket = rainBucket(Math.floor(this.x[i] / RAIN_CELL), Math.floor(this.y[i] / RAIN_CELL), Math.floor(this.z[i] / RAIN_CELL));
      this.links[i] = this.heads[bucket];
      this.heads[bucket] = i;
    }
  }

  private write(downOf: DownOf): void {
    const { data, starts, refBucket, refDrop, buckets } = this;
    starts.fill(0);
    let refs = 0;
    let entities = 0;
    const add = (ax: number, ay: number, az: number, radius: number, bx: number, by: number, bz: number, film: boolean, t: number): void => {
      if (entities >= MAX_ENTITIES || radius < 1e-5) return;
      const at = (RAIN_ENTITIES + entities * 2) * 4;
      data[at] = ax;
      data[at + 1] = ay;
      data[at + 2] = az;
      data[at + 3] = radius;
      data[at + 4] = bx;
      data[at + 5] = by;
      data[at + 6] = bz;
      data[at + 7] = film ? 1 : 0;
      const reach = film ? radius * 1.2 + 0.0017 : radius * RAIN_REACH + 0.0003;
      const nx = this.normals[t * 3];
      const ny = this.normals[t * 3 + 1];
      const nz = this.normals[t * 3 + 2];
      const depth = RAIN_CELL * 0.5 * (Math.abs(nx) + Math.abs(ny) + Math.abs(nz)) + reach * 0.4 + 0.001;
      const ex = film ? bx : ax;
      const ey = film ? by : ay;
      const ez = film ? bz : az;
      let used = 0;
      for (let cx = Math.floor((Math.min(ax, ex) - reach) / RAIN_CELL); cx <= Math.floor((Math.max(ax, ex) + reach) / RAIN_CELL); cx++) {
        for (let cy = Math.floor((Math.min(ay, ey) - reach) / RAIN_CELL); cy <= Math.floor((Math.max(ay, ey) + reach) / RAIN_CELL); cy++) {
          for (let cz = Math.floor((Math.min(az, ez) - reach) / RAIN_CELL); cz <= Math.floor((Math.max(az, ez) + reach) / RAIN_CELL); cz++) {
            if (Math.abs(((cx + 0.5) * RAIN_CELL - ax) * nx + ((cy + 0.5) * RAIN_CELL - ay) * ny + ((cz + 0.5) * RAIN_CELL - az) * nz) > depth) continue;
            const bucket = rainBucket(cx, cy, cz);
            let known = false;
            for (let k = 0; k < used; k++) known ||= buckets[k] === bucket;
            if (known || refs >= MAX_ITEMS) continue;
            if (used < buckets.length) buckets[used++] = bucket;
            refBucket[refs] = bucket;
            refDrop[refs++] = entities;
            starts[bucket + 1]++;
          }
        }
      }
      entities++;
    };
    for (let i = 0; i < this.count; i++) {
      if (this.mode[i] === TRAIL) {
        add(this.fromX[i], this.fromY[i], this.fromZ[i], this.shown[i], this.x[i], this.y[i], this.z[i], true, this.triangle[i]);
        continue;
      }
      const down = this.downAt(this.triangle[i], downOf);
      add(this.x[i], this.y[i], this.z[i], this.shown[i], down[0], down[1], down[2], false, this.triangle[i]);
      if (this.mode[i] === RUNNING) add(this.fromX[i], this.fromY[i], this.fromZ[i], this.shown[i] * 0.85, this.x[i], this.y[i], this.z[i], true, this.triangle[i]);
    }
    for (let b = 0; b < RAIN_BUCKETS; b++) {
      const size = starts[b + 1];
      data[b * 2] = starts[b];
      data[b * 2 + 1] = size;
      starts[b + 1] += starts[b];
    }
    for (let k = 0; k < refs; k++) data[RAIN_REFS * 4 + starts[refBucket[k]]++] = refDrop[k];
  }
}
