export interface WaterSurface {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
  sections: Array<{ first: number; count: number; absorb: number; porous?: boolean }>;
}

export type DripCells = Map<string, { amount: number; count: number; lowest: number }>;

export interface Drips {
  add(x: number, y: number, z: number, amount: number): void;
  at(x: number, y: number, z: number): number;
}

const WELD = 2e4;
const SUBSTEPS = 3;
const FILL_PER_SECOND = 6;
const WATER_MIN = 0.01;
const SKIN = { speed: 0.3, range: 0.9, drain: 0.12, soak: 6, drying: 45 };
const CLOTH = { speed: 0.12, range: 0.35, drain: 0.2, soak: 1.1, drying: 240 };
const WICK_LOSS_PER_METER = 12;
const WICK_PER_SECOND = 0.5;
const DRIP_CELL = 0.04;
const DRIP_SHARE = 0.5;
const DRIP_FALL = 0.005;

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

export const createDrips = (previous: DripCells, next: DripCells): Drips => {
  const keyOf = (x: number, y: number, z: number, lower: number): string => `${Math.floor(x / DRIP_CELL)},${Math.floor(y / DRIP_CELL) - lower},${Math.floor(z / DRIP_CELL)}`;
  return {
    add(x, y, z, amount) {
      for (const lower of [0, 1]) {
        const key = keyOf(x, y, z, lower);
        const cell = next.get(key);
        if (cell) {
          cell.amount += amount;
          cell.count++;
          cell.lowest = Math.min(cell.lowest, y);
        } else next.set(key, { amount, count: 1, lowest: y });
      }
    },
    at(x, y, z) {
      if (previous.size === 0) return 0;
      const cell = previous.get(keyOf(x, y, z, 0));
      return cell && y < cell.lowest - DRIP_FALL ? cell.amount / cell.count : 0;
    },
  };
};

export class WaterField {
  readonly nodeOf: Int32Array;
  readonly vertexOf: Int32Array;
  readonly count: number;
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly spray: Float32Array;
  readonly water: Float32Array;
  readonly damp: Float32Array;
  readonly porous: Uint8Array;
  private readonly absorb: Float32Array;
  private readonly starts: Int32Array;
  private readonly targets: Int32Array;
  private readonly lengths: Float32Array;
  private readonly falls: Float32Array;
  private readonly fallSums: Float32Array;
  private readonly inflow: Float32Array;

  constructor({ positions, indices, sections }: WaterSurface) {
    const total = positions.length / 3;
    this.nodeOf = new Int32Array(total).fill(-1);
    const nodes = new Map<string, number>();
    const vertices: number[] = [];
    const absorbs: number[] = [];
    const pores: number[] = [];
    const links: number[] = [];
    const known = new Set<number>();
    const nodeAt = (v: number, absorb: number, porous: boolean): number => {
      if (this.nodeOf[v] < 0) {
        const key = `${Math.round(positions[v * 3] * WELD)},${Math.round(positions[v * 3 + 1] * WELD)},${Math.round(positions[v * 3 + 2] * WELD)}`;
        let node = nodes.get(key);
        if (node === undefined) {
          node = nodes.size;
          nodes.set(key, node);
          vertices.push(v);
          absorbs.push(absorb);
          pores.push(porous ? 1 : 0);
        }
        this.nodeOf[v] = node;
      }
      return this.nodeOf[v];
    };
    for (const { first, count, absorb, porous = false } of sections) {
      for (let i = first; i + 2 < first + count; i += 3) {
        const face = [nodeAt(indices[i], absorb, porous), nodeAt(indices[i + 1], absorb, porous), nodeAt(indices[i + 2], absorb, porous)];
        for (let e = 0; e < 3; e++) {
          const a = face[e];
          const b = face[(e + 1) % 3];
          const key = Math.min(a, b) * 2 ** 24 + Math.max(a, b);
          if (a === b || known.has(key)) continue;
          known.add(key);
          links.push(a, b);
        }
      }
    }
    this.count = vertices.length;
    this.vertexOf = Int32Array.from(vertices);
    this.absorb = Float32Array.from(absorbs);
    this.porous = Uint8Array.from(pores);
    this.starts = new Int32Array(this.count + 1);
    for (const node of links) this.starts[node + 1]++;
    for (let i = 0; i < this.count; i++) this.starts[i + 1] += this.starts[i];
    const fill = this.starts.slice(0, this.count);
    this.targets = new Int32Array(links.length);
    for (let i = 0; i < links.length; i += 2) {
      this.targets[fill[links[i]]++] = links[i + 1];
      this.targets[fill[links[i + 1]]++] = links[i];
    }
    this.lengths = new Float32Array(links.length);
    this.falls = new Float32Array(links.length);
    this.position = new Float32Array(this.count * 3);
    this.normal = new Float32Array(this.count * 3);
    this.spray = new Float32Array(this.count);
    this.water = new Float32Array(this.count);
    this.damp = new Float32Array(this.count);
    this.fallSums = new Float32Array(this.count);
    this.inflow = new Float32Array(this.count);
  }

