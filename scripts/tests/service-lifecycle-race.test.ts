import { expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InitManager } from "../../src/main/services/init-manager";
import { ServiceManager } from "../../src/main/services/service-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "maibot-service-race-"));
  const paths = Object.fromEntries(["installRoot", "runtimeRoot", "pythonEnvRoot", "logsRoot", "maibotRoot", "napcatRoot", "snowlumaRoot", "userDataRoot", "bundledModulesRoot"]
    .map(key => [key, join(root, key)])) as unknown as RuntimePaths;
  let session: any = { id: "service:maibot", status: "running", pid: 123, startedAt: 1 };
  const pty = Object.assign(new EventEmitter(), { list: () => session ? [session] : [] });
  const init = new InitManager(paths, "darwin");
  const manager = new ServiceManager(paths, init,
    { append() {}, getServiceLogPath: () => join(root, "test.log") } as any, pty as any);
  const internal = manager as any;
  internal.states.set("maibot", { status: "running", health: "ready", managed: true, desired: true, ptySessionId: session.id, pid: 123 });
  internal.areReadyPortsOpen = async () => false;
  const exit = () => {
    internal.setState("maibot", { ...internal.states.get("maibot"), status: "stopping", desired: false });
    session = { ...session, status: "exited", exitCode: 0 };
    pty.emit("exit", { sessionId: session.id, exitCode: 0 });
  };
  return { manager, internal, init, paths, exit, clearSession: () => { session = undefined; }, dispose: async () => { manager.dispose(); await rm(root, { recursive: true, force: true }); } };
}

test("Host-only readiness permits first login without treating stopped Bots as healthy", async () => {
  const f = await fixture();
  let fullChecks = 0, ownershipChecks = 0, requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests++;
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("cookie")).toBeNull();
    return new Response("<!doctype html><title>Synthetic first login</title>");
  } });
  try {
    await mkdir(f.paths.maibotRoot, { recursive: true });
    await writeFile(join(f.paths.maibotRoot, ".onekey-deployment.json"), JSON.stringify({
      schema: 1, mode: "pypi", generation: "synthetic", packageVersion: "1.4.9", installedAt: 1,
      sourceUrl: "synthetic", managerApi: 2, workspace: { schema: 1, kind: "host-bots-v1", hostApi: 1,
        sdkVersion: "2.23.0", bots: [{ id: "a".repeat(32), directory: ".", desiredState: "running" }] },
    }));
    f.internal.isMacWorkspace = () => true;
    f.init.readMaiBotWebUiEndpointSync = () => ({ url: server.url.href, port: server.port, fallbackUsed: false }) as any;
    f.internal.assertMaiBotListenerOwned = async () => { ownershipChecks++; };
    f.internal.workspaceHealth = { generation: "synthetic", verify: async () => {
      fullChecks++; throw new Error("Synthetic Bot deliberately stopped");
    } };
    const state = f.internal.states.get("maibot");
    f.internal.states.set("maibot", { ...state, hostOnly: true });
    const definition = { ...f.internal.getDefinition("maibot"), readyPorts: [server.port], readyHost: "127.0.0.1" };
    const ready = () => ServiceManager.prototype["areReadyPortsOpen"].call(f.manager, definition);
    expect(await ready()).toBe(true);
    expect(fullChecks).toBe(0); expect(requests).toBe(1); expect(ownershipChecks).toBe(1);
    // An internal full start keeps its complete Bot/plugin/WS verifier.
    f.internal.states.set("maibot", { ...state, hostOnly: false });
    expect(await ready()).toBe(false);
    expect(fullChecks).toBe(1);
    // Ownership failure must prevent even an unauthenticated Dashboard probe.
    f.internal.states.set("maibot", { ...state, hostOnly: true });
    f.internal.assertMaiBotListenerOwned = async () => { throw Error("foreign listener"); };
    expect(await ready()).toBe(false); expect(requests).toBe(1);
  } finally { server.stop(true); f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("quit intent blocks both actual start entry points before any install or PTY mutation", async () => {
  const f = await fixture();
  let installs = 0;
  try {
    f.clearSession();
    f.internal.states.set("maibot", { status: "stopped", health: "unknown", managed: false, desired: false });
    f.init.ensureMaiBotPackage = async () => { installs++; throw new Error("must not install during quit"); };
    f.internal.operationLock.beginShutdown();
    await expect(f.manager.start("maibot")).rejects.toThrow("退出");
    await expect(f.manager.startAll()).rejects.toThrow("退出");
    expect(installs).toBe(0);
    expect(f.manager.snapshot().find(s => s.id === "maibot")).toMatchObject({ status: "stopped", desired: false });
    // Stopping and draining remain usable after the gate closes.
    await f.manager.stopAll();
  } finally { await f.dispose(); }
});

test("a delayed Host listing cannot replace a new PID's selected Bot", async () => {
  const f = await fixture(), pending = gate<any[]>();
  try {
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
    f.internal.hostInstances = [{ id: "new", name: "New", status: "stopped" }];
    f.internal.hostClient.status = () => pending.promise;
    const refresh = f.internal.refreshMaiBotInstances();
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), pid: 456 });
    pending.resolve([{ id: "old", name: "Old", status: "running" }]);
    await refresh;
    expect(f.internal.hostInstances.map((bot: any) => bot.id)).toEqual(["new"]);
  } finally { pending.resolve([]); await f.dispose(); }
});

