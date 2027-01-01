import { invoke } from '@tauri-apps/api/core';
import { invokeBuffer, toBuffer } from '../../platform/sharedBuffer';
import { FrameClip, type ClipInfo } from './FrameClip';

interface BinkInfo extends ClipInfo {
  handle: number;
  audio: boolean;
}

const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  uv = vec2(corner.x, 1.0 - corner.y);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D planes[4];
uniform bool hasAlpha;
in vec2 uv;
out vec4 color;
void main() {
  float y = texture(planes[0], uv).r;
  float u = texture(planes[1], uv).r - 128.0 / 255.0;
  float v = texture(planes[2], uv).r - 128.0 / 255.0;
  float a = hasAlpha ? texture(planes[3], uv).r : 1.0;
  vec3 rgb = clamp(vec3(y + 1.402 * v, y - 0.344136 * u - 0.714136 * v, y + 1.772 * u), 0.0, 1.0);
  color = vec4(rgb * a, a);
}`;

function compile(gl: WebGL2RenderingContext) {
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'shader error');
  return program;
}

export class BinkClip extends FrameClip {
  private gl: WebGL2RenderingContext;
  private sizes: Array<[number, number]>;
  private alphaUniform: WebGLUniformLocation | null;

  static async open(path: string): Promise<BinkClip> {
    const info = await invoke<BinkInfo>('bink_open', { path });
    try {
      return new BinkClip(info);
    } catch (e) {
      invoke('bink_close', { handle: info.handle }).catch(() => {});
      throw e;
    }
  }

  private constructor(private source: BinkInfo) {
    super(source);
    const gl = this.canvas.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false, depth: false });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    const { width, height } = source;
    const half: [number, number] = [Math.ceil(width / 2), Math.ceil(height / 2)];
    this.sizes = [[width, height], half, half, [width, height]];
    const program = compile(gl);
    gl.useProgram(program);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.alphaUniform = gl.getUniformLocation(program, 'hasAlpha');
    this.sizes.forEach(([w, h], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, w, h);
      gl.uniform1i(gl.getUniformLocation(program, `planes[${i}]`), i);
    });
    gl.viewport(0, 0, width, height);
  }

  async readAudio(): Promise<ArrayBuffer | null> {
    return this.source.audio ? toBuffer(await invoke('bink_audio', { handle: this.source.handle })) : null;
  }

  protected async draw(index: number) {
    const { buffer, release } = await invokeBuffer('bink_frame', { handle: this.source.handle, index });
    try {
      if (this.destroyed) return null;
      const gl = this.gl;
      let offset = 0;
      let count = 0;
      for (const [w, h] of this.sizes) {
        if (offset + w * h > buffer.byteLength) break;
        gl.activeTexture(gl.TEXTURE0 + count++);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(buffer, offset, w * h));
        offset += w * h;
      }
      gl.uniform1i(this.alphaUniform, count > 3 ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } finally {
      release();
    }
    return { index, end: false };
  }

  protected close() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    invoke('bink_close', { handle: this.source.handle }).catch(() => {});
  }
}
