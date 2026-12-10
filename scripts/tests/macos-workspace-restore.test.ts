import { afterEach, expect, test } from "bun:test";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inventoryMacState, restoreStoppedMacWorkspace } from "../../src/main/services/macos-update-snapshot";
import { SINGLE_BOT_STATE, WORKSPACE_STATE } from "../../src/main/services/macos-workspace-layout";
const python = "/usr/bin/python3", execute = promisify(execFile);
const native = process.platform === "darwin" && existsSync(python) ? test : test.skip;
const roots: string[] = [], children = new Set<ChildProcess>(), bot = "b".repeat(32);
afterEach(async () => {
  for (const child of children) { child.stdin?.end(); if (child.exitCode === null) child.kill("SIGTERM"); }
  children.clear(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(legacy = false) {
  const root = await mkdtemp(join(tmpdir(), "onekey-paired-lease-")); roots.push(root);
  for (const name of WORKSPACE_STATE) await mkdir(join(root, name));
  for (const name of SINGLE_BOT_STATE) await writeFile(join(root, name, "state"), name + "-old");
  for (const name of ["host/run.lock", "temp/instance.lock", `bots/${bot}/temp/instance.lock`]) { await mkdir(join(root, name, ".."), { recursive: true }); await writeFile(join(root, name), "0"); }
  await mkdir(join(root, "bots", bot, "data")); await writeFile(join(root, "bots", bot, "data/chat.db"), "old-nested-chat");
  await writeFile(join(root, "host/registry.sqlite3"), "old-registry");
  const id = "workspace-restore", dir = join(root, ".onekey/transactions", id), snapshot = join(dir, "snapshot");
  await mkdir(snapshot, { recursive: true });
  const present = legacy ? SINGLE_BOT_STATE : WORKSPACE_STATE;
  for (const name of present) await cp(join(root, name), join(snapshot, name), { recursive: true });
  const expected = await inventoryMacState(snapshot, WORKSPACE_STATE);
  for (const name of SINGLE_BOT_STATE) await writeFile(join(root, name, "state"), name + "-new");
  await writeFile(join(root, "host/registry.sqlite3"), "new-registry");
  await writeFile(join(root, "bots", bot, "data/chat.db"), "new-nested-chat");
  return { root, id, dir, snapshot, present, expected };
}
const probe = (path: string) => execute(python, ["-B", "-I", "-c", "import fcntl,sys; f=open(sys.argv[1],'rb'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)", path]);

native("a surviving Bot prevents the journal callback, every live rename and the deployment commit", async () => {
  const f = await fixture(), before = await inventoryMacState(f.root, WORKSPACE_STATE);
  const child = spawn(python, ["-B", "-I", "-c", "import fcntl,sys; f=open(sys.argv[1],'rb'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB); print('ready',flush=True); sys.stdin.buffer.read(1)", join(f.root, "bots", bot, "temp/instance.lock")], { stdio: "pipe" }); children.add(child);
  const closed = new Promise<void>(resolve => child.once("exit", () => { children.delete(child); resolve(); }));
  await new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout.once("data", () => resolve()); });
  let changed = false;
  await expect(restoreStoppedMacWorkspace(f.root, f.id, f.present, python, { waitMs: 0, validated: async () => { changed = true; }, complete: async () => { changed = true; } })).rejects.toThrow("still running");
  expect(changed).toBe(false); expect(child.exitCode).toBeNull();
  expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(before);
  expect((await readdir(f.dir)).some(name => name !== "snapshot")).toBe(false);
  child.stdin.end(); await closed;
});

native("all restored Host/Bot locks remain held through the paired pointer commit, and both data sets survive", async () => {
  const f = await fixture(); let committed = false;
  await restoreStoppedMacWorkspace(f.root, f.id, f.present, python, { complete: async () => {
    expect(await readFile(join(f.root, "host/registry.sqlite3"), "utf8")).toBe("old-registry");
    expect(await readFile(join(f.root, "bots", bot, "data/chat.db"), "utf8")).toBe("old-nested-chat");
    for (const path of [join(f.root, "host/run.lock"), join(f.root, "bots", bot, "temp/instance.lock")]) await expect(probe(path)).rejects.toThrow();
    const retiredHost = (await readdir(f.dir)).find(name => name.startsWith("host-interrupted-"))!;
    await expect(probe(join(f.dir, retiredHost, "run.lock"))).rejects.toThrow();
    await writeFile(join(f.root, "paired-pointer"), "old-program-and-data"); committed = true;
  } });
  expect(committed).toBe(true); expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.expected);
  expect(await inventoryMacState(f.snapshot, WORKSPACE_STATE)).toEqual(f.expected);
  await probe(join(f.root, "host/run.lock")); await probe(join(f.root, "bots", bot, "temp/instance.lock"));
  const retiredBots = (await readdir(f.dir)).find(name => name.startsWith("bots-interrupted-"))!;
  expect(await readFile(join(f.dir, retiredBots, bot, "data/chat.db"), "utf8")).toBe("new-nested-chat");
  expect((await readdir(f.dir)).some(name => name.startsWith("restore-"))).toBe(false);
});

native("return to the old single-Bot pair removes the migrated workspace before committing the old pointer", async () => {
  const f = await fixture(true);
  await restoreStoppedMacWorkspace(f.root, f.id, f.present, python, { complete: async () => {
    expect(existsSync(join(f.root, "host"))).toBe(false); expect(existsSync(join(f.root, "bots"))).toBe(false);
    expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.expected);
  } });
  const retired = (await readdir(f.dir)).find(name => name.startsWith("host-interrupted-"))!;
  expect(await readFile(join(f.dir, retired, "registry.sqlite3"), "utf8")).toBe("new-registry");
});

native("interrupted restore releases owned leases and retry reconstructs from the untouched original snapshot", async () => {
  const f = await fixture();
  await expect(restoreStoppedMacWorkspace(f.root, f.id, f.present, python, { restored: async name => { if (name === "host") throw Error("TEST interrupted after Host swap"); } })).rejects.toThrow("TEST interrupted");
  expect(await inventoryMacState(f.snapshot, WORKSPACE_STATE)).toEqual(f.expected);
  await probe(join(f.root, "host/run.lock"));
  await restoreStoppedMacWorkspace(f.root, f.id, f.present, python);
  expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.expected);
  expect((await readdir(f.dir)).some(name => name.startsWith("restore-"))).toBe(false);
});