test("an internal full Host start becomes selectable only after complete initial health", async () => {
  const f = await fixture();
  let ready = false, listings = 0;
  try {
    f.internal.hostCapable = true;
    f.internal.isMacWorkspace = () => true;
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.internal.areReadyPortsOpen = async () => ready;
    f.internal.hostClient.status = async () => { listings++; return [{ id: "selected", name: "Selected", status: "running" }]; };
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: false,
      health: "checking", startupHealthDeadline: Date.now() + 20_000 });
    await f.manager.refresh();
    expect(listings).toBe(0);
    expect(f.manager.snapshot().find(row => row.id === "maibot")?.maibotHost?.instance).toBeNull();
    ready = true; await f.manager.refresh();
    expect(f.manager.snapshot().find(row => row.id === "maibot")?.maibotHost?.instance?.id).toBe("selected");
    expect(listings).toBe(1);
  } finally { f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("update snapshots preserve the actual Host-only running set without changing selection or legacy behavior", async () => {
  const f = await fixture(), a = "a".repeat(32), b = "b".repeat(32);
  let requests = 0;
  try {
    f.internal.hostClient.status = async () => { requests++; return [
      { id: a, name: "Active", status: "running" }, { id: b, name: "Idle", status: "stopped" },
    ]; };
    expect(await f.manager.captureMaiBotHostRunState()).toBeUndefined(); expect(requests).toBe(0);
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
    f.internal.selectedHostBotId = b;
    expect(await f.manager.captureMaiBotHostRunState()).toEqual({ root: f.paths.maibotRoot, hostOnly: true, runningBotIds: [a] });
    expect(f.internal.selectedHostBotId).toBe(b);
    f.internal.hostClient.status = async () => [{ id: a, name: "Transition", status: "starting" }];
    await expect(f.manager.captureMaiBotHostRunState()).rejects.toThrow("稍后更新");
  } finally { await f.dispose(); }
});

test("a runtime switch during the update-intent read is rejected before taking a snapshot", async () => {
  const f = await fixture(), listing = gate<any[]>();
  try {
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
    f.internal.hostClient.status = () => listing.promise;
    const capture = f.manager.captureMaiBotHostRunState();
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), pid: 456 });
    listing.resolve([{ id: "a".repeat(32), name: "Old", status: "running" }]);
    await expect(capture).rejects.toThrow("改变");
  } finally { listing.resolve([]); await f.dispose(); }
});

