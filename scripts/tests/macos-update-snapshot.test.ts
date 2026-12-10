import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertMacTransactionDirectory, inventoryMacState, restoreMacSnapshot, validateMacSnapshot } from "../../src/main/services/macos-update-snapshot";
import { SINGLE_BOT_STATE, WORKSPACE_STATE } from "../../src/main/services/macos-workspace-layout";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-snapshot-")); roots.push(root);
  for (const name of WORKSPACE_STATE) { await mkdir(join(root, name)); await writeFile(join(root, name, "marker"), `${name}-retained`); }
  // Synthetic bytes only: these tests cover file restoration, not Core's DB
  // migrations or credential/login semantics (recorded by separate acceptance).
  for (const [name, bytes] of [["webui.json", '{"access_token":"SYNTHETIC-RESTORE-ONLY"}'], ["model_catalog.toml", "synthetic = 'retained'\n"], ["registry.sqlite3", "synthetic-registry-bytes"]]) await writeFile(join(root, "host", name), bytes);
  await mkdir(join(root, "bots", "a".repeat(32), "data"), { recursive: true });
  await writeFile(join(root, "bots", "a".repeat(32), "data", "chat.db"), "nested-chat-retained");
  return root;
}

test("workspace inventory covers host credentials, shared models, registry and nested Bot data", async () => {
  const root = await fixture();
  const before = await inventoryMacState(root, WORKSPACE_STATE);
  expect(before.present).toEqual([...WORKSPACE_STATE]);
  for (const [name, file] of [["host", "webui.json"], ["host", "model_catalog.toml"], ["host", "registry.sqlite3"], ["bots", "a".repeat(32) + "/data/chat.db"]]) {
    const original = await inventoryMacState(root, WORKSPACE_STATE);
    await writeFile(join(root, name, file), "changed-" + file);
    const changed = await inventoryMacState(root, WORKSPACE_STATE);
    expect(changed.hash).not.toBe(original.hash);
  }
  expect((await inventoryMacState(root, SINGLE_BOT_STATE)).present).toEqual([...SINGLE_BOT_STATE]);
  expect(before.bytes).toBeGreaterThan(0);
});

test("five-tree snapshot checks missing, extra and linked entries before any caller may restore", async () => {
  const root = await fixture(), id = "five-tree", snapshot = join(root, ".onekey/transactions", id, "snapshot");
  await mkdir(snapshot, { recursive: true });
  for (const name of WORKSPACE_STATE) await cp(join(root, name), join(snapshot, name), { recursive: true });
  await expect(validateMacSnapshot(root, id, WORKSPACE_STATE, WORKSPACE_STATE)).resolves.toBeUndefined();
  await rm(join(snapshot, "host"), { recursive: true });
  await expect(validateMacSnapshot(root, id, WORKSPACE_STATE, WORKSPACE_STATE)).rejects.toThrow("不完整");
  await symlink(join(root, "host"), join(snapshot, "host"));
  await expect(validateMacSnapshot(root, id, WORKSPACE_STATE, WORKSPACE_STATE)).rejects.toThrow("独立资料夹");
  await rm(join(snapshot, "host")); await cp(join(root, "host"), join(snapshot, "host"), { recursive: true });
  await writeFile(join(snapshot, "unlisted"), "unexpected");
  await expect(validateMacSnapshot(root, id, WORKSPACE_STATE, WORKSPACE_STATE)).rejects.toThrow("清单外");
  expect(await readFile(join(root, "host/marker"), "utf8")).toBe("host-retained");
});

test("transaction path validation stops at a dangling link and never creates its external target", async () => {
  const root = await fixture(), outside = join(root, "not-created");
  await symlink(outside, join(root, ".onekey"));
  await expect(assertMacTransactionDirectory(root, "transaction")).rejects.toThrow("独立资料夹");
  await expect(readFile(outside)).rejects.toThrow();
});

