import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import type { RuntimePaths } from "../../shared/contracts";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { InstanceRegistry } from "./instance-registry";

export type LegacyChooser = (roots: string[]) => string | undefined;

export function ensureMacIconStartup(paths: RuntimePaths): void {
  mkdirSync(paths.userDataRoot, { recursive: true });
  const file = join(paths.userDataRoot, "service-startup-settings.json");
  // Existing choices (including an explicit false) always win.
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ version: 1, useLocalDashboard: false, autoStartServices: true }) + "\n", { flag: "wx", mode: 0o600 });
}

/** Inventory only the old product namespace. Never search QA, uv, or arbitrary homes. */
export function macLegacyRoots(base: string): string[] {
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-f0-9]{12}$/u.test(entry.name))
    .map(entry => join(base, entry.name))
    .filter(root => readdirSync(root).some(name => name !== "instance-registry"))
    .sort();
}

export function initializeMacRegistry(registry: InstanceRegistry, choose?: LegacyChooser, protectedRoots: string[] = []) {
  // An existing index is authoritative, even after moving/updating/translocating the app.
  if (existsSync(join(registry.root, "instances.json"))) {
    const absent = join(dirname(registry.root), ".no-legacy-selection");
    return registry.initialize(absent, absent, undefined, false, protectedRoots);
  }
  const base = dirname(registry.root);
  for (const path of [join(base, "instances"), join(registry.root, "profiles")]) {
    if (existsSync(path) && readdirSync(path).length) throw new Error(`实例索引缺失：${join(registry.root, "instances.json")}\n仍存在实例资料：${path}\n已停止，未建立新部署。请先备份该目录，再从 instances.json.backup 或离线备份恢复索引。`);
  }
  const candidates = macLegacyRoots(base);
  const selected = candidates.length ? choose?.(candidates) : undefined;
  if (candidates.length && !choose) throw new Error(`发现旧版实例，需先选择接入或新建：\n${candidates.join("\n")}`);
  if (selected && !candidates.includes(selected)) throw new Error("所选旧实例不在盘点清单中");
  if (candidates.length) {
    const backup = join(base, "migration-backups", randomUUID());
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    const files = ["resource-paths.json", "resource-location.json"];
    if (selected) for (const name of files) {
      const source = join(selected, name);
      if (existsSync(source)) copyFileSync(source, join(backup, name));
    }
    writeFileSync(join(backup, "inventory.json"), JSON.stringify({ version: 1, candidates, selected,
      operation: "register in place; component data untouched",
      recovery: "Quit the app. Preserve launcher, restore the saved path files to selected. Original component directories have not moved." }, null, 2), { mode: 0o600 });
  }
  // The UUID owns data; no app version, install path, bundle name or hash enters this path.
  const absent = join(base, ".no-legacy-selection");
  return registry.initialize(selected ?? absent, selected ?? absent, undefined, false, protectedRoots, join(base, "instances"));
}
