interface Vlc {
  nodes: Int32Array;
  values: Int32Array;
}

export interface Mpeg1Frame {
  y: Uint8Array;
  cb: Uint8Array;
  cr: Uint8Array;
}

const INVALID = 0x7fffffff;
const STUFFING = 34;
const ESCAPE = 35;
const COEFF_ESCAPE = 0xffff;
const PICTURE_I = 1;
const PICTURE_P = 2;
const PICTURE_B = 3;
const RATES = [0, 24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];

function vlc(entries: Array<[string, number]>): Vlc {
  const nodes = [0, 0];
  const values: number[] = [];
  for (const [code, value] of entries) {
    const bits = code.replace(/ /g, '');
    let n = 0;
    for (let i = 0; i < bits.length; i++) {
      const slot = n * 2 + (bits.charCodeAt(i) - 48);
      if (i === bits.length - 1) {
        if (nodes[slot] !== 0) throw new Error(`vlc conflict ${code}`);
        values.push(value);
        nodes[slot] = -values.length;
        break;
      }
      if (nodes[slot] < 0) throw new Error(`vlc prefix ${code}`);
      if (nodes[slot] === 0) {
        nodes[slot] = nodes.length / 2;
        nodes.push(0, 0);
      }
      n = nodes[slot];
    }
  }
  return { nodes: Int32Array.from(nodes), values: Int32Array.from(values) };
}

const ADDRESS_INCREMENT = vlc([
  ['1', 1], ['011', 2], ['010', 3], ['0011', 4], ['0010', 5], ['00011', 6], ['00010', 7], ['0000111', 8], ['0000110', 9],
  ['00001011', 10], ['00001010', 11], ['00001001', 12], ['00001000', 13], ['00000111', 14], ['00000110', 15],
  ['0000010111', 16], ['0000010110', 17], ['0000010101', 18], ['0000010100', 19], ['0000010011', 20], ['0000010010', 21],
  ['00000100011', 22], ['00000100010', 23], ['00000100001', 24], ['00000100000', 25], ['00000011111', 26], ['00000011110', 27],
  ['00000011101', 28], ['00000011100', 29], ['00000011011', 30], ['00000011010', 31], ['00000011001', 32], ['00000011000', 33],
  ['00000001111', STUFFING], ['00000001000', ESCAPE],
]);

const MACROBLOCK_TYPE: Record<number, Vlc> = {
  [PICTURE_I]: vlc([['1', 0x01], ['01', 0x11]]),
  [PICTURE_P]: vlc([['1', 0x0a], ['01', 0x02], ['001', 0x08], ['00011', 0x01], ['00010', 0x1a], ['00001', 0x12], ['000001', 0x11]]),
  [PICTURE_B]: vlc([
    ['10', 0x0c], ['11', 0x0e], ['010', 0x04], ['011', 0x06], ['0010', 0x08], ['0011', 0x0a],
    ['00011', 0x01], ['00010', 0x1e], ['000011', 0x1a], ['000010', 0x16], ['000001', 0x11],
  ]),
};

const CODED_BLOCK_PATTERN = vlc([
  ['111', 60], ['1101', 4], ['1100', 8], ['1011', 16], ['1010', 32], ['10011', 12], ['10010', 48], ['10001', 20], ['10000', 40],
  ['01111', 28], ['01110', 44], ['01101', 52], ['01100', 56], ['01011', 1], ['01010', 61], ['01001', 2], ['01000', 62],
  ['001111', 24], ['001110', 36], ['001101', 3], ['001100', 63], ['0010111', 5], ['0010110', 9], ['0010101', 17], ['0010100', 33],
  ['0010011', 6], ['0010010', 10], ['0010001', 18], ['0010000', 34], ['00011111', 7], ['00011110', 11], ['00011101', 19], ['00011100', 35],
  ['00011011', 13], ['00011010', 49], ['00011001', 21], ['00011000', 41], ['00010111', 14], ['00010110', 50], ['00010101', 22], ['00010100', 42],
  ['00010011', 15], ['00010010', 51], ['00010001', 23], ['00010000', 43], ['00001111', 25], ['00001110', 37], ['00001101', 26], ['00001100', 38],
  ['00001011', 29], ['00001010', 45], ['00001001', 53], ['00001000', 57], ['00000111', 30], ['00000110', 46], ['00000101', 54], ['00000100', 58],
  ['000000111', 31], ['000000110', 47], ['000000101', 55], ['000000100', 59], ['000000011', 27], ['000000010', 39], ['000000001', 0],
]);

