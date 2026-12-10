import { afterEach, expect, test } from "bun:test";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { withMacWorkspaceStopped } from "../../src/main/services/macos-workspace-lease";

const python = "/usr/bin/python3", execute = promisify(execFile);
// Native flock semantics are deliberately tested with real subprocesses.
// Windows keeps its existing lifecycle and does not run this macOS component.
const native = process.platform === "darwin" && existsSync(python) ? test : test.skip;
const roots: string[] = [], children = new Set<ChildProcess>();
afterEach(async () => {
  for (const child of children) { child.stdin?.end(); if (child.exitCode === null) child.kill("SIGTERM"); }
  children.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const id = "a".repeat(32);
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-lease-")); roots.push(root);
  for (const name of ["host", "temp", `bots/${id}/temp`]) await mkdir(join(root, name), { recursive: true });
  for (const name of ["host/run.lock", "temp/instance.lock", `bots/${id}/temp/instance.lock`]) await writeFile(join(root, name), "0");
  return root;
}
const probeScript = "import fcntl,sys; f=open(sys.argv[1],'rb'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)";
const probe = (path: string) => execute(python, ["-B", "-I", "-c", probeScript, path]);
async function start(args: string[]) {
  const child = spawn(args[0], args.slice(1), { stdio: "pipe" }); children.add(child);
  const closed = new Promise<void>(resolve => child.once("exit", () => { children.delete(child); resolve(); }));
  await new Promise<void>((resolve, reject) => {
    let value = "";
    child.once("error", reject); child.once("exit", () => reject(new Error("TEST holder exited before readiness")));
    child.stdout.on("data", bytes => { value += bytes.toString(); if (value.includes("ready\n")) resolve(); });
  });
  return { child, closed };
}
const holdScript = "import fcntl,sys; f=open(sys.argv[1],'rb'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB); print('ready',flush=True); sys.stdin.buffer.read(1)";

native("a live Bot lease blocks data changes after its Host is already gone, without using the lock byte as a PID", async () => {
  const root = await fixture(), lock = join(root, `bots/${id}/temp/instance.lock`);
  const holder = await start([python, "-B", "-I", "-c", holdScript, lock]);
  let changed = false;
  await expect(withMacWorkspaceStopped([root], python, async () => { changed = true; }, { waitMs: 0 })).rejects.toThrow("still running");
  expect(changed).toBe(false); expect(await readFile(lock, "utf8")).toBe("0");
  expect(holder.child.exitCode).toBeNull(); // The guard never signals this process.
  holder.child.stdin!.end(); await holder.closed;
  await withMacWorkspaceStopped([root], python, async lease => { lease.assertHeld(); expect(lease.count).toBe(3); changed = true; });
  expect(changed).toBe(true); await probe(lock);
});

native("waits for an actual worker's normal exit and holds all Host/Bot leases throughout the operation", async () => {
  const root = await fixture(), lock = join(root, `bots/${id}/temp/instance.lock`);
  const holder = await start([python, "-B", "-I", "-c", holdScript, lock]);
  const timer = setTimeout(() => holder.child.stdin!.end(), 150);
  await withMacWorkspaceStopped([root], python, async lease => {
    lease.assertHeld(); expect(lease.count).toBe(3);
    for (const name of ["host/run.lock", "temp/instance.lock", `bots/${id}/temp/instance.lock`]) await expect(probe(join(root, name))).rejects.toThrow();
  }, { waitMs: 2000 });
  clearTimeout(timer); await holder.closed; await probe(lock);
});

native("both live and prepared Host lease inodes stay locked across a directory switch", async () => {
  const root = await fixture(), prepared = await fixture();
  await withMacWorkspaceStopped([root, prepared], python, async lease => {
    expect(lease.count).toBe(6);
    await rename(join(root, "host"), join(root, "retired-host"));
    await rename(join(prepared, "host"), join(root, "host"));
    lease.assertHeld();
    await expect(probe(join(root, "host/run.lock"))).rejects.toThrow();
    await expect(probe(join(root, "retired-host/run.lock"))).rejects.toThrow();
  });
  await probe(join(root, "host/run.lock")); await probe(join(root, "retired-host/run.lock"));
});

native("callback failure and cancellation release only the owned helper, leaving a foreign lock holder alive", async () => {
  const root = await fixture();
  await expect(withMacWorkspaceStopped([root], python, async () => { throw new Error("TEST operation failure"); })).rejects.toThrow("TEST operation failure");
  await probe(join(root, "host/run.lock"));
  const holder = await start([python, "-B", "-I", "-c", holdScript, join(root, "host/run.lock")]);
  const controller = new AbortController();
  const result = withMacWorkspaceStopped([root], python, async () => { throw new Error("must not execute"); }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await expect(result).rejects.toThrow("已取消");
  expect(holder.child.exitCode).toBeNull(); holder.child.stdin!.end(); await holder.closed;
});

native("a killed parent releases the real helper's leases through pipe EOF", async () => {
  const root = await fixture();
  const module = resolve("src/main/services/macos-workspace-lease.ts");
  const code = `import {withMacWorkspaceStopped} from ${JSON.stringify(module)}; await withMacWorkspaceStopped([process.argv[1]], ${JSON.stringify(python)}, async () => { console.log('ready'); await new Promise(() => {}); });`;
  const parent = await start([process.execPath, "-e", code, root]);
  await expect(probe(join(root, "host/run.lock"))).rejects.toThrow();
  parent.child.kill("SIGKILL"); await parent.closed;
  // EOF should release promptly without signaling any helper by name/PID scan.
  await withMacWorkspaceStopped([root], python, async lease => lease.assertHeld(), { waitMs: 2000 });
});

native("cancellation during a held operation prevents a successful commit and retains leases until its cleanup finishes", async () => {
  const root = await fixture(), controller = new AbortController();
  await expect(withMacWorkspaceStopped([root], python, async lease => {
    controller.abort();
    expect(() => lease.assertHeld()).toThrow("已失效");
    // Cancellation must not unlock data underneath in-flight cleanup.
    await expect(probe(join(root, "host/run.lock"))).rejects.toThrow();
  }, { signal: controller.signal })).rejects.toThrow("已失效");
  await probe(join(root, "host/run.lock"));
});

native("linked Bot/temp/lease paths and hard-linked lock files are rejected before touching an external file", async () => {
  const root = await fixture(), outside = await fixture(), sentinel = join(outside, "sentinel");
  await writeFile(sentinel, "PRIVATE-UNRELATED");
  const lock = join(root, "host/run.lock"); await rm(lock); await symlink(sentinel, lock);
  await expect(withMacWorkspaceStopped([root], python, async () => { throw Error("must not execute"); })).rejects.toThrow("unsupported workspace lease");
  expect(await readFile(sentinel, "utf8")).toBe("PRIVATE-UNRELATED");
  await rm(lock); await link(sentinel, lock);
  await expect(withMacWorkspaceStopped([root], python, async () => {})).rejects.toThrow("unsupported workspace lease");
  await rm(lock); await writeFile(lock, "0");
  const temp = join(root, "bots", id, "temp"); await rm(temp, { recursive: true }); await symlink(outside, temp);
  await expect(withMacWorkspaceStopped([root], python, async () => {})).rejects.toThrow("unsupported workspace directory");
  expect(await readFile(sentinel, "utf8")).toBe("PRIVATE-UNRELATED");
});

native("a stopped legacy root gets no new host or temp tree; an unknown Bot directory is refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-lease-legacy-")); roots.push(root);
  await withMacWorkspaceStopped([root], python, async lease => expect(lease.count).toBe(0));
  expect(existsSync(join(root, "host"))).toBe(false); expect(existsSync(join(root, "temp"))).toBe(false);
  await mkdir(join(root, "bots", "unowned-other-project"), { recursive: true });
  await expect(withMacWorkspaceStopped([root], python, async () => {})).rejects.toThrow("Unrecognized managed Bot");
});
