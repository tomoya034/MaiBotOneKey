import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InitManager } from "../../src/main/services/init-manager";
import { hasInstalledSnowLuma } from "../../src/main/services/protocol-backend-manager";
import { ResourceLocationManager } from "../../src/main/services/resource-location-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "maibot-protocol-components-")); roots.push(root);
  const paths = { installRoot: root, bundledModulesRoot: join(root, "bundled"), napcatRoot: join(root, "napcat"), snowlumaRoot: join(root, "SnowLuma"), maibotRoot: join(root, "MaiBot"), defaultMaibotRoot: join(root, "MaiBot"), defaultNapcatRoot: join(root, "napcat"), defaultSnowlumaRoot: join(root, "SnowLuma"), userDataRoot: join(root, "settings"), runtimeRoot: join(root, "runtime"), logsRoot: join(root, "logs") } as RuntimePaths;
  return { root, paths, manager: new InitManager(paths, "win32") };
}

test("preparing an existing protocol preserves its program, accounts, data and MaiBot files", async () => {
  const { root, paths, manager } = await fixture();
  const coreConfig = join(root, "MaiBot", "plugins", "adapter", "config.toml");
  await mkdir(join(root, "MaiBot", "plugins", "adapter"), { recursive: true });
  await writeFile(coreConfig, "core config must stay untouched");
  for (const [name, target] of [["napcat", paths.napcatRoot], ["SnowLuma", paths.snowlumaRoot]] as const) {
    await mkdir(join(paths.bundledModulesRoot, name), { recursive: true });
    await writeFile(join(paths.bundledModulesRoot, name, "entry.js"), "bundled replacement must not be copied");
    await mkdir(join(target, "config"), { recursive: true });
    await mkdir(join(target, "data"), { recursive: true });
    await writeFile(join(target, "config", "account.json"), "saved account");
    await writeFile(join(target, "data", "session.db"), "saved session");
    await writeFile(join(target, "entry.js"), "existing program");
  }
  await writeFile(join(paths.napcatRoot, "index.js"), "existing entry");
  await writeFile(join(paths.napcatRoot, "node.exe"), "synthetic entry only");
  await writeFile(join(paths.snowlumaRoot, "index.mjs"), "existing entry");
  for (const backend of ["napcat", "snowluma"] as const) {
    await manager.setQqBackend(backend);
    expect(await manager.ensureServiceReady("napcat")).toEqual([]);
  }
  for (const target of [paths.napcatRoot, paths.snowlumaRoot]) {
    expect(await readFile(join(target, "entry.js"), "utf8")).toBe("existing program");
    expect(await readFile(join(target, "config", "account.json"), "utf8")).toBe("saved account");
    expect(await readFile(join(target, "data", "session.db"), "utf8")).toBe("saved session");
  }
  expect(await readFile(coreConfig, "utf8")).toBe("core config must stay untouched");
});

test("a bundled SnowLuma template is never treated as an existing user client", async () => {
  const { paths } = await fixture();
  paths.snowlumaRoot = join(paths.bundledModulesRoot, "SnowLuma");
  await mkdir(paths.snowlumaRoot, { recursive: true });
  await writeFile(join(paths.snowlumaRoot, "index.mjs"), "bundled content");
  const manager = new InitManager(paths, "win32");
  expect(hasInstalledSnowLuma(paths)).toBe(false);
  await expect(manager.setQqBackend("snowluma")).rejects.toThrow("仅支持继续使用已有客户端");
  expect(await readFile(join(paths.snowlumaRoot, "index.mjs"), "utf8")).toBe("bundled content");
});

test("an empty install locks only MaiBot and does not create unused protocol directories", async () => {
  const { paths } = await fixture();
  const locations = new ResourceLocationManager(paths);
  try {
    expect(locations.getPathConfigs().map(item => item.key)).toEqual(["maibot"]);
    expect(locations.acquireInitialLock().acquired).toBe(true);
    expect(existsSync(paths.napcatRoot)).toBe(false);
    expect(existsSync(paths.snowlumaRoot)).toBe(false);
  } finally { locations.release(); }
});