test("update activation starts only the previously running Bots and leaves the selected idle Bot untouched", async () => {
  const f = await fixture(), a = "a".repeat(32), b = "b".repeat(32), starts: unknown[] = [], controls: string[] = [];
  try {
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
    f.internal.selectedHostBotId = b;
    f.manager.start = async (id, reset, mode) => { starts.push([id, reset, mode]); return f.manager.snapshot()[0]; };
    f.internal.areReadyPortsOpen = async () => true;
    f.internal.hostClient.status = async () => [{ id: a, name: "Previously active", status: "stopped" }, { id: b, name: "Idle", status: "stopped" }];
    f.internal.hostClient.control = async (action: string, id: string) => { controls.push(`${action}:${id}`); return { id, name: "Started", status: "starting" }; };
    await f.manager.startMaiBotWithRunState({ root: f.paths.maibotRoot, hostOnly: true, runningBotIds: [a] });
    expect(starts).toEqual([["maibot", true, "host"]]); expect(controls).toEqual([`start:${a}`]);
    expect(f.internal.selectedHostBotId).toBe(b);
    controls.length = 0;
    await f.manager.startMaiBotWithRunState({ root: f.paths.maibotRoot, hostOnly: true, runningBotIds: [] });
    expect(controls).toEqual([]);
    await f.manager.startMaiBotWithRunState(); expect(starts.at(-1)).toEqual(["maibot", undefined, undefined]);
  } finally { await f.dispose(); }
});

test("wrong update roots, duplicate IDs and a missing previously running Bot never start an unrelated Bot", async () => {
  const f = await fixture(), a = "a".repeat(32);
  let starts = 0, controls = 0;
  try {
    f.manager.start = async () => { starts++; return f.manager.snapshot()[0]; };
    await expect(f.manager.startMaiBotWithRunState({ root: "/independent/uv", hostOnly: true, runningBotIds: [a] })).rejects.toThrow("无效");
    await expect(f.manager.startMaiBotWithRunState({ root: f.paths.maibotRoot, hostOnly: true, runningBotIds: [a, a] })).rejects.toThrow("无效");
    expect(starts).toBe(0);
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
    f.internal.areReadyPortsOpen = async () => true;
    f.internal.hostClient.status = async () => [];
    f.internal.hostClient.control = async () => { controls++; throw Error("must not control"); };
    await expect(f.manager.startMaiBotWithRunState({ root: f.paths.maibotRoot, hostOnly: true, runningBotIds: [a] })).rejects.toThrow("不在当前工作区");
    expect(controls).toBe(0);
  } finally { await f.dispose(); }
});

test("quit during Host readiness prevents the pending update from starting a Bot", async () => {
  const f = await fixture(), ready = gate<boolean>(), entered = gate<void>(); let controls = 0;
  try {
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
    f.manager.start = async () => f.manager.snapshot()[0];
    f.internal.areReadyPortsOpen = () => { entered.resolve(); return ready.promise; };
    f.internal.hostClient.control = async () => { controls++; throw Error("must not control"); };
    const start = f.manager.startMaiBotWithRunState({ root: f.paths.maibotRoot, hostOnly: true, runningBotIds: ["a".repeat(32)] });
    await entered.promise; f.internal.operationLock.beginShutdown(); ready.resolve(true);
    await expect(start).rejects.toThrow("退出"); expect(controls).toBe(0);
  } finally { ready.resolve(true); await f.dispose(); }
});

for (const interruption of ["selection", "replacement", "quit"] as const) {
  test(`pending Bot control refuses ${interruption} before sending a command`, async () => {
    const f = await fixture(), listing = gate<any[]>(), entered = gate<void>();
    let controls = 0;
    try {
      f.internal.hostClient.detect = async () => "host";
      f.internal.hostClient.status = () => { entered.resolve(); return listing.promise; };
      f.internal.hostClient.control = async () => { controls++; return { id: "old", name: "Old", status: "running" }; };
      f.internal.areReadyPortsOpen = async () => true;
      f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), hostOnly: true });
      f.internal.selectedHostBotId = "old";
      const action = f.manager.runLauncherAction("maibot", "start", "old");
      await entered.promise;
      if (interruption === "selection") f.internal.selectedHostBotId = "new";
      if (interruption === "replacement") f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), pid: 456 });
      if (interruption === "quit") f.internal.operationLock.beginShutdown();
      listing.resolve([{ id: "old", name: "Old", status: "stopped" }]);
      await expect(action).rejects.toThrow(); expect(controls).toBe(0);
    } finally { listing.resolve([]); await f.dispose(); }
  });
}