  updateSlopes(): void {
    const { position: p, starts, targets, lengths, falls, fallSums } = this;
    for (let i = 0; i < this.count; i++) {
      let sum = 0;
      for (let e = starts[i]; e < starts[i + 1]; e++) {
        const j = targets[e];
        const drop = p[i * 3 + 1] - p[j * 3 + 1];
        const length = Math.hypot(p[i * 3] - p[j * 3], drop, p[i * 3 + 2] - p[j * 3 + 2]);
        const slope = length > 1e-6 ? drop / length : 0;
        lengths[e] = length;
        falls[e] = slope > 0.1 ? slope ** 3 : 0;
        sum += falls[e];
      }
      fallSums[i] = sum;
    }
  }

  step(seconds: number, drips: Drips): void {
    for (let i = 0; i < SUBSTEPS; i++) this.flow(seconds / SUBSTEPS, drips, i === 0);
    this.wick(seconds);
  }

  private flow(seconds: number, drips: Drips, receives: boolean): void {
    const { position: p, starts, targets, lengths, falls, fallSums, water, damp, spray, absorb, inflow } = this;
    inflow.fill(0);
    for (let i = 0; i < this.count; i++) {
      const a = absorb[i];
      if (spray[i] > 0) water[i] += (1 - water[i]) * Math.min(1, spray[i] * FILL_PER_SECOND * seconds);
      if (receives) {
        const drip = drips.at(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) * DRIP_SHARE;
        if (drip > water[i]) water[i] = drip;
      }
      const amount = water[i];
      if (amount < WATER_MIN) {
        water[i] = 0;
        damp[i] = Math.max(0, damp[i] - seconds / mix(SKIN.drying, CLOTH.drying, a));
        continue;
      }
      damp[i] += (1 - damp[i]) * Math.min(1, amount * mix(SKIN.soak, CLOTH.soak, a) * seconds);
      const travel = mix(SKIN.speed, CLOTH.speed, a) * seconds;
      const range = mix(SKIN.range, CLOTH.range, a);
      let left = amount * Math.exp(-seconds * mix(SKIN.drain, CLOTH.drain, a));
      if (fallSums[i] > 0) {
        for (let e = starts[i]; e < starts[i + 1]; e++) {
          if (falls[e] === 0) continue;
          const moved = ((amount * falls[e]) / fallSums[i]) * Math.min(0.8, travel / lengths[e]);
          left -= moved;
          inflow[targets[e]] += moved * Math.exp(-lengths[e] / range);
        }
      } else {
        const lost = amount * Math.min(0.8, travel / 0.02);
        left -= lost;
        drips.add(p[i * 3], p[i * 3 + 1], p[i * 3 + 2], amount);
      }
      water[i] = Math.max(0, left);
    }
    for (let i = 0; i < this.count; i++) if (inflow[i] > 0) water[i] = Math.min(1, water[i] + inflow[i]);
  }

