import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertMacSingleBotLayout, macSingleBotLayoutProblem } from "../../src/main/services/macos-data-layout";
import { backupPersistence, importExistingDeployment, persistenceProblem, recoverExistingEnvironment, recoveryGenerations } from "../../src/main/services/deployment-recovery";
import type { RuntimePaths } from "../../src/shared/contracts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-layout-"));
  roots.push(root);
  return root;
}

test("API1 accepts a fresh directory and the legacy single-Bot layout without writing", async () => {
  const root = await fixture();
  expect(macSingleBotLayoutProblem(join(root, "not-created"))).toBeUndefined();
  expect(existsSync(join(root, "not-created"))).toBe(false);
  for (const name of ["config", "data", "plugins", "host-notes", "bots-backup"]) await mkdir(join(root, name));
  expect(() => assertMacSingleBotLayout(root)).not.toThrow();
  expect(existsSync(join(root, ".onekey"))).toBe(false);
});

for (const marker of ["host", "bots", "MOVED_TO_WORKSPACE.txt"]) {
  test(`API1 notices ${marker} even without a valid deployment record`, async () => {
    const root = await fixture();
    await writeFile(join(root, marker), "workspace-owned bytes");
    expect(macSingleBotLayoutProblem(root)).toContain(join(root, marker));
    expect(() => assertMacSingleBotLayout(root)).toThrow("宿主工作区");
    expect(await readFile(join(root, marker), "utf8")).toBe("workspace-owned bytes");
  });
}

test("a dangling workspace symlink is detected without following or creating its external target", async () => {
  const root = await fixture(), external = join(root, "uncreated-external");
  await symlink(external, join(root, "host"));
  expect(() => assertMacSingleBotLayout(root)).toThrow("宿主工作区");
  expect(existsSync(external)).toBe(false);
});

test.skipIf(process.platform !== "darwin")("Mac repair does not offer pairing or create an incomplete legacy backup for a host workspace", async () => {
  const root = await fixture(), source = await fixture();
  await mkdir(join(root, "host"));
  await writeFile(join(root, "host", "webui.json"), "private-auth-sentinel");
  const paths = { maibotRoot: root } as RuntimePaths;
  expect(persistenceProblem(root)).toContain("宿主工作区");
  expect(recoveryGenerations(root)).toEqual([]);
  await expect(backupPersistence(root)).rejects.toThrow("宿主工作区");
  await expect(recoverExistingEnvironment(paths, "old-generation")).rejects.toThrow("宿主工作区");
  await expect(importExistingDeployment(paths, source, true)).rejects.toThrow("宿主工作区");
  expect(existsSync(join(root, ".onekey"))).toBe(false);
  expect(await readFile(join(root, "host", "webui.json"), "utf8")).toBe("private-auth-sentinel");
});
