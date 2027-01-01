import type { JSONValue } from "./types";

export type Json = Record<string, JSONValue>;
export type Rgba = [number, number, number, number];

export const child = (value: JSONValue | undefined, key: string): Json => ((value as Json | undefined)?.[key] ?? {}) as Json;

export const num = (value: JSONValue | undefined, fallback = 0): number => {
  if (typeof value === "boolean") return value ? 1 : 0;
  const parsed = value === undefined || value === null || typeof value === "object" ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const isOn = (value: JSONValue | undefined): boolean => value === true || value === 1;
