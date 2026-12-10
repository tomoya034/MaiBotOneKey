import { expect, test } from "bun:test";
import { runManagedShutdown } from "../../../src/main/services/managed-shutdown";

test("logs each shutdown phase before managed services finish", async () => {
  const events: string[] = [];
  await runManagedShutdown({
    cancelInstall: () => { events.push("cancel"); },
    finishResources: async () => { events.push("finish"); },
    stopServices: async () => { events.push("stop"); },
    log: (message) => events.push(message),
  });
  expect(events).toEqual([
    "quit phase: cancel Core install", "cancel",
    "quit phase: finish resource operations", "finish",
    "quit phase: stop managed services", "stop",
    expect.stringMatching(/^managed shutdown completed in \d+ ms$/u),
  ]);
});

test("identifies the failed phase and preserves the quit sequence's early exit", async () => {
  const events: string[] = [];
  await runManagedShutdown({
    cancelInstall: () => { events.push("cancel"); },
    finishResources: async () => { throw new Error("fixture resource error"); },
    stopServices: async () => { events.push("stop"); },
    log: (message) => events.push(message),
  });
  expect(events).toEqual([
    "quit phase: cancel Core install", "cancel",
    "quit phase: finish resource operations",
    expect.stringMatching(/^quit phase failed: finish resource operations after \d+ ms: Error: fixture resource error$/u),
  ]);
});
