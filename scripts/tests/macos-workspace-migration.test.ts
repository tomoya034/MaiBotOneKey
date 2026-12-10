import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertNoPendingWorkspaceConfig, planWorkspaceBackupRelocation, relocateWorkspaceMigrationBackups } from "../../src/main/services/macos-workspace-migration";
const roots: string[] = [], id = "a".repeat(32), child = "b".repeat(32);
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture() {
  const logical = await mkdtemp(join(tmpdir(), "onekey-migration-")); roots.push(logical);
  const root = await realpath(logical), candidate = join(root, ".onekey/transactions/test/candidate");
  await mkdir(join(candidate, "host/backups"), { recursive: true });
  const bots = [{ id, root: candidate, desiredState: "running" as const }, { id: child, root: join(candidate, "bots", child), desiredState: "stopped" as const }];
  return { root, candidate, bots };
}
const entry = (path: string, backup: string | null = "0.toml") => ({ path, backup });
test("only Core migration backup references are relocated; existing final-root history stays valid", async () => {
  const f = await fixture();
  const input = [entry(join(f.candidate, "host/config.toml")), entry(join(f.candidate, "host/model_catalog.toml"), null), entry(join(f.root, "config/bot_config.toml"), "2.toml"), entry(join(f.candidate, "bots", child, "config/versions/model/previous.toml"), "3.toml")];
  const result = planWorkspaceBackupRelocation(f.candidate, f.root, f.bots, input);
  expect(result.map(value => value.path)).toEqual([join(f.root, "host/config.toml"), join(f.root, "host/model_catalog.toml"), input[2].path, join(f.root, "bots", child, "config/versions/model/previous.toml")]);
  expect(input[0].path).toBe(join(f.candidate, "host/config.toml"));
  expect(planWorkspaceBackupRelocation(f.candidate, f.root, f.bots, result)).toEqual(result);
});
test("external files, plugin paths, unknown fields and backup traversal cannot become write destinations", async () => {
  const f = await fixture();
  for (const value of [entry("/independent/uv/config.toml"), entry(join(f.candidate, "plugins/private.py")), entry(join(f.candidate, "host/config.toml"), "../secret"), { ...entry(join(f.candidate, "host/config.toml")), future: 2 }]) {
    expect(() => planWorkspaceBackupRelocation(f.candidate, f.root, f.bots, [value])).toThrow();
  }
  expect(() => planWorkspaceBackupRelocation(f.candidate, f.root, f.bots, [entry(join(f.candidate, "host/config.toml")), entry(join(f.root, "host/config.toml"), "1.toml")])).toThrow("重复");
});
test("a pending Core config journal blocks candidate processing without replaying its absolute destinations", async () => {
  const f = await fixture(), journal = join(f.candidate, "host/model-config-transaction.json"), sentinel = join(f.root, "must-not-change");
  await writeFile(sentinel, "original");
  const raw = JSON.stringify({ [sentinel]: "unsafe-replay" }); await writeFile(journal, raw);
  await expect(assertNoPendingWorkspaceConfig(f.candidate)).rejects.toThrow("未完成");
  await expect(relocateWorkspaceMigrationBackups(f.candidate, f.root, f.bots)).rejects.toThrow("未完成");
  expect(await readFile(sentinel, "utf8")).toBe("original"); expect(await readFile(journal, "utf8")).toBe(raw);
});
test("an interrupted official import blocks snapshot processing for modern and retained in-place Bots", async () => {
  for (const modern of [true, false]) {
    const f = await fixture(), bot = modern ? join(f.candidate, "bots", child) : f.candidate;
    const journal = join(bot, "temp/data-import/transaction.json"), sentinel = join(bot, "data/MaiBot.db");
    await mkdir(join(bot, "temp/data-import"), { recursive: true });
    await mkdir(join(bot, "data"), { recursive: true });
    await writeFile(sentinel, "partially applied synthetic data");
    const raw = '{"id":"synthetic-interrupted-import","files":[]'; // even a torn journal must block
    await writeFile(journal, raw);
    await expect(assertNoPendingWorkspaceConfig(f.candidate)).rejects.toThrow("ZIP 导入事务");
    await expect(relocateWorkspaceMigrationBackups(f.candidate, f.root, f.bots)).rejects.toThrow("ZIP 导入事务");
    expect(await readFile(sentinel, "utf8")).toBe("partially applied synthetic data");
    expect(await readFile(journal, "utf8")).toBe(raw);
    await rm(journal);
    await assertNoPendingWorkspaceConfig(f.candidate);
  }
});
test("import recovery checks reject redirected Bot and scratch directories before following them", async () => {
  for (const level of ["bot", "temp", "data-import"] as const) {
    const f = await fixture(), bot = join(f.candidate, "bots", child), foreign = join(f.root, "foreign");
    await mkdir(foreign);
    await writeFile(join(foreign, "sentinel"), "unchanged");
    const target = level === "bot" ? bot : level === "temp" ? join(bot, "temp") : join(bot, "temp/data-import");
    await mkdir(join(target, ".."), { recursive: true });
    await symlink(foreign, target);
    await expect(assertNoPendingWorkspaceConfig(f.candidate)).rejects.toThrow("重定向");
    expect(await readFile(join(foreign, "sentinel"), "utf8")).toBe("unchanged");
  }
});
test("every manifest is checked before any is rewritten", async () => {
  const f = await fixture(), a = join(f.candidate, "host/backups/workspace-migration-" + "a".repeat(32)), b = join(f.candidate, "host/backups/workspace-migration-" + "b".repeat(32));
  for (const dir of [a, b]) await mkdir(dir);
  const original = JSON.stringify([entry(join(f.candidate, "config/bot_config.toml"))]);
  await writeFile(join(a, "manifest.json"), original); await writeFile(join(a, "0.toml"), "preserved old config");
  await writeFile(join(b, "manifest.json"), JSON.stringify([entry("/outside/config.toml")]));
  await expect(relocateWorkspaceMigrationBackups(f.candidate, f.root, f.bots)).rejects.toThrow("未经审查");
  expect(await readFile(join(a, "manifest.json"), "utf8")).toBe(original);
});
test("validated relocation preserves original config backups byte for byte", async () => {
  const f = await fixture(), dir = join(f.candidate, "host/backups/workspace-migration-" + "a".repeat(32)); await mkdir(dir);
  await writeFile(join(dir, "manifest.json"), JSON.stringify([entry(join(f.candidate, "config/model_config.toml"))]));
  await writeFile(join(dir, "0.toml"), "synthetic secret=unchanged\n");
  expect(await relocateWorkspaceMigrationBackups(f.candidate, f.root, f.bots)).toBe(1);
  expect(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))[0].path).toBe(join(f.root, "config/model_config.toml"));
  expect(await readFile(join(dir, "0.toml"), "utf8")).toBe("synthetic secret=unchanged\n");
  expect(await relocateWorkspaceMigrationBackups(f.candidate, f.root, f.bots)).toBe(1);
});
test("linked backup files and a live root are not accepted as candidate metadata", async () => {
  const f = await fixture(), dir = join(f.candidate, "host/backups/workspace-migration-" + "a".repeat(32)); await mkdir(dir);
  await writeFile(join(dir, "manifest.json"), JSON.stringify([entry(join(f.candidate, "config/bot_config.toml"))]));
  await symlink("/must-not-read", join(dir, "0.toml"));
  await expect(relocateWorkspaceMigrationBackups(f.candidate, f.root, f.bots)).rejects.toThrow("重定向");
  await expect(relocateWorkspaceMigrationBackups(f.root, f.root, f.bots)).rejects.toThrow("事务资料副本");
});
