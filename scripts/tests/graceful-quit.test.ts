import { expect, test } from "bun:test";
import { GracefulQuit } from "../../src/main/graceful-quit";
import { ResourceLocationManager } from "../../src/main/services/resource-location-manager";
import { RuntimeOperationLock } from "../../src/main/services/runtime-operation-lock";
import type { RuntimePaths } from "../../src/shared/contracts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("repeated native quit waits for cancelled data I/O and complete rollback", async () => {
  const gate = new RuntimeOperationLock();
  const resources = new ResourceLocationManager({} as RuntimePaths, false, gate);
  const io = deferred(), rollback = deferred(), exited = deferred();
  let restored = false, cancelled = 0, nativeQuits = 0;
  const transaction = resources.withDataOperation(() => {}, async () => {
    try { await io.promise; throw new Error("cancelled test import"); }
    finally { await rollback.promise; restored = true; }
  });
  const rejected = transaction.catch(error => error as Error);
  const quit = new GracefulQuit(async () => {
    gate.beginShutdown();
    cancelled++;
    io.resolve();
    await resources.finishBeforeQuit();
  }, () => { nativeQuits++; exited.resolve(); }, error => { throw error; });
  let prevented = 0;
  const event = { preventDefault() { prevented++; } };
  expect(quit.beforeQuit(event)).toBe(false);
  expect(quit.requested).toBe(true);
  quit.request(); // menu/IPC while the original native quit is unwinding
  expect(quit.beforeQuit(event)).toBe(false);
  await Promise.resolve();
  expect(quit.beforeQuit(event)).toBe(false);
  expect(prevented).toBe(3);
  expect(cancelled).toBe(1);
  expect(nativeQuits).toBe(0);
  expect(restored).toBe(false);
  rollback.resolve();
  expect((await rejected).message).toBe("cancelled test import");
  await exited.promise;
  expect(restored).toBe(true);
  expect(nativeQuits).toBe(1);
  expect(quit.beforeQuit(event)).toBe(true);
  quit.request();
  expect(nativeQuits).toBe(1);
});

test("quit rejects a late service start, shared install and new data/deployment owner", async () => {
  const gate = new RuntimeOperationLock();
  const resources = new ResourceLocationManager({} as RuntimePaths, false, gate);
  const cleanup = deferred(), exited = deferred();
  let mutations = 0;
  const quit = new GracefulQuit(async () => {
    gate.beginShutdown();
    await cleanup.promise;
  }, exited.resolve, error => { throw error; });
  quit.request();
  // No microtask between the quit request and these incoming operations.
  expect(() => gate.assertCanStart()).toThrow("退出");
  await expect(gate.serviceStart(async () => { mutations++; })).rejects.toThrow("退出");
  await expect(resources.withRuntimeActivity(async () => { mutations++; })).rejects.toThrow("退出");
  await expect(resources.withDataOperation(() => {}, async () => { mutations++; })).rejects.toThrow("退出");
  await expect(resources.withDeploymentOperation(async () => { mutations++; })).rejects.toThrow("退出");
  await resources.finishBeforeQuit(); // closed and idle is still drainable
  expect(mutations).toBe(0);
  cleanup.resolve();
  await exited.promise;
});

test("an in-flight exclusive owner can still finish nested rollback after shutdown begins", async () => {
  const gate = new RuntimeOperationLock();
  const entered = deferred(), release = deferred();
  let restored = false, idle = false;
  const transaction = gate.exclusive("test transaction", () => {}, async () => {
    entered.resolve();
    await release.promise;
    await gate.exclusive("rollback", () => {}, async () => { restored = true; });
    throw new Error("original transaction failure");
  });
  const rejected = transaction.catch(error => error as Error);
  await entered.promise;
  gate.beginShutdown();
  gate.beginShutdown(); // repeated quit intent is harmless
  const draining = gate.waitForIdle().then(() => { idle = true; });
  await expect(gate.exclusive("unrelated import", () => {}, async () => {})).rejects.toThrow("退出");
  expect(idle).toBe(false);
  release.resolve();
  expect((await rejected).message).toBe("original transaction failure");
  await draining;
  expect(restored).toBe(true);
  expect(idle).toBe(true);
  await expect(gate.serviceStart(async () => {})).rejects.toThrow("退出");
});

test("a cleanup failure is reported once and retains the existing final quit fallback", async () => {
  const exited = deferred();
  const failure = new Error("test shutdown failure");
  const errors: unknown[] = [];
  let nativeQuits = 0;
  let updateRelaunches = 0;
  const quit = new GracefulQuit(async () => { throw failure; }, () => {
    nativeQuits++; exited.resolve();
  }, error => { errors.push(error); });
  quit.request(() => { updateRelaunches++; });
  let prevented = false;
  expect(quit.beforeQuit({ preventDefault() { prevented = true; } })).toBe(false);
  expect(prevented).toBe(true);
  await exited.promise;
  expect(errors).toEqual([failure]);
  expect(nativeQuits).toBe(1);
  expect(updateRelaunches).toBe(0);
  expect(quit.beforeQuit({ preventDefault() { throw new Error("should allow final quit"); } })).toBe(true);
});