test("capability probing cannot publish a previous runtime's result after a path reload", async () => {
  const f = await fixture(), pending = gate<"host">();
  try {
    f.internal.hostClient.detect = () => pending.promise;
    const probing = f.manager.detectMaiBotLaunchMode();
    f.paths.maibotRoot = join(f.paths.installRoot, "replacement-root");
    f.manager.reloadRuntimePaths();
    pending.resolve("host");
    expect(await probing).toBeUndefined(); expect(f.internal.hostCapable).toBe(false);
  } finally { pending.resolve("host"); await f.dispose(); }
});

test("cancelling a pending first install remains stopped when pip rejects, without a startAll error", async () => {
  const f = await fixture(), entered = gate<void>(), pending = gate<void>();
  try {
    f.paths.maibotDevMode = "pypi";
    f.clearSession();
    f.internal.states.set("maibot", { status: "stopped", health: "unknown", managed: false, desired: false });
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.init.ensureMaiBotPackage = async () => { entered.resolve(); await pending.promise; throw new Error("pip install was cancelled"); };
    const start = f.manager.startAll();
    await entered.promise;
    await f.manager.stop("maibot");
    pending.resolve();
    const services = await start;
    expect(services.find(s => s.id === "maibot")).toMatchObject({ status: "stopped", managed: false, error: undefined });
    expect(f.internal.states.get("maibot").desired).toBe(false);
  } finally { pending.resolve(); await f.dispose(); }
});

test("a first-install dependency failure still propagates when the user did not cancel", async () => {
  const f = await fixture();
  try {
    f.paths.maibotDevMode = "pypi";
    f.clearSession();
    f.internal.states.set("maibot", { status: "stopped", health: "unknown", managed: false, desired: false });
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.init.ensureMaiBotPackage = async () => { throw new Error("dependency incompatible"); };
    await expect(f.manager.startAll()).rejects.toThrow("dependency incompatible");
    expect(f.manager.snapshot().find(s => s.id === "maibot")).toMatchObject({ status: "error", error: "dependency incompatible" });
  } finally { await f.dispose(); }
});

test("a URL read pending during PTY exit cannot restore the old stopping state", async () => {
  const f = await fixture(), pending = gate<string>(), entered = gate<void>();
  try {
    f.internal.setState("maibot", { ...f.internal.states.get("maibot"), status: "stopping", desired: false });
    f.internal.resolveServiceUrl = (id: string, fallback: string) => {
      if (id !== "maibot") return Promise.resolve(fallback);
      entered.resolve(); return pending.promise;
    };
    const refresh = f.manager.refresh();
    await entered.promise;
    f.exit();
    pending.resolve("http://127.0.0.1:12345/");
    await refresh;
    expect(f.manager.snapshot().find(s => s.id === "maibot")).toMatchObject({ status: "stopped", managed: false, pid: undefined });
  } finally { await f.dispose(); }
});

test("a running health probe pending during stop cannot resurrect an exited PTY", async () => {
  const f = await fixture(), pending = gate<boolean>(), entered = gate<void>();
  try {
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.internal.areReadyPortsOpen = (definition: any) => {
      if (definition.id !== "maibot") return Promise.resolve(false);
      entered.resolve(); return pending.promise;
    };
    const refresh = f.manager.refresh();
    await entered.promise;
    f.exit();
    pending.resolve(true);
    await refresh;
    expect(f.manager.snapshot().find(s => s.id === "maibot")).toMatchObject({ status: "stopped", managed: false, pid: undefined });
    expect(f.internal.states.get("maibot").desired).toBe(false);
  } finally { await f.dispose(); }
});