test("snapshot lists cannot introduce arbitrary paths, duplicates or an incomplete format", async () => {
  const root = await fixture();
  for (const present of [["../outside"], ["data", "data"]]) await expect(validateMacSnapshot(root, "test", present, WORKSPACE_STATE)).rejects.toThrow("清单");
  await expect(inventoryMacState(root, ["host", "bots"])).rejects.toThrow("完整资料格式");
});

async function pairedFixture(present: readonly (typeof WORKSPACE_STATE[number])[] = WORKSPACE_STATE) {
  const root = await fixture(), id = "paired-state", transaction = join(root, ".onekey/transactions", id);
  await mkdir(join(transaction, "snapshot"), { recursive: true });
  for (const name of present) await cp(join(root, name), join(transaction, "snapshot", name), { recursive: true });
  const expected = await inventoryMacState(join(transaction, "snapshot"), WORKSPACE_STATE);
  for (const name of WORKSPACE_STATE) await writeFile(join(root, name, "marker"), `${name}-new-generation`);
  return { root, id, transaction, present, expected };
}

test("workspace paired restore reconstructs credentials, model catalog, registry and all nested Bot data", async () => {
  const f = await pairedFixture();
  const expected = await readFile(join(f.transaction, "snapshot/bots", "a".repeat(32), "data/chat.db"), "utf8");
  await writeFile(join(f.root, "bots", "a".repeat(32), "data/chat.db"), "migrated-new-chat");
  for (const name of ["webui.json", "model_catalog.toml", "registry.sqlite3"]) await writeFile(join(f.root, "host", name), "new-generation-bytes");
  await restoreMacSnapshot(f.root, f.id, f.present, WORKSPACE_STATE);
  expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.expected);
  expect(await readFile(join(f.root, "bots", "a".repeat(32), "data/chat.db"), "utf8")).toBe(expected);
  for (const name of WORKSPACE_STATE) {
    const retired = (await readdir(f.transaction)).find(path => path.startsWith(name + "-interrupted-"))!;
    expect(await readFile(join(f.transaction, retired, "marker"), "utf8")).toBe(`${name}-new-generation`);
  }
});

test("returning to a single-Bot snapshot removes new host/bots from the live root while retaining them separately", async () => {
  const f = await pairedFixture(SINGLE_BOT_STATE);
  await restoreMacSnapshot(f.root, f.id, f.present, WORKSPACE_STATE);
  expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.expected);
  const live = await readdir(f.root);
  expect(live).not.toContain("host"); expect(live).not.toContain("bots");
  const retained = await readdir(f.transaction);
  expect(retained.some(path => path.startsWith("host-interrupted-"))).toBe(true);
  expect(retained.some(path => path.startsWith("bots-interrupted-"))).toBe(true);
  // No old Core or pointer was started/written by this filesystem helper.
  expect(live).not.toContain(".onekey-deployment.json");
});

for (const interrupted of WORKSPACE_STATE) test(`a fresh restore attempt reconstructs the complete original five trees after interruption at ${interrupted}`, async () => {
  const f = await pairedFixture(); let validated = 0;
  await expect(restoreMacSnapshot(f.root, f.id, f.present, WORKSPACE_STATE, {
    validated: async () => { validated++; }, restored: async name => { if (name === interrupted) throw new Error("controlled restore interruption"); },
  })).rejects.toThrow("controlled restore interruption");
  expect(validated).toBe(1);
  await restoreMacSnapshot(f.root, f.id, f.present, WORKSPACE_STATE);
  expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.expected);
});

test("a missing last workspace snapshot refuses before durable phase callback or any live rename", async () => {
  const f = await pairedFixture(), before = await inventoryMacState(f.root, WORKSPACE_STATE);
  await rm(join(f.transaction, "snapshot/bots"), { recursive: true }); let called = false;
  await expect(restoreMacSnapshot(f.root, f.id, f.present, WORKSPACE_STATE, { validated: async () => { called = true; } })).rejects.toThrow("不完整");
  expect(called).toBe(false); expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(before);
  expect((await readdir(f.transaction)).some(path => path.includes("-interrupted-"))).toBe(false);
});
