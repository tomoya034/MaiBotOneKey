import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { RuntimePaths } from "../../../src/shared/contracts";
import { InitManager } from "../../../src/main/services/init-manager";
import { ServiceManager } from "../../../src/main/services/service-manager";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test.skipIf(process.platform !== "darwin")("a repeated Host stop reuses the original managed PTY shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-host-stop-"));
  roots.push(root);
  const paths = {
    installRoot: root, runtimeRoot: join(root, "runtime"), defaultResourceRoot: root, maibotRoot: join(root, "Core"),
    userDataRoot: join(root, "profile"), bundledModulesRoot: join(root, "modules"),
    napcatRoot: join(root, "napcat"), snowlumaRoot: join(root, "snowluma"),
    pythonEnvRoot: join(root, "python"), logsRoot: join(root, "logs"),
  } as RuntimePaths;
  const requests: string[] = [];
  const pty = Object.assign(new EventEmitter(), {
    list: () => [],
    stop: ({ sessionId }: { sessionId: string }) => requests.push(sessionId),
    kill: () => {},
  });
  const services = new ServiceManager(paths, new InitManager(paths), { append() {}, getServiceLogPath: () => join(root, "stop.log") } as any, pty as any);
  try {
    services["states"].set("maibot", {
      status: "running", health: "ready", desired: true, managed: true, hostOnly: true, ptySessionId: "owned-host", restartAttempts: 0, healthFailures: 0,
    });
    expect((await services.stop("maibot")).status).toBe("stopping");
    expect((await services.stop("maibot")).status).toBe("stopping");
    expect(requests).toEqual(["owned-host"]);
  } finally {
    services.dispose();
  }
});
