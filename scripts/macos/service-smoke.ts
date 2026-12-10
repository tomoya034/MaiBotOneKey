import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { parse, stringify } from "smol-toml";
import { InitManager } from "../../src/main/services/init-manager";
import { MaiBotDeploymentManager } from "../../src/main/services/maibot-deployment-manager";
import { SourceSettingsManager } from "../../src/main/services/source-settings-manager";
import { ServiceManager } from "../../src/main/services/service-manager";
import { PtySessionManager } from "../../src/main/pty/pty-session-manager";
import { LogStore } from "../../src/main/services/log-store";
import type { RuntimePaths } from "../../src/shared/contracts";

async function main() {
  const input = JSON.parse(await readFile(process.argv[2], "utf8"));
  const paths: RuntimePaths = { ...input.paths, runtimeRoot: resolve(process.argv[3]) };
  const host = process.env.ONEKEY_SMOKE_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "::1"].includes(host)) throw new Error("Smoke host must be loopback");
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, host, resolve));
  const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve()));
  const configPath = join(paths.maibotRoot, "config/bot_config.toml");
  const config = parse(await readFile(configPath, "utf8")) as any;
  config.http = { ...config.http, host: [host], port };
  if (config.telemetry) { if ("enabled" in config.telemetry) config.telemetry.enabled = false; if ("enable" in config.telemetry) config.telemetry.enable = false; }
  await writeFile(configPath, stringify(config));
  const sources = new SourceSettingsManager(paths);
  const deployment = new MaiBotDeploymentManager(paths, sources);
  const init = new InitManager(paths); init.setDeploymentManager(deployment);
  const pty = new PtySessionManager(); const logs = new LogStore(paths);
  const services = new ServiceManager(paths, init, logs, pty, deployment.getPython());
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const ready = async () => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const state = (await services.refresh()).find(service => service.id === "maibot")!;
      if (state.status === "error") throw new Error(state.error ?? state.detail);
      if (state.status === "running" && state.health === "ready") return state;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("Core did not become ready within 120s");
  };
  try {
    await services.startAll(); const first = await ready();
    const response = await fetch(init.readMaiBotWebUiEndpointSync().url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`WebUI HTTP ${response.status}`);
    const login = await init.readMaiBotWebUiToken(); const setup = await init.getMaiBotSetupStatus();
    const marker = join(paths.maibotRoot, "data/alpha-persistence.txt"); await writeFile(marker, "retained across Core restarts 🌱");
    const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
    const modelBefore = await hash(join(paths.maibotRoot, "config/model_config.toml"));
    await services.restart("maibot"); const restarted = await ready();
    if (!first.pid || !restarted.pid || first.pid === restarted.pid || alive(first.pid)) throw new Error("Restart did not replace and reap the old Core process");
    await services.shutdownAll();
    if (alive(restarted.pid)) throw new Error("Managed Core remains alive after shutdown");
    if (await readFile(marker, "utf8") !== "retained across Core restarts 🌱" || modelBefore !== await hash(join(paths.maibotRoot, "config/model_config.toml"))) throw new Error("Data/configuration changed across restart");
    await services.start("maibot"); const reopened = await ready(); await services.shutdownAll();
    if (!reopened.pid || alive(reopened.pid)) throw new Error("Core remains after second shutdown");
    const result = { status: "passed", host, port, firstPid: first.pid, restartedPid: restarted.pid, reopenedPid: reopened.pid,
      httpStatus: response.status, loginTokenPresent: Boolean(login.token), setup, modelConfigurationPreserved: true,
      persistenceMarkerPreserved: true, noManagedCoreRemains: true, protocolSupport: services.snapshot().find(service => service.id === "napcat")?.support };
    await writeFile(join(input.root, "service-result.json"), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  } finally {
    await services.shutdownAll().catch(() => undefined); services.dispose(); pty.dispose();
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
