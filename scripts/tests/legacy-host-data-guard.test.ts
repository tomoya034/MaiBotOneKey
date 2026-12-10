import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InitManager } from "../../src/main/services/init-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-legacy-host-guard-")); roots.push(root);
  const core = join(root, "Core"), data = join(core, "data"), config = join(core, "config");
  await mkdir(join(data, "images"), { recursive: true }); await mkdir(config);
  await writeFile(join(data, "MaiBot.db"), "preserved database sentinel");
  await writeFile(join(data, "images/retained.png"), "preserved image sentinel");
  await writeFile(join(config, "bot_config.toml"), "# preserved config\n");
  const manager = new InitManager({ maibotRoot: core, bundledModulesRoot: join(root, "bundled"), userDataRoot: join(root, "profile") } as RuntimePaths);
  return { root, core, data, config, manager };
}

for (const marker of ["host", "bots", "MOVED_TO_WORKSPACE.txt", "stale-legacy-record", "declared-workspace"] as const) {
  test(`legacy data tools preserve workspace files with ${marker}, including a missing deployment pointer`, async () => {
    const f = await fixture();
    if (marker === "MOVED_TO_WORKSPACE.txt") await writeFile(join(f.core, marker), "moved Bot; preserve old data");
    else if (marker !== "declared-workspace") await mkdir(join(f.core, marker === "bots" ? "bots" : "host"));
    if (["stale-legacy-record", "declared-workspace"].includes(marker)) {
      const workspace = marker === "declared-workspace" ? { schema: 1, kind: "host-bots-v1", hostApi: 1, sdkVersion: "2.23.0", dataSchema: 63, bots: [{ id: "a".repeat(32), directory: "bots/" + "a".repeat(32), desiredState: "running" }] } : undefined;
      await writeFile(join(f.core, ".onekey-deployment.json"), JSON.stringify({ schema: 1, mode: "pypi", generation: "synthetic-owned-test", packageVersion: workspace ? "1.4.9" : "1.3.19", dashboardVersion: "1.10.9", managerApi: workspace ? 2 : 1, workspace, sourceUrl: "synthetic", installedAt: 0 }));
    }
    const operations = [
      () => f.manager.cleanupMaiBotStorage("images"),
      () => f.manager.getMaiBotStorageStats(),
      () => f.manager.resetMaiBotData(),
      () => f.manager.importMaiBotDatabase(join(f.root, "input.db")),
      () => f.manager.importMaiBotConfig("bot_config.toml", join(f.root, "input.toml")),
      () => f.manager.exportMaiBotBackup(join(f.root, "output.tar.gz"), "synthetic"),
      () => f.manager.importMaiBotBackup(join(f.root, "input.tar.gz")),
    ];
    for (const operation of operations) await expect(operation()).rejects.toThrow("宿主工作区");
    expect(await readFile(join(f.data, "MaiBot.db"), "utf8")).toBe("preserved database sentinel");
    expect(await readFile(join(f.data, "images/retained.png"), "utf8")).toBe("preserved image sentinel");
    expect(await readFile(join(f.config, "bot_config.toml"), "utf8")).toBe("# preserved config\n");
    expect(existsSync(join(f.root, "output.tar.gz"))).toBe(false);
  });
}

test.skipIf(process.platform === "win32")("a dangling Host marker blocks legacy cleanup without following it", async () => {
  const f = await fixture(), external = join(f.root, "uncreated-external");
  await symlink(external, join(f.core, "host"));
  await expect(f.manager.cleanupMaiBotStorage("images")).rejects.toThrow("宿主工作区");
  expect(existsSync(external)).toBe(false);
  expect(await readFile(join(f.data, "images/retained.png"), "utf8")).toBe("preserved image sentinel");
});

test("actual legacy single-Bot storage still reports and clears only its requested cache", async () => {
  const f = await fixture(), stats = await f.manager.getMaiBotStorageStats();
  expect(stats.dataDir).toBe(f.data);
  expect(stats.categories.find(c => c.key === "database")?.sizeBytes).toBe(Buffer.byteLength("preserved database sentinel"));
  const cleared = await f.manager.cleanupMaiBotStorage("images");
  expect(cleared.removedBytes).toBeGreaterThan(0);
  expect(existsSync(join(f.data, "images/retained.png"))).toBe(false);
  expect(await readFile(join(f.data, "MaiBot.db"), "utf8")).toBe("preserved database sentinel");
  expect(await readFile(join(f.config, "bot_config.toml"), "utf8")).toBe("# preserved config\n");
});
