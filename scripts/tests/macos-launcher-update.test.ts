import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MacLauncherUpdater, inspectMacUpdateIdentity, macUpdateCandidate } from "../../src/main/services/macos-launcher-update";
import { RuntimeOperationLock } from "../../src/main/services/runtime-operation-lock";
import { ResourceLocationManager } from "../../src/main/services/resource-location-manager";
import { GracefulQuit } from "../../src/main/graceful-quit";
import type { RuntimePaths } from "../../src/shared/contracts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const identity = { feed: "https://publisher.example.invalid/mac-arm64/RELEASES.json", version: "0.1.95" };
function manifest() { return { currentRelease: "0.1.96", releases: [{ version: "0.1.96", updateTo: {
  version: "0.1.96", name: "0.1.96", url: "https://publisher.example.invalid/MaiBot-0.1.96.zip", sha256: "a".repeat(64), size: 123,
  delta: { url: "http://unused.example.invalid/patch" },
} }] }; }
class Native extends EventEmitter {
  feed?: { url: string; serverType?: string };
  checks = 0;
  setFeedURL(feed: { url: string; serverType?: string }) { this.feed = feed; }
  checkForUpdates() { this.checks++; this.emit("update-available"); }
}
async function fixture(body: unknown = manifest()) {
  const root = await mkdtemp(join(tmpdir(), "onekey-mac-update-test-")); roots.push(root);
  const native = new Native(); let requests = 0;
  const updater = new MacLauncherUpdater({ identity: async () => identity, cacheRoot: root, native,
    fetch: (async (_url, options) => { requests++; expect(options?.redirect).toBe("error"); return new Response(JSON.stringify(body)); }) as typeof fetch });
  return { root, native, updater, requests: () => requests };
}
async function started(native: Native, checks = 1) {
  const deadline = Date.now() + 3000;
  while (native.checks < checks && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  expect(native.checks).toBe(checks);
}

test("read-only metadata checks neither configure Squirrel nor download a package", async () => {
  const f = await fixture();
  expect(await f.updater.check()).toMatchObject({ available: true, latestVersion: "0.1.96", assetSize: 123 });
  expect(f.requests()).toBe(1); expect(f.native.checks).toBe(0); expect(f.native.feed).toBeUndefined();
  expect(await readdir(f.root)).toEqual([]);
});

test("unconfigured identity cannot contact any feed or start native update", async () => {
  let called = false; const native = new Native();
  const updater = new MacLauncherUpdater({ identity: async () => undefined, native, cacheRoot: "/unused",
    fetch: (async () => { called = true; throw Error("must not fetch"); }) as typeof fetch });
  expect(await updater.check()).toBeUndefined();
  await expect(updater.download(() => {})).rejects.toThrow("没有可用");
  expect(called).toBe(false); expect(native.checks).toBe(0);
});

test("Squirrel version selection ignores equal/older entries and compares numeric components", () => {
  for (const currentRelease of ["0.1.94", "0.1.95", "0.0.99"]) {
    expect(macUpdateCandidate(identity, { currentRelease }).info.available).toBe(false);
  }
  const body = manifest(); body.currentRelease = "0.1.100"; body.releases[0].version = "0.1.100";
  body.releases[0].updateTo.version = "0.1.100";
  expect(macUpdateCandidate(identity, body).info.available).toBe(true);
  for (const currentRelease of ["v1.0.0", "1.0.0-beta", "1.0", null]) {
    expect(() => macUpdateCandidate(identity, { currentRelease })).toThrow();
  }
});

test("new candidate requires unique matching metadata, HTTPS, digest and byte size", () => {
  for (const mutate of [
    (m: any) => { delete m.releases[0].updateTo.sha256; },
    (m: any) => { m.releases[0].updateTo.size = 0; },
    (m: any) => { m.releases[0].updateTo.size = 1.5; },
    (m: any) => { m.releases[0].updateTo.url = "http://publisher.example.invalid/a.zip"; },
    (m: any) => { m.releases[0].updateTo.url = "https://private:password@publisher.example.invalid/a.zip"; },
    (m: any) => { m.releases[0].updateTo.version = "0.1.94"; },
    (m: any) => { m.releases.push(m.releases[0]); },
    (m: any) => { m.releases = []; },
  ]) { const body = manifest(); mutate(body); expect(() => macUpdateCandidate(identity, body)).toThrow(); }
});

test("bounded feed body refuses oversized metadata before native staging", async () => {
  const f = await fixture("x".repeat(1_048_577));
  await expect(f.updater.check()).rejects.toThrow("元数据过大");
  expect(f.native.checks).toBe(0);
});

test("native staging consumes a protected pinned official JSON snapshot, then removes only that snapshot", async () => {
  const body = manifest(), f = await fixture(body);
  const sentinel = join(f.root, "existing-installer.zip"); await writeFile(sentinel, "keep");
  const downloading = f.updater.download(() => { throw Error("presentation failed"); });
  await started(f.native);
  const file = fileURLToPath(f.native.feed!.url), snapshot = JSON.parse(await readFile(file, "utf8"));
  expect(f.native.feed!.serverType).toBe("json");
  expect(snapshot).toEqual({ currentRelease: "0.1.96", releases: [{ version: "0.1.96", updateTo: {
    version: "0.1.96", name: "0.1.96", url: body.releases[0].updateTo.url, sha256: "a".repeat(64), size: 123,
  } }] });
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  body.releases[0].updateTo.url = "https://publisher.example.invalid/changed.zip";
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(snapshot);
  f.native.emit("update-downloaded", {});
  expect((await downloading).available).toBe(true);
  expect(await readdir(f.root)).toEqual(["existing-installer.zip"]);
  expect(await readFile(sentinel, "utf8")).toBe("keep");
});

test("native failure releases staging and can be retried without treating failure as installed", async () => {
  const f = await fixture();
  const failed = f.updater.download(() => {}); const rejected = failed.catch(error => error as Error);
  await started(f.native); f.native.emit("error", new Error("signature mismatch"));
  expect((await rejected as Error).message).toContain("signature mismatch");
  expect(await readdir(f.root)).toEqual([]);
  const retry = f.updater.download(() => {});
  await started(f.native, 2);
  f.native.emit("update-downloaded", {}); expect((await retry).available).toBe(true);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("POSIX cleanup refusal cannot invalidate an already staged native update", async () => {
  const f = await fixture(), pending = f.updater.download(() => {}); await started(f.native);
  const directory = dirname(fileURLToPath(f.native.feed!.url));
  expect(directory.startsWith(f.root + sep)).toBe(true);
  await chmod(directory, 0o500);
  try {
    f.native.emit("update-downloaded", {});
    expect((await pending).available).toBe(true);
    expect(await readdir(f.root)).toEqual([directory.slice(f.root.length + 1)]);
  } finally { await chmod(directory, 0o700); }
});

test("a queued quit cancels the native wait and drains the real data lease before exit", async () => {
  const f = await fixture(), gate = new RuntimeOperationLock();
  const resources = new ResourceLocationManager({} as RuntimePaths, false, gate);
  const stage = resources.withDataOperation(() => {}, () => f.updater.download(() => {}));
  const rejected = stage.catch(error => error as Error); await started(f.native);
  let exited = false;
  const quit = new GracefulQuit(async () => { gate.beginShutdown(); f.updater.cancelForQuit(); await resources.finishBeforeQuit(); },
    () => { exited = true; }, error => { throw error; });
  quit.request();
  await expect(gate.serviceStart(async () => {})).rejects.toThrow("退出");
  expect((await rejected as Error).message).toContain("退出");
  await resources.finishBeforeQuit(); await Promise.resolve();
  expect(exited).toBe(true); expect(await readdir(f.root)).toEqual([]);
  expect(() => f.native.emit("error", new Error("late native error"))).not.toThrow();
});

test("quit also cancels metadata I/O before native staging starts", async () => {
  const f = await fixture(); let fetching = false;
  const updater = new MacLauncherUpdater({ identity: async () => identity, native: f.native, cacheRoot: f.root,
    fetch: ((_url: unknown, options: RequestInit) => new Promise((_resolve, reject) => {
      fetching = true; options.signal!.addEventListener("abort", () => reject(new Error("metadata aborted")), { once: true });
    })) as typeof fetch });
  const pending = updater.download(() => {}).catch(error => error as Error);
  const deadline = Date.now() + 3000;
  while (!fetching && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  expect(fetching).toBe(true); updater.cancelForQuit();
  expect((await pending as Error).message).toBe("metadata aborted");
  expect(f.native.checks).toBe(0); expect(await readdir(f.root)).toEqual([]);
});

test("quit cancellation reaches identity inspection before metadata or native work", async () => {
  const f = await fixture(); let inspecting = false;
  const updater = new MacLauncherUpdater({ native: f.native, cacheRoot: f.root,
    identity: signal => new Promise((_resolve, reject) => { inspecting = true;
      signal!.addEventListener("abort", () => reject(new Error("identity aborted")), { once: true }); }),
    fetch: (async () => { throw Error("must not fetch"); }) as typeof fetch });
  const pending = updater.download(() => {}).catch(error => error as Error);
  expect(inspecting).toBe(true); updater.cancelForQuit();
  expect((await pending as Error).message).toBe("identity aborted"); expect(f.native.checks).toBe(0);
});

test("successful staging closes the runtime gate before the exclusive lease is released", async () => {
  const f = await fixture(), gate = new RuntimeOperationLock();
  const resources = new ResourceLocationManager({} as RuntimePaths, false, gate);
  let drained = false, plainQuit = false;
  let relaunchAfterDrain: boolean | undefined;
  const quit = new GracefulQuit(async () => {
    gate.beginShutdown();
    f.updater.cancelForQuit();
    await resources.finishBeforeQuit();
    drained = true;
  },
    () => { plainQuit = true; }, error => { throw error; });
  const stage = resources.withDataOperation(() => {}, async () => {
    const update = await f.updater.download(() => {});
    quit.request(() => { relaunchAfterDrain = drained; });
    expect(relaunchAfterDrain).toBeUndefined();
    queueMicrotask(() => quit.request());
    return update;
  });
  await started(f.native);
  await expect(gate.serviceStart(async () => {})).rejects.toThrow();
  f.native.emit("update-downloaded", {}); await stage;
  await expect(gate.serviceStart(async () => {})).rejects.toThrow("退出");
  await resources.finishBeforeQuit(); await Promise.resolve();
  expect(relaunchAfterDrain).toBe(true);
  expect(plainQuit).toBe(false);
});

test.skipIf(process.platform !== "darwin")("unsigned configured App is refused before a feed can be used; unconfigured QA stays manual", async () => {
  const f = await fixture(), bundle = join(f.root, "TEST-unsigned.app"); await mkdir(join(bundle, "Contents"), { recursive: true });
  const plist = require("plist");
  const info = { CFBundleIdentifier: "org.maibot.onekey.macos.alpha", CFBundleVersion: identity.version,
    CFBundleShortVersionString: identity.version, ElectronSquirrelPreventDowngrades: true };
  const path = join(bundle, "Contents/Info.plist"); await writeFile(path, plist.build(info));
  expect(await inspectMacUpdateIdentity(bundle, identity.version)).toBeUndefined();
  await writeFile(path, plist.build({ ...info, OneKeyUpdateFeedURL: identity.feed, OneKeyUpdateMode: "signed-auto", OneKeyUpdateTeamID: "A1B2C3D4E5" }));
  await expect(inspectMacUpdateIdentity(bundle, identity.version)).rejects.toThrow();
  expect(f.requests()).toBe(0); expect(f.native.checks).toBe(0);
});
