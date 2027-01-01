const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c;
}

const UTF8 = new TextEncoder();

export const errorMessage = (err: unknown): string => {
  if (typeof err === "string") return err;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : String(err);
};

export const computeCRC32 = (str: string): number => {
  if (typeof str !== 'string') return 0;
  let crc = 0xFFFFFFFF;
  for (const byte of UTF8.encode(str)) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
};

export const utf8Bytes = (str: string): Uint8Array => UTF8.encode(str);

export const computeJoinedCRC32 = (parts: Uint8Array[], start: number): number => {
  let crc = 0xFFFFFFFF;
  for (let i = start; i < parts.length; i++) {
    if (i > start) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ 0x2F) & 0xFF];
    const bytes = parts[i];
    for (let j = 0; j < bytes.length; j++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[j]) & 0xFF];
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
};

export const normalizeHash = (h: number | string | null | undefined): string => {
  if (h === undefined || h === null) return "";
  const num = Number(h);
  if (isNaN(num)) return String(h);
  const unsigned = num < 0 ? num + 4294967296 : num;
  return String(unsigned);
};

import type { UnityObject, JSONValue } from "./types";

export const readPairs = (value: JSONValue | undefined): Record<string, JSONValue> => {
  const out: Record<string, JSONValue> = {};
  if (Array.isArray(value)) {
    for (const entry of value as Array<Record<string, JSONValue>>) {
      const key = entry?.first;
      const name = key !== null && typeof key === "object" ? (key as Record<string, JSONValue>).name : key;
      if (name !== undefined && name !== null) out[String(name)] = entry.second;
    }
  } else if (value && typeof value === "object") {
    Object.assign(out, value as Record<string, JSONValue>);
  }
  return out;
};

export const readMaterialFloats = (material: Record<string, JSONValue>): Record<string, JSONValue> => {
  const saved = material.m_SavedProperties as Record<string, JSONValue> | undefined;
  return { ...readPairs(saved?.m_Ints), ...readPairs(saved?.m_Floats) };
};

export const readMaterialKeywords = (material: Record<string, JSONValue>): string[] => {
  const valid = Array.isArray(material.m_ValidKeywords) ? material.m_ValidKeywords.map(String) : [];
  const legacy = typeof material.m_ShaderKeywords === "string" ? material.m_ShaderKeywords.split(/\s+/).filter(Boolean) : [];
  return [...valid, ...legacy];
};

export const getBindingPath = (binding: UnityObject, allObjectHash?: Map<string, string>): string => {
  if (!binding) return "";
  if (typeof binding.path === 'string' && binding.path !== "") {
    return binding.path;
  }
  let pathHash: number | string | undefined = undefined;
  if (typeof binding.path === 'number') {
    pathHash = binding.path;
  } else if (binding.path_ !== undefined && binding.path_ !== null) {
    if (typeof binding.path_ === 'number' || typeof binding.path_ === 'string') {
      pathHash = binding.path_;
    }
  } else if (binding.m_Path !== undefined) {
    if (typeof binding.m_Path === 'number') {
      pathHash = binding.m_Path;
    } else if (typeof binding.m_Path === 'string' && binding.m_Path !== "") {
      return binding.m_Path;
    }
  }
  if (pathHash !== undefined && allObjectHash) {
    const normStr = normalizeHash(pathHash);
    const resolved = allObjectHash.get(normStr) || allObjectHash.get(String(pathHash));
    if (resolved && typeof resolved === 'string') {
      return resolved;
    }
  }
  if (typeof binding.path === 'string') return binding.path;
  if (typeof binding.m_Path === 'string') return binding.m_Path;
  return "";
};

export function getSortableKey(str: string | number, padLength: number = 16): string {
  const s = String(str || '');
  return s.replace(/\d+/g, (match) => match.padStart(padLength, '0'));
}

export function createSorter<T>(keyExtractor: (item: T) => string | number): (a: T, b: T) => number {
  return (a: T, b: T) => {
    const keyA = getSortableKey(keyExtractor(a));
    const keyB = getSortableKey(keyExtractor(b));
    if (keyA < keyB) return -1;
    if (keyA > keyB) return 1;
    return 0;
  };
}