const MOTION = vlc([
  ['00000011001', -16], ['00000011011', -15], ['00000011101', -14], ['00000011111', -13], ['00000100001', -12], ['00000100011', -11],
  ['0000010011', -10], ['0000010101', -9], ['0000010111', -8], ['00000111', -7], ['00001001', -6], ['00001011', -5], ['0000111', -4],
  ['00011', -3], ['0011', -2], ['011', -1], ['1', 0], ['010', 1], ['0010', 2], ['00010', 3], ['0000110', 4], ['00001010', 5],
  ['00001000', 6], ['00000110', 7], ['0000010110', 8], ['0000010100', 9], ['0000010010', 10], ['00000100010', 11], ['00000100000', 12],
  ['00000011110', 13], ['00000011100', 14], ['00000011010', 15], ['00000011000', 16],
]);

const DC_LUMA = vlc([['100', 0], ['00', 1], ['01', 2], ['101', 3], ['110', 4], ['1110', 5], ['11110', 6], ['111110', 7], ['1111110', 8], ['11111110', 9], ['111111110', 10], ['111111111', 11]]);

const DC_CHROMA = vlc([['00', 0], ['01', 1], ['10', 2], ['110', 3], ['1110', 4], ['11110', 5], ['111110', 6], ['1111110', 7], ['11111110', 8], ['111111110', 9], ['1111111110', 10], ['1111111111', 11]]);

