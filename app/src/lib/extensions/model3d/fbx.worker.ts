import { parseBinaryFBX } from '@babylonjs/loaders/FBX/parsers/fbxBinaryParser';
import { interpretFBX } from '@babylonjs/loaders/FBX/interpreter/fbxInterpreter';

const MAGIC = 'Kaydara FBX Binary';

self.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
  const head = String.fromCharCode(...new Uint8Array(data, 0, Math.min(MAGIC.length, data.byteLength)));
  if (head !== MAGIC) {
    self.postMessage({ scene: null });
    return;
  }
  const document = parseBinaryFBX(data);
  self.postMessage({ parsed: true });
  self.postMessage({ scene: interpretFBX(document, { rebaseKeyframes: true }) });
};