  private wick(seconds: number): void {
    const { starts, targets, lengths, damp, absorb } = this;
    for (let i = 0; i < this.count; i++) {
      if (absorb[i] <= 0 || damp[i] >= 0.98) continue;
      let reach = 0;
      for (let e = starts[i]; e < starts[i + 1]; e++) reach = Math.max(reach, damp[targets[e]] * absorb[targets[e]] - lengths[e] * WICK_LOSS_PER_METER);
      if (reach > damp[i]) damp[i] += (reach - damp[i]) * Math.min(1, WICK_PER_SECOND * absorb[i] * seconds);
    }
  }

  isDry(): boolean {
    return this.damp.every((v) => v <= 0) && this.water.every((v) => v <= 0);
  }

  clear(): void {
    this.water.fill(0);
    this.damp.fill(0);
    this.spray.fill(0);
  }

  write(out: Float32Array): void {
    for (let v = 0; v < this.nodeOf.length; v++) {
      const node = this.nodeOf[v];
      out[v * 2] = node < 0 ? 0 : this.damp[node];
      out[v * 2 + 1] = node < 0 ? 0 : this.water[node];
    }
  }
}

export interface Aim {
  from: [number, number, number];
  target: [number, number, number];
}

const GRID = 160;
export const SPRAY_SPREAD = 0.42;
const FULL_DISTANCE = 1;
const POROUS_SHARE = 0.6;
const TOUCH = 0.012;

export class Nozzle {
  readonly axis: [number, number, number] = [0, -1, 0];
  readonly side: [number, number, number] = [1, 0, 0];
  readonly up: [number, number, number] = [0, 0, 1];
  readonly depth = new Float32Array(GRID * GRID).fill(Infinity);
  readonly veil = new Float32Array(GRID * GRID).fill(Infinity);
  readonly spread = SPRAY_SPREAD;
  distance = 1;
  private readonly corner = new Float32Array(9);
  from: [number, number, number] = [0, 0, 0];
  ready = false;

  aim({ from, target }: Aim): void {
    this.from = from;
    this.ready = true;
    const [x, y, z] = [target[0] - from[0], target[1] - from[1], target[2] - from[2]];
    const rawLen = Math.hypot(x, y, z);
    if (rawLen < 1e-6) {
      this.distance = 0.05;
      Object.assign(this.axis, [0, -1, 0]);
      Object.assign(this.side, [1, 0, 0]);
      Object.assign(this.up, [0, 0, 1]);
      this.depth.fill(Infinity);
      this.veil.fill(Infinity);
      return;
    }
    this.distance = Math.max(0.05, rawLen);
    const [ax, ay, az] = [x / rawLen, y / rawLen, z / rawLen];
    Object.assign(this.axis, [ax, ay, az]);
    const helper = Math.abs(ay) > 0.95 ? [1, 0, 0] : [0, 1, 0];
    const s = [ay * helper[2] - az * helper[1], az * helper[0] - ax * helper[2], ax * helper[1] - ay * helper[0]];
    const length = Math.hypot(s[0], s[1], s[2]) || 1;
    Object.assign(this.side, [s[0] / length, s[1] / length, s[2] / length]);
    const { side } = this;
    Object.assign(this.up, [side[1] * az - side[2] * ay, side[2] * ax - side[0] * az, side[0] * ay - side[1] * ax]);
    this.depth.fill(Infinity);
    this.veil.fill(Infinity);
  }

  private project(p: Float32Array, node: number, out: Float32Array, at: number): boolean {
    const { axis, side, up, from } = this;
    const x = p[node * 3] - from[0];
    const y = p[node * 3 + 1] - from[1];
    const z = p[node * 3 + 2] - from[2];
    const depth = x * axis[0] + y * axis[1] + z * axis[2];
    if (depth < 0.02) return false;
    out[at] = (x * side[0] + y * side[1] + z * side[2]) / (depth * this.spread);
    out[at + 1] = (x * up[0] + y * up[1] + z * up[2]) / (depth * this.spread);
    out[at + 2] = depth;
    return true;
  }