const COEFF_CODES: Array<[string, number, number]> = [
  ['011', 1, 1], ['0100', 0, 2], ['0101', 2, 1], ['00101', 0, 3], ['00111', 3, 1], ['00110', 4, 1], ['000110', 1, 2], ['000111', 5, 1],
  ['000101', 6, 1], ['000100', 7, 1], ['0000110', 0, 4], ['0000100', 2, 2], ['0000111', 8, 1], ['0000101', 9, 1],
  ['00100110', 0, 5], ['00100001', 0, 6], ['00100101', 1, 3], ['00100100', 3, 2], ['00100111', 10, 1], ['00100011', 11, 1],
  ['00100010', 12, 1], ['00100000', 13, 1], ['0000001010', 0, 7], ['0000001100', 1, 4], ['0000001011', 2, 3], ['0000001111', 4, 2],
  ['0000001001', 5, 2], ['0000001110', 14, 1], ['0000001101', 15, 1], ['0000001000', 16, 1], ['000000011101', 0, 8], ['000000011000', 0, 9],
  ['000000010011', 0, 10], ['000000010000', 0, 11], ['000000011011', 1, 5], ['000000010100', 2, 4], ['000000011100', 3, 3], ['000000010010', 4, 3],
  ['000000011110', 6, 2], ['000000010101', 7, 2], ['000000010001', 8, 2], ['000000011111', 17, 1], ['000000011010', 18, 1], ['000000011001', 19, 1],
  ['000000010111', 20, 1], ['000000010110', 21, 1], ['0000000011010', 0, 12], ['0000000011001', 0, 13], ['0000000011000', 0, 14],
  ['0000000010111', 0, 15], ['0000000010110', 1, 6], ['0000000010101', 1, 7], ['0000000010100', 2, 5], ['0000000010011', 3, 4],
  ['0000000010010', 5, 3], ['0000000010001', 9, 2], ['0000000010000', 10, 2], ['0000000011111', 22, 1], ['0000000011110', 23, 1],
  ['0000000011101', 24, 1], ['0000000011100', 25, 1], ['0000000011011', 26, 1], ['00000000011111', 0, 16], ['00000000011110', 0, 17],
  ['00000000011101', 0, 18], ['00000000011100', 0, 19], ['00000000011011', 0, 20], ['00000000011010', 0, 21], ['00000000011001', 0, 22],
  ['00000000011000', 0, 23], ['00000000010111', 0, 24], ['00000000010110', 0, 25], ['00000000010101', 0, 26], ['00000000010100', 0, 27],
  ['00000000010011', 0, 28], ['00000000010010', 0, 29], ['00000000010001', 0, 30], ['00000000010000', 0, 31], ['000000000011000', 0, 32],
  ['000000000010111', 0, 33], ['000000000010110', 0, 34], ['000000000010101', 0, 35], ['000000000010100', 0, 36], ['000000000010011', 0, 37],
  ['000000000010010', 0, 38], ['000000000010001', 0, 39], ['000000000010000', 0, 40], ['000000000011111', 1, 8], ['000000000011110', 1, 9],
  ['000000000011101', 1, 10], ['000000000011100', 1, 11], ['000000000011011', 1, 12], ['000000000011010', 1, 13], ['000000000011001', 1, 14],
  ['0000000000010011', 1, 15], ['0000000000010010', 1, 16], ['0000000000010001', 1, 17], ['0000000000010000', 1, 18], ['0000000000010100', 6, 3],
  ['0000000000011010', 11, 2], ['0000000000011001', 12, 2], ['0000000000011000', 13, 2], ['0000000000010111', 14, 2], ['0000000000010110', 15, 2],
  ['0000000000010101', 16, 2], ['0000000000011111', 27, 1], ['0000000000011110', 28, 1], ['0000000000011101', 29, 1], ['0000000000011100', 30, 1],
  ['0000000000011011', 31, 1],
];

const COEFF = vlc([['1', 1], ['000001', COEFF_ESCAPE], ...COEFF_CODES.map(([code, run, level]): [string, number] => [code, (run << 8) | level])]);

const ZIGZAG = (() => {
  const out = new Uint8Array(64);
  let x = 0;
  let y = 0;
  for (let i = 0; i < 64; i++) {
    out[i] = y * 8 + x;
    if ((x + y) % 2 === 0) {
      if (x === 7) y++;
      else if (y === 0) x++;
      else {
        x++;
        y--;
      }
    } else if (y === 7) x++;
    else if (x === 0) y++;
    else {
      x--;
      y++;
    }
  }
  return out;
})();

const DEFAULT_INTRA = Uint8Array.from([
  8, 16, 19, 22, 26, 27, 29, 34, 16, 16, 22, 24, 27, 29, 34, 37, 19, 22, 26, 27, 29, 34, 34, 38, 22, 22, 26, 27, 29, 34, 37, 40,
  22, 26, 27, 29, 32, 35, 40, 48, 26, 27, 29, 32, 35, 40, 48, 58, 26, 27, 29, 34, 38, 46, 56, 69, 27, 29, 35, 38, 46, 56, 69, 83,
]);

const IDCT_BASIS = (() => {
  const out = new Float64Array(64);
  for (let x = 0; x < 8; x++) {
    for (let u = 0; u < 8; u++) out[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16) / 2;
  }
  return out;
})();

const idctTemp = new Float64Array(64);
const idctRows = new Int32Array(8);

function idct(block: Int32Array, out: Int32Array) {
  let rows = 0;
  for (let v = 0; v < 8; v++) {
    const r = v * 8;
    let last = -1;
    for (let u = 0; u < 8; u++) if (block[r + u] !== 0) last = u;
    if (last < 0) continue;
    idctRows[rows++] = v;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      const bx = x * 8;
      for (let u = 0; u <= last; u++) s += IDCT_BASIS[bx + u] * block[r + u];
      idctTemp[r + x] = s;
    }
  }
  if (rows === 0) {
    out.fill(0);
    return;
  }
  for (let y = 0; y < 8; y++) {
    const by = y * 8;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let k = 0; k < rows; k++) {
        const v = idctRows[k];
        s += IDCT_BASIS[by + v] * idctTemp[v * 8 + x];
      }
      out[by + x] = Math.round(s);
    }
  }
}

