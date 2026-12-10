import { expect, test } from "bun:test";
import { ResourceLocationManager } from "../../src/main/services/resource-location-manager";
import { RuntimeOperationLock } from "../../src/main/services/runtime-operation-lock";
import type { RuntimePaths } from "../../src/shared/contracts";

test("quit waits for all initial-install runtime activities and their cancellation cleanup", async () => {
  const gate = new RuntimeOperationLock();
  const manager = new ResourceLocationManager({} as RuntimePaths, false, gate);
  let finish!: () => void, releaseJournal!: () => void;
  const download = new Promise<void>(resolve => { finish = resolve; });
  const journal = new Promise<void>(resolve => { releaseJournal = resolve; });
  let journalClosed = false;
  const install = manager.withRuntimeActivity(async () => {
    try { await download; throw new Error("install cancelled"); }
    finally { await journal; journalClosed = true; }
  });
  // Attach rejection handling before releasing the cancellation.
  const cancelled = install.catch(error => error as Error);
  let otherFinish!: () => void;
  const other = manager.withRuntimeActivity(() => new Promise<void>(resolve => { otherFinish = resolve; }));
  let quit = false;
  const quitting = manager.finishBeforeQuit().then(() => { quit = true; });
  await Promise.resolve();
  expect(quit).toBe(false);
  finish();
  await Promise.resolve();
  expect(quit).toBe(false);
  releaseJournal();
  expect((await cancelled).message).toBe("install cancelled");
  expect(journalClosed).toBe(true);
  expect(quit).toBe(false);
  otherFinish();
  await other;
  await quitting;
  expect(quit).toBe(true);
  await manager.finishBeforeQuit();
});

test("backup holds the existing gate until I/O and rollback finish, blocking service/deployment races", async () => {
  const gate = new RuntimeOperationLock();
  const manager = new ResourceLocationManager({} as RuntimePaths, false, gate);
  let finish!: () => void; const io = new Promise<void>(resolve => { finish = resolve; });
  let rolledBack = false;
  const backup = manager.withDataOperation(() => {}, async () => {
    try { await io; throw new Error("injected I/O failure"); }
    finally { await new Promise(resolve => setTimeout(resolve, 5)); rolledBack = true; }
  });
  await expect(gate.serviceStart(async () => {})).rejects.toThrow();
  await expect(manager.withDeploymentOperation(async () => {})).rejects.toThrow();
  let idle = false; const waiting = gate.waitForIdle().then(() => { idle = true; });
  expect(idle).toBe(false); finish();
  await expect(backup).rejects.toThrow("injected I/O failure"); await waiting;
  expect(rolledBack).toBe(true); expect(idle).toBe(true); expect(gate.label).toBeNull();
  expect(await gate.serviceStart(async () => "started")).toBe("started");
});

test("a service starting or becoming active while a picker is open prevents subsequent backup I/O", async () => {
  const gate = new RuntimeOperationLock();
  const manager = new ResourceLocationManager({} as RuntimePaths, false, gate);
  let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
  const starting = gate.serviceStart(() => pending);
  let writes = 0;
  await expect(manager.withDataOperation(() => {}, async () => { writes++; })).rejects.toThrow();
  release(); await starting;
  await expect(manager.withDataOperation(() => { throw new Error("Core is now active"); }, async () => { writes++; })).rejects.toThrow("Core is now active");
  expect(writes).toBe(0); expect(gate.label).toBeNull();
});