  block(position: Float32Array, a: number, b: number, c: number, porous = false): void {
    const t = this.corner;
    const layer = porous ? this.veil : this.depth;
    if (!this.project(position, a, t, 0) || !this.project(position, b, t, 3) || !this.project(position, c, t, 6)) return;
    const cell = (v: number): number => ((v + 1) / 2) * GRID - 0.5;
    const x0 = Math.max(0, Math.ceil(cell(Math.min(t[0], t[3], t[6]))));
    const x1 = Math.min(GRID - 1, Math.floor(cell(Math.max(t[0], t[3], t[6]))));
    const y0 = Math.max(0, Math.ceil(cell(Math.min(t[1], t[4], t[7]))));
    const y1 = Math.min(GRID - 1, Math.floor(cell(Math.max(t[1], t[4], t[7]))));
    if (x0 > x1 || y0 > y1) return;
    const area = (t[3] - t[0]) * (t[7] - t[1]) - (t[4] - t[1]) * (t[6] - t[0]);
    if (Math.abs(area) < 1e-12) return;
    for (let gy = y0; gy <= y1; gy++) {
      const y = ((gy + 0.5) / GRID) * 2 - 1;
      for (let gx = x0; gx <= x1; gx++) {
        const x = ((gx + 0.5) / GRID) * 2 - 1;
        const v = ((x - t[0]) * (t[7] - t[1]) - (y - t[1]) * (t[6] - t[0])) / area;
        const w = ((t[3] - t[0]) * (y - t[1]) - (t[4] - t[1]) * (x - t[0])) / area;
        if (v < 0 || w < 0 || v + w > 1) continue;
        const depth = t[2] + (t[5] - t[2]) * v + (t[8] - t[2]) * w;
        const at = gy * GRID + gx;
        if (depth < layer[at]) layer[at] = depth;
      }
    }
  }

  frontAt(x: number, y: number): number {
    return Math.min(this.depthAt(x, y), this.depthAt(x, y, this.veil));
  }

  private depthAt(x: number, y: number, layer = this.depth): number {
    const gx = Math.floor(((x + 1) / 2) * GRID);
    const gy = Math.floor(((y + 1) / 2) * GRID);
    return gx < 0 || gy < 0 || gx >= GRID || gy >= GRID ? Infinity : layer[gy * GRID + gx];
  }

  hit(field: WaterField): void {
    const t = this.corner;
    const { axis, side, up, spread } = this;
    const cell = 2 / GRID;
    for (let i = 0; i < field.count; i++) {
      field.spray[i] = 0;
      if (!this.project(field.position, i, t, 0)) continue;
      const off = t[0] * t[0] + t[1] * t[1];
      if (off >= 1) continue;
      let facing = 0;
      for (let k = 0; k < 3; k++) facing -= field.normal[i * 3 + k] * (axis[k] + (side[k] * t[0] + up[k] * t[1]) * spread);
      facing /= Math.sqrt(1 + off * spread * spread);
      if (facing <= 0.02) continue;
      const front = Math.max(this.depthAt(t[0], t[1]), Math.min(this.depthAt(t[0] - cell, t[1]), this.depthAt(t[0] + cell, t[1])));
      const slack = TOUCH + (cell * t[2] * this.spread) / Math.max(0.15, facing);
      if (t[2] > front + slack) continue;
      const veiled = t[2] > this.depthAt(t[0], t[1], this.veil) + slack;
      field.spray[i] = (veiled ? POROUS_SHARE : 1) * (1 - off * off) * Math.min(1, 0.35 + facing) * Math.min(1, (FULL_DISTANCE / t[2]) ** 2);
    }
  }
}