const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

export class Mpeg1Video {
  width = 0;
  height = 0;
  fps = 30;
  frameCount = 0;
  private data: Uint8Array;
  private pos = 0;
  private startAt = 0;
  private mbW = 0;
  private mbH = 0;
  private frames: Mpeg1Frame[] = [];
  private past: Mpeg1Frame | null = null;
  private future: Mpeg1Frame | null = null;
  private flushed = false;
  private cur!: Mpeg1Frame;
  private intraMatrix = new Uint8Array(64);
  private nonIntraMatrix = new Uint8Array(64);
  private pictureType = 0;
  private fwFull = false;
  private fwRSize = 0;
  private bwFull = false;
  private bwRSize = 0;
  private quant = 1;
  private address = 0;
  private sliceBegin = false;
  private mbRow = 0;
  private mbCol = 0;
  private intra = false;
  private fwSet = false;
  private bwSet = false;
  private fwH = 0;
  private fwV = 0;
  private bwH = 0;
  private bwV = 0;
  private dcPred = new Int32Array(3);
  private dcPrecision = 8;
  private maxDcSize = 0;
  private block = new Int32Array(64);
  private pixels = new Int32Array(64);

  constructor(data: Uint8Array) {
    this.data = data;
    for (let i = 0; i + 3 < data.length; i++) {
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && data[i + 3] === 0) this.frameCount++;
    }
    let code = this.nextStartCode();
    while (code !== -1 && code !== 0xb3) code = this.nextStartCode();
    if (code === -1) throw new Error('no MPEG-1 sequence header');
    this.readSequence();
    if (this.nextStartCode() === 0xb5) throw new Error('MPEG-2 video is not supported');
    this.reset();
    this.nextFrame();
    this.dcPrecision = Math.min(11, Math.max(8, this.maxDcSize));
    this.reset();
  }

  private get dcReset() {
    return 1 << (this.dcPrecision - 1);
  }

  get duration() {
    return this.frameCount / this.fps;
  }

  reset() {
    this.pos = 0;
    this.past = null;
    this.future = null;
    this.flushed = false;
  }

  nextFrame(): Mpeg1Frame | null {
    for (;;) {
      const code = this.nextStartCode();
      if (code === -1) {
        if (this.future && !this.flushed) {
          this.flushed = true;
          return this.future;
        }
        return null;
      }
      if (code === 0xb3) this.readSequence();
      else if (code === 0x00) {
        const out = this.decodePicture();
        if (out) return out;
      }
    }
  }

  private read1() {
    const p = this.pos++;
    return (this.data[p >> 3] >> (7 - (p & 7))) & 1;
  }

  private read(n: number) {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.read1();
    return v;
  }

  private readVlc(t: Vlc) {
    let n = 0;
    for (;;) {
      const c = t.nodes[n * 2 + this.read1()];
      if (c < 0) return t.values[-c - 1];
      if (c === 0 || this.pos > this.data.length * 8) return INVALID;
      n = c;
    }
  }

  private nextStartCode() {
    let i = (this.pos + 7) >> 3;
    const d = this.data;
    for (; i + 3 < d.length; i++) {
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
        this.startAt = i;
        this.pos = (i + 4) * 8;
        return d[i + 3];
      }
    }
    this.pos = d.length * 8;
    return -1;
  }

  private atStartCode() {
    const i = this.pos >> 3;
    if (this.pos & 7) {
      const save = this.pos;
      const zero = this.read(23) === 0;
      this.pos = save;
      return zero;
    }
    return i + 2 >= this.data.length || (this.data[i] === 0 && this.data[i + 1] === 0 && this.data[i + 2] <= 1);
  }

  private readSequence() {
    const width = this.read(12);
    const height = this.read(12);
    this.read(4);
    this.fps = RATES[this.read(4)] || 30;
    this.read(18 + 1 + 10 + 1);
    if (this.read1()) for (let i = 0; i < 64; i++) this.intraMatrix[ZIGZAG[i]] = this.read(8);
    else this.intraMatrix.set(DEFAULT_INTRA);
    if (this.read1()) for (let i = 0; i < 64; i++) this.nonIntraMatrix[ZIGZAG[i]] = this.read(8);
    else this.nonIntraMatrix.fill(16);
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.mbW = (width + 15) >> 4;
    this.mbH = (height + 15) >> 4;
    const luma = this.mbW * this.mbH * 256;
    this.frames = Array.from({ length: 4 }, () => ({ y: new Uint8Array(luma), cb: new Uint8Array(luma >> 2), cr: new Uint8Array(luma >> 2) }));
    this.past = null;
    this.future = null;
  }

  private decodePicture(): Mpeg1Frame | null {
    this.read(10);
    this.pictureType = this.read(3);
    this.read(16);
    if (this.pictureType < PICTURE_I || this.pictureType > PICTURE_B) return null;
    if (this.pictureType !== PICTURE_I) {
      this.fwFull = this.read1() === 1;
      const code = this.read(3);
      if (code === 0) return null;
      this.fwRSize = code - 1;
    }
    if (this.pictureType === PICTURE_B) {
      this.bwFull = this.read1() === 1;
      const code = this.read(3);
      if (code === 0) return null;
      this.bwRSize = code - 1;
    }
    if (this.pictureType === PICTURE_B ? !this.past || !this.future : this.pictureType === PICTURE_P && !this.future) return null;
    this.cur = this.pictureType === PICTURE_B ? this.frames[3] : this.frames.find((f, i) => i < 3 && f !== this.past && f !== this.future)!;
    let code = this.nextStartCode();
    while (code === 0xb2 || code === 0xb5) code = this.nextStartCode();
    while (code >= 0x01 && code <= 0xaf) {
      this.decodeSlice(code);
      code = this.nextStartCode();
    }
    if (code !== -1) this.pos = this.startAt * 8;
    if (this.pictureType === PICTURE_B) return this.cur;
    const out = this.future;
    this.past = this.future;
    this.future = this.cur;
    return out;
  }

  private decodeSlice(row: number) {
    this.sliceBegin = true;
    this.address = (row - 1) * this.mbW - 1;
    this.fwH = this.fwV = this.bwH = this.bwV = 0;
    this.dcPred.fill(this.dcReset);
    this.quant = this.read(5);
    while (this.read1()) this.read(8);
    do {
      if (!this.decodeMacroblock()) return;
    } while (!this.atStartCode());
  }

  private decodeMacroblock() {
    let increment = 0;
    let t = this.readVlc(ADDRESS_INCREMENT);
    while (t === STUFFING) t = this.readVlc(ADDRESS_INCREMENT);
    while (t === ESCAPE) {
      increment += 33;
      t = this.readVlc(ADDRESS_INCREMENT);
    }
    if (t === INVALID) return false;
    increment += t;
    const total = this.mbW * this.mbH;
    if (this.sliceBegin) {
      this.sliceBegin = false;
      this.address += increment;
    } else {
      if (this.address + increment >= total) return false;
      if (increment > 1) {
        this.dcPred.fill(this.dcReset);
        if (this.pictureType === PICTURE_P) this.fwH = this.fwV = 0;
      }
      while (increment > 1) {
        this.address++;
        this.mbRow = (this.address / this.mbW) | 0;
        this.mbCol = this.address % this.mbW;
        this.predict();
        increment--;
      }
      this.address++;
    }
    if (this.address < 0 || this.address >= total) return false;
    this.mbRow = (this.address / this.mbW) | 0;
    this.mbCol = this.address % this.mbW;
    const type = this.readVlc(MACROBLOCK_TYPE[this.pictureType]);
    if (type === INVALID) return false;
    this.intra = (type & 0x01) !== 0;
    this.fwSet = (type & 0x08) !== 0;
    this.bwSet = (type & 0x04) !== 0;
    if (type & 0x10) this.quant = this.read(5);
    if (this.intra) {
      this.fwH = this.fwV = this.bwH = this.bwV = 0;
    } else {
      this.dcPred.fill(this.dcReset);
      this.decodeMotionVectors();
      this.predict();
    }
    const cbp = type & 0x02 ? this.readVlc(CODED_BLOCK_PATTERN) : this.intra ? 0x3f : 0;
    if (cbp === INVALID) return false;
    for (let b = 0, mask = 0x20; b < 6; b++, mask >>= 1) {
      if (cbp & mask) this.decodeBlock(b);
    }
    return true;
  }

  private motion(rSize: number, motion: number) {
    const fscale = 1 << rSize;
    const code = this.readVlc(MOTION);
    if (code === INVALID) return motion;
    let d = code;
    if (code !== 0 && fscale !== 1) {
      const r = this.read(rSize);
      d = ((Math.abs(code) - 1) << rSize) + r + 1;
      if (code < 0) d = -d;
    }
    motion += d;
    if (motion > (fscale << 4) - 1) motion -= fscale << 5;
    else if (motion < -(fscale << 4)) motion += fscale << 5;
    return motion;
  }

  private decodeMotionVectors() {
    if (this.fwSet) {
      this.fwH = this.motion(this.fwRSize, this.fwH);
      this.fwV = this.motion(this.fwRSize, this.fwV);
    } else if (this.pictureType === PICTURE_P) {
      this.fwH = this.fwV = 0;
    }
    if (this.bwSet) {
      this.bwH = this.motion(this.bwRSize, this.bwH);
      this.bwV = this.motion(this.bwRSize, this.bwV);
    }
  }

  private predict() {
    const fh = this.fwFull ? this.fwH << 1 : this.fwH;
    const fv = this.fwFull ? this.fwV << 1 : this.fwV;
    if (this.pictureType !== PICTURE_B) {
      this.compensate(this.future, fh, fv, false);
      return;
    }
    const bh = this.bwFull ? this.bwH << 1 : this.bwH;
    const bv = this.bwFull ? this.bwV << 1 : this.bwV;
    if (this.fwSet) {
      this.compensate(this.past, fh, fv, false);
      if (this.bwSet) this.compensate(this.future, bh, bv, true);
    } else {
      this.compensate(this.future, bh, bv, false);
    }
  }

  private compensate(ref: Mpeg1Frame | null, h: number, v: number, interpolate: boolean) {
    if (!ref) return;
    this.copyBlock(ref.y, this.cur.y, h, v, 16, interpolate);
    this.copyBlock(ref.cb, this.cur.cb, (h / 2) | 0, (v / 2) | 0, 8, interpolate);
    this.copyBlock(ref.cr, this.cur.cr, (h / 2) | 0, (v / 2) | 0, 8, interpolate);
  }

  private copyBlock(src: Uint8Array, dst: Uint8Array, h: number, v: number, size: number, interpolate: boolean) {
    const dw = this.mbW * size;
    const oddH = h & 1;
    const oddV = v & 1;
    let si = (this.mbRow * size + (v >> 1)) * dw + this.mbCol * size + (h >> 1);
    let di = (this.mbRow * dw + this.mbCol) * size;
    const max = dw * (this.mbH * size - size + 1) - size;
    if (si < 0 || si > max || di > max) return;
    const scan = dw - size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let p: number;
        if (oddH && oddV) p = (src[si] + src[si + 1] + src[si + dw] + src[si + dw + 1] + 2) >> 2;
        else if (oddH) p = (src[si] + src[si + 1] + 1) >> 1;
        else if (oddV) p = (src[si] + src[si + dw] + 1) >> 1;
        else p = src[si];
        dst[di] = interpolate ? (dst[di] + p + 1) >> 1 : p;
        si++;
        di++;
      }
      si += scan;
      di += scan;
    }
  }

  private decodeBlock(b: number) {
    const block = this.block;
    block.fill(0);
    let n = 0;
    let ac = false;
    let matrix = this.nonIntraMatrix;
    if (this.intra) {
      const plane = b < 4 ? 0 : b - 3;
      const size = this.readVlc(plane === 0 ? DC_LUMA : DC_CHROMA);
      if (size === INVALID) return;
      if (size > this.maxDcSize) this.maxDcSize = size;
      let dc = this.dcPred[plane];
      if (size > 0) {
        const diff = this.read(size);
        dc += diff & (1 << (size - 1)) ? diff : diff + 1 - (1 << size);
      }
      this.dcPred[plane] = dc;
      block[0] = dc << (11 - this.dcPrecision);
      n = 1;
      matrix = this.intraMatrix;
    }
    for (;;) {
      const coeff = this.readVlc(COEFF);
      if (coeff === INVALID) break;
      if (coeff === 1 && n > 0 && this.read1() === 0) break;
      let run: number;
      let level: number;
      if (coeff === COEFF_ESCAPE) {
        run = this.read(6);
        level = this.read(8);
        if (level === 0) level = this.read(8);
        else if (level === 128) level = this.read(8) - 256;
        else if (level > 128) level -= 256;
      } else {
        run = coeff >> 8;
        level = coeff & 0xff;
        if (this.read1()) level = -level;
      }
      n += run;
      if (n > 63) break;
      const z = ZIGZAG[n++];
      level <<= 1;
      if (!this.intra) level += level < 0 ? -1 : 1;
      level = (level * this.quant * matrix[z]) >> 4;
      if ((level & 1) === 0) level -= level > 0 ? 1 : -1;
      block[z] = level > 2047 ? 2047 : level < -2048 ? -2048 : level;
      if (z !== 0) ac = true;
    }
    let plane: Uint8Array;
    let stride: number;
    let at: number;
    if (b < 4) {
      plane = this.cur.y;
      stride = this.mbW * 16;
      at = (this.mbRow * 16 + (b >> 1) * 8) * stride + this.mbCol * 16 + (b & 1) * 8;
    } else {
      plane = b === 4 ? this.cur.cb : this.cur.cr;
      stride = this.mbW * 8;
      at = this.mbRow * 8 * stride + this.mbCol * 8;
    }
    const pixels = this.pixels;
    if (!ac) pixels.fill(Math.round(block[0] / 8));
    else idct(block, pixels);
    for (let y = 0; y < 8; y++, at += stride) {
      for (let x = 0; x < 8; x++) {
        const v = pixels[y * 8 + x];
        plane[at + x] = clamp(this.intra ? v : plane[at + x] + v);
      }
    }
  }
}

export function frameToRgba(video: Mpeg1Video, frame: Mpeg1Frame, out: Uint8ClampedArray) {
  const { width, height } = video;
  const stride = ((width + 15) >> 4) * 16;
  const cStride = stride >> 1;
  for (let row = 0; row < height; row++) {
    const yi = row * stride;
    const ci = (row >> 1) * cStride;
    let o = row * width * 4;
    for (let col = 0; col < width; col++) {
      const y = 1.164 * (frame.y[yi + col] - 16);
      const cb = frame.cb[ci + (col >> 1)] - 128;
      const cr = frame.cr[ci + (col >> 1)] - 128;
      out[o] = y + 1.596 * cr;
      out[o + 1] = y - 0.391 * cb - 0.813 * cr;
      out[o + 2] = y + 2.018 * cb;
      out[o + 3] = 255;
      o += 4;
    }
  }
}
