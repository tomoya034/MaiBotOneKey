import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initializeMacRegistry, ensureMacIconStartup, macLegacyRoots } from "../../src/main/services/macos-instance-bootstrap";
import { InstanceRegistry } from "../../src/main/services/instance-registry";
import { persistenceProblem, backupPersistence } from "../../src/main/services/deployment-recovery";
import { deploymentFile } from "../../src/main/services/maibot-deployment-state";
import { MaiBotDeploymentManager } from "../../src/main/services/maibot-deployment-manager";
import { externalDataRoot } from "../../src/main/platform/data-root";
import type { RuntimePaths } from "../../src/shared/contracts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "onekey-a4-")); roots.push(base);
  return { base, registry: new InstanceRegistry(join(base, "launcher")) };
}

test("icon identity survives three fresh registry objects, app moves, DMG paths and version replacement", () => {
  const { base, registry } = fixture();
  const first = initializeMacRegistry(registry).instances[0];
  expect(first.resourceRoot).toBe(join(base, "instances", first.id));
  for (const install of ["Desktop/Old.app", "Applications/New.app", "Volumes/Installer/New.app"]) {
    const next = initializeMacRegistry(new InstanceRegistry(registry.root), undefined, [join(base, install)]);
    expect(next.activeId).toBe(first.id);
    expect(next.instances).toHaveLength(1);
    expect(next.instances[0].paths.maibot).toBe(first.paths.maibot);
  }
});

test("an existing index stays authoritative; newly found hashed directories are not auto-imported", () => {
  const { base, registry } = fixture(); const first = initializeMacRegistry(registry);
  mkdirSync(join(base, "abcdef123456", "modules", "MaiBot"), { recursive: true });
  expect(initializeMacRegistry(registry).instances).toEqual(first.instances);
});

test("legacy inventory excludes QA/uv and requires a choice; in-place registration backs up metadata", () => {
  const { base, registry } = fixture(); const old = join(base, "abcdef123456");
  for (const path of [old, join(base, "private-QA"), join(base, "uv")]) mkdirSync(path);
  const content = JSON.stringify({ version: 1, paths: { maibot: join(base, "custom-core") } });
  writeFileSync(join(old, "resource-paths.json"), content);
  expect(macLegacyRoots(base)).toEqual([old]);
  expect(() => initializeMacRegistry(registry)).toThrow("需先选择");
  expect(() => registry.read()).toThrow();
  const state = initializeMacRegistry(registry, () => old);
  expect(state.instances[0].settingsRoot).toBe(old);
  expect(readFileSync(join(old, "resource-paths.json"), "utf8")).toBe(content);
  const backups = readdirSync(join(base, "migration-backups"));
  expect(readFileSync(join(base, "migration-backups", backups[0], "resource-paths.json"), "utf8")).toBe(content);
});

test("declining legacy adoption creates a separate UUID instance; corrupt indices stop startup", () => {
  const { base, registry } = fixture(); const old = join(base, "abcdef123456");
  mkdirSync(old); writeFileSync(join(old, "marker"), "preserve");
  expect(initializeMacRegistry(registry, () => undefined).instances[0].resourceRoot).toStartWith(join(base, "instances"));
  writeFileSync(join(registry.root, "instances.json"), "broken");
  expect(() => initializeMacRegistry(registry)).toThrow();
  expect(readFileSync(join(old, "marker"), "utf8")).toBe("preserve");
});

test("losing an index cannot hide existing UUID instance data behind a fresh deployment", () => {
  const { base, registry } = fixture();
  mkdirSync(join(base, "instances", "existing", "data"), { recursive: true });
  expect(() => initializeMacRegistry(registry)).toThrow("实例索引缺失");
  expect(() => registry.read()).toThrow();
});

test("missing/corrupt deployment metadata and interrupted installs never query or reinstall on normal startup", async () => {
  const { base } = fixture(); const core = join(base, "Core");
  mkdirSync(join(core, ".onekey", "environments", "unfinished"), { recursive: true });
  const manager = new MaiBotDeploymentManager({ maibotRoot: core, userDataRoot: base } as RuntimePaths);
  manager.getPython = () => { throw new Error("NETWORK MUST NOT RUN"); };
  expect(persistenceProblem(core)).toContain("部署记录缺失");
  if (process.platform === "darwin") await expect(manager.ensureInstalled()).rejects.toThrow("选择修复");
  writeFileSync(deploymentFile(core), "broken");
  if (process.platform === "darwin") await expect(manager.ensureInstalled()).rejects.toThrow("部署记录无效");
  expect(readFileSync(deploymentFile(core), "utf8")).toBe("broken");
});

test("repair backup preserves corrupt metadata and exact config/data/plugin bytes", async () => {
  const { base } = fixture();
  for (const name of ["config", "data", "plugins"]) { mkdirSync(join(base, name)); writeFileSync(join(base, name, "marker"), name); }
  writeFileSync(deploymentFile(base), "broken metadata");
  const backup = await backupPersistence(base);
  for (const name of ["config", "data", "plugins"]) expect(readFileSync(join(backup, name, "marker"), "utf8")).toBe(name);
  expect(readFileSync(deploymentFile(backup), "utf8")).toBe("broken metadata");
  expect(readFileSync(deploymentFile(base), "utf8")).toBe("broken metadata");
});

test("packaged mac icon starts services by default while preserving an explicit disabled preference", () => {
  const { base } = fixture(); const paths = { userDataRoot: base } as RuntimePaths;
  ensureMacIconStartup(paths);
  const file = join(base, "service-startup-settings.json");
  expect(JSON.parse(readFileSync(file, "utf8")).autoStartServices).toBe(true);
  writeFileSync(file, JSON.stringify({ version: 1, autoStartServices: false }));
  ensureMacIconStartup(paths);
  expect(JSON.parse(readFileSync(file, "utf8")).autoStartServices).toBe(false);
});

test("a symlinked override cannot put mutable state back inside the bundle", () => {
  const { base } = fixture(); const bundle = join(base, "Test.app");
  mkdirSync(bundle); const alias = join(base, "alias"); symlinkSync(bundle, alias);
  expect(() => externalDataRoot(join(alias, "new-data"), bundle)).toThrow("outside the app bundle");
});