test("a listening Mac Host remains checking while its Bot initializes", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), health: "checking",
      startupHealthDeadline: Date.now() + 20_000 });
    f.internal.workspaceHealth = { error: "Bot TEST 尚未健康运行" };
    await f.internal.waitUntilReady(f.internal.getDefinition("maibot"));
    expect(f.internal.states.get("maibot").health).toBe("checking");
    for (let i = 0; i < 3; i++) await f.manager.refresh();
    expect(f.internal.states.get("maibot").health).toBe("checking");
    f.internal.areReadyPortsOpen = async () => true;
    await f.manager.refresh();
    expect(f.internal.states.get("maibot")).toMatchObject({ health: "ready", startupHealthDeadline: undefined });
  } finally { f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("an expired Mac startup window reports the real health failure", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), health: "checking",
      startupHealthDeadline: Date.now() - 1 });
    f.internal.workspaceHealth = { error: "Bot TEST 启动失败（exit 1）" };
    await f.internal.waitUntilReady(f.internal.getDefinition("maibot"));
    expect(f.internal.states.get("maibot")).toMatchObject({ health: "unreachable", detail: "Bot TEST 启动失败（exit 1）" });
  } finally { f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("a ready Bot does not retain the startup grace for a later outage", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.internal.states.set("maibot", { ...f.internal.states.get("maibot"), health: "checking",
      startupHealthDeadline: Date.now() + 20_000 });
    f.internal.areReadyPortsOpen = async () => true;
    await f.internal.waitUntilReady(f.internal.getDefinition("maibot"));
    f.internal.areReadyPortsOpen = async () => false;
    for (let i = 0; i < 3; i++) await f.manager.refresh();
    expect(f.internal.states.get("maibot").health).toBe("unreachable");
  } finally { f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("a startup health reply cannot alter a replacement PTY with the same session id", async () => {
  const f = await fixture(), pending = gate<boolean>(), entered = gate<void>();
  try {
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    f.internal.areReadyPortsOpen = () => { entered.resolve(); return pending.promise; };
    const checking = f.internal.waitUntilReady(f.internal.getDefinition("maibot"));
    await entered.promise;
    const replacement = { ...f.internal.states.get("maibot"), pid: 124, startedAt: 2, health: "checking" };
    f.internal.states.set("maibot", replacement);
    pending.resolve(true);
    await checking;
    expect(f.internal.states.get("maibot")).toBe(replacement);
    expect(replacement.health).toBe("checking");
  } finally { pending.resolve(true); await f.dispose(); }
});

test("repeated Mac Host stop during App quit sends one interrupt and preserves the first stop deadline", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.workspaceStopTree = [{ pid: 123, parent: 1, identity: "synthetic owned tree", zombie: false }];
    let interrupts = 0;
    f.internal.pty.stop = () => { interrupts++; };
    await f.manager.stop("maibot");
    const deadline = f.internal.states.get("maibot").stopTimer;
    await f.manager.stop("maibot");
    expect(interrupts).toBe(1);
    expect(f.internal.states.get("maibot").stopTimer).toBe(deadline);
  } finally { f.internal.workspaceStopTree = []; f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("official Host shutdown can exit during the request without a late kill timer or terminal interrupt", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.workspaceStopTree = [{ pid: 123, identity: "synthetic owned tree" }];
    let interrupts = 0, command: string[] = [];
    f.internal.pty.stop = () => { interrupts++; };
    f.internal.pythonDependencyManager = { execute: async (args: string[]) => { command = args; f.exit(); return []; } };
    await f.manager.stop("maibot");
    expect(command).toEqual(["-I", "-m", "src.cli.tool", "host", "shutdown", "--directory", f.paths.maibotRoot]);
    expect(interrupts).toBe(0);
    expect(f.internal.states.get("maibot").status).toBe("stopped");
    expect(f.internal.states.get("maibot").stopTimer).toBeUndefined();
  } finally { f.internal.workspaceStopTree = []; f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("a pending official Host shutdown remains one request when quit asks to stop again", async () => {
  const f = await fixture(), entered = gate<void>(), reply = gate<void>();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.workspaceStopTree = [{ pid: 123, identity: "synthetic owned tree" }];
    let requests = 0;
    f.internal.pythonDependencyManager = { execute: async () => { requests++; entered.resolve(); await reply.promise; return []; } };
    f.internal.pty.stop = () => { throw Error("official shutdown should not interrupt PTY"); };
    const first = f.manager.stop("maibot"); await entered.promise;
    await f.manager.stop("maibot"); expect(requests).toBe(1);
    reply.resolve(); await first;
    expect(f.internal.states.get("maibot").stopTimer).toBeDefined();
  } finally { reply.resolve(); f.internal.workspaceStopTree = []; f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

const macTest = process.platform === "darwin" ? test : test.skip;

macTest("overlapping stops during process discovery send one request to the same child", async () => {
  const f = await fixture();
  const child = spawn("/usr/bin/python3", ["-I", "-c",
    "import sys; print('ready', flush=True); print(sum(1 for line in sys.stdin if line == 'stop\\n'), flush=True)",
  ]);
  const closed = once(child, "close");
  try {
    await once(child.stdout, "data");
    f.internal.isMacWorkspace = () => true;
    f.internal.states.get("maibot").pid = child.pid;
    f.internal.pythonDependencyManager = { execute: async () => { child.stdin.write("stop\n"); return []; } };
    await Promise.all([f.manager.stop("maibot"), f.manager.stop("maibot")]);
    expect(f.internal.workspaceStopTree.some((entry: { pid: number }) => entry.pid === child.pid)).toBe(true);
    const output = once(child.stdout, "data");
    child.stdin.end();
    expect(String((await output)[0]).trim()).toBe("1");
    expect((await closed)[0]).toBe(0);
  } finally {
    child.stdin.end();
    await closed;
    f.internal.workspaceStopTree = [];
    f.internal.isMacWorkspace = () => false;
    await f.dispose();
  }
});

test("a terminal resize during official shutdown preserves the stopped intent and deadline", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.workspaceStopTree = [{ pid: 123, identity: "synthetic owned tree" }];
    let requests = 0;
    f.internal.pythonDependencyManager = { execute: async () => { requests++; return []; } };
    await f.manager.stop("maibot");
    const state = f.internal.states.get("maibot");
    const deadline = state.stopTimer;
    expect(deadline).toBeDefined();
    // The official control channel has requested shutdown. The PTY itself is
    // still running and its resize snapshot truthfully reports that fact.
    f.internal.pty.emit("snapshot", { id: state.ptySessionId, pid: state.pid, status: "running", cols: 100, rows: 32 });
    expect(f.internal.states.get("maibot")).toMatchObject({ status: "stopping", desired: false });
    expect(f.internal.states.get("maibot").stopTimer).toBe(deadline);
    await f.manager.stop("maibot");
    expect(requests).toBe(1);
    f.exit();
    expect(f.internal.states.get("maibot").status).toBe("stopped");
  } finally { f.internal.workspaceStopTree = []; f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("a failed shutdown reply for an exited Host cannot interrupt a replacement PTY", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.workspaceStopTree = [{ pid: 123, identity: "synthetic owned tree" }];
    let interrupts = 0;
    f.internal.pty.stop = () => { interrupts++; };
    f.internal.pythonDependencyManager = { execute: async () => {
      f.exit();
      // Service PTY IDs are reused across starts. The process identity changes.
      f.internal.setState("maibot", { status: "running", health: "ready", desired: true,
        managed: true, pid: 124, startedAt: Date.now(), ptySessionId: "service:maibot" });
      throw Error("old control channel closed");
    } };
    const current = await f.manager.stop("maibot");
    expect(current).toMatchObject({ status: "running", pid: 124 });
    expect(interrupts).toBe(0);
    expect(f.internal.states.get("maibot").stopTimer).toBeUndefined();
  } finally { f.internal.workspaceStopTree = []; f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("a start during stop cannot reattach the draining PTY or revoke its deadline", async () => {
  const f = await fixture();
  try {
    f.internal.pty.stop = () => {};
    await f.manager.stop("maibot");
    const deadline = f.internal.states.get("maibot").stopTimer;
    expect(deadline).toBeDefined();
    const current = await f.manager.start("maibot");
    expect(current.status).toBe("stopping");
    expect(f.internal.states.get("maibot").desired).toBe(false);
    expect(f.internal.states.get("maibot").stopTimer).toBe(deadline);
  } finally { await f.dispose(); }
});

test("unavailable Host control falls back to the owned PTY and never repeats its interrupt", async () => {
  const f = await fixture();
  try {
    f.internal.isMacWorkspace = () => true;
    f.internal.workspaceStopTree = [{ pid: 123, identity: "synthetic owned tree" }];
    let requests = 0, interrupts = 0;
    f.internal.pythonDependencyManager = { execute: async () => { requests++; throw Error("control socket unavailable"); } };
    f.internal.pty.stop = () => { interrupts++; };
    await f.manager.stop("maibot"); await f.manager.stop("maibot");
    expect(requests).toBe(1); expect(interrupts).toBe(1);
  } finally { f.internal.workspaceStopTree = []; f.internal.isMacWorkspace = () => false; await f.dispose(); }
});

test("stopping an exited candidate cancels its queued watchdog restart before paired restore", async () => {
  const f = await fixture();
  try {
    f.clearSession();
    let starts = 0;
    f.manager.start = async () => { starts++; return f.manager.snapshot()[0]; };
    f.internal.states.set("maibot", { status: "error", health: "unknown", managed: false, desired: true });
    f.internal.scheduleRestart("maibot");
    const stopped = await f.manager.stop("maibot");
    expect(stopped).toMatchObject({ status: "stopped", managed: false, desired: false });
    expect(f.internal.states.get("maibot").restartTimer).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 2750));
    expect(starts).toBe(0);
  } finally { await f.dispose(); }
});

test("an obsolete restart callback respects a newer stopped service state", async () => {
  const f = await fixture();
  try {
    f.clearSession();
    let starts = 0;
    f.manager.start = async () => { starts++; return f.manager.snapshot()[0]; };
    f.internal.states.set("maibot", { status: "error", health: "unknown", managed: false, desired: true });
    f.internal.scheduleRestart("maibot");
    // The callback may already be queued when a lifecycle transition revokes
    // the desired state. It must consult the current state before starting.
    f.internal.states.get("maibot").desired = false;
    await new Promise(resolve => setTimeout(resolve, 2750));
    expect(starts).toBe(0);
  } finally { await f.dispose(); }
});

test("an uncancelled watchdog restart still starts the desired service", async () => {
  const f = await fixture();
  try {
    f.clearSession();
    let starts = 0;
    f.manager.start = async () => { starts++; return f.manager.snapshot()[0]; };
    f.internal.states.set("maibot", { status: "error", health: "unknown", managed: false, desired: true });
    f.internal.scheduleRestart("maibot");
    await new Promise(resolve => setTimeout(resolve, 2750));
    expect(starts).toBe(1);
  } finally { await f.dispose(); }
});

macTest("legacy Mac Core startup keeps its bounded grace without hiding a later outage", async () => {
  const f = await fixture();
  try {
    // Core1.3 deployments have no workspace marker, but still need time to bind
    // the WebUI port after a normal GUI restart. Exercise the actual start path.
    expect(f.internal.isMacWorkspace()).toBe(false);
    f.internal.resolveServiceUrl = async (_id: string, fallback: string) => fallback;
    const started = await f.manager.start("maibot");
    expect(started.health).toBe("checking");
    expect(f.internal.states.get("maibot").startupHealthDeadline).toBeGreaterThan(Date.now());
    await f.internal.waitUntilReady(f.internal.getDefinition("maibot"));
    for (let i = 0; i < 3; i++) await f.manager.refresh();
    expect(f.internal.states.get("maibot").health).toBe("checking");
    expect(f.internal.states.get("maibot").detail).toBe("正在等待 MaiBot 完成初始化");
    f.internal.states.get("maibot").startupHealthDeadline = Date.now() - 1;
    await f.manager.refresh();
    expect(f.internal.states.get("maibot").health).toBe("unreachable");
    f.internal.areReadyPortsOpen = async () => true;
    await f.manager.refresh();
    expect(f.internal.states.get("maibot")).toMatchObject({ health: "ready", startupHealthDeadline: undefined });
    f.internal.areReadyPortsOpen = async () => false;
    for (let i = 0; i < 3; i++) await f.manager.refresh();
    expect(f.internal.states.get("maibot").health).toBe("unreachable");
  } finally { await f.dispose(); }
});
