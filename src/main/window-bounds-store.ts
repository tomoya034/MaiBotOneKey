import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Rectangle } from "electron";

export function clampWindowBounds(value: unknown, workArea: Rectangle): Rectangle | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Rectangle;
  if (![v.x, v.y, v.width, v.height].every(Number.isFinite) || v.width <= 0 || v.height <= 0) return undefined;
  const width = Math.min(workArea.width, Math.max(1000, Math.round(v.width)));
  const height = Math.min(workArea.height, Math.max(680, Math.round(v.height)));
  return { x: Math.round(Math.max(workArea.x, Math.min(v.x, workArea.x + workArea.width - width))),
    y: Math.round(Math.max(workArea.y, Math.min(v.y, workArea.y + workArea.height - height))), width, height };
}

export function readWindowBounds(file: string): Rectangle | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")).normalBounds as Rectangle;
    return value && [value.x, value.y, value.width, value.height].every(Number.isFinite) && value.width > 0 && value.height > 0 ? value : undefined;
  } catch { return undefined; }
}

export function saveWindowBounds(file: string, normalBounds: Rectangle): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, normalBounds }) + "\n", { mode: 0o600 });
}
