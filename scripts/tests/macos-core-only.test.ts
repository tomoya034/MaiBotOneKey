import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceManager } from "../../src/main/services/service-manager";
import { LogStore } from "../../src/main/services/log-store";
import { PtySessionManager } from "../../src/main/pty/pty-session-manager";
import { InitManager } from "../../src/main/services/init-manager";
import type { RuntimePaths, ServiceId } from "../../src/shared/contracts";
import { LauncherAutoStart } from "../../src/main/services/launcher-startup";
import { ResourceLocationManager } from "../../src/main/services/resource-location-manager";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-core-only-")); roots.push(root);
  const paths = { installRoot: root, runtimeRoot: join(root, "runtime"), maibotRoot: join(root, "MaiBot"),
    napcatRoot: join(root, "absent-napcat"), snowlumaRoot: join(root, "absent-snowluma"),
    bundledModulesRoot: join(root, "absent-templates"), userDataRoot: join(root, "settings"), logsRoot: join(root, "logs") } as RuntimePaths;
  await mkdir(join(paths.runtimeRoot, "python", "bin"), { recursive: true });
  await writeFile(join(paths.runtimeRoot, "python", "bin", "python3"), "fixture, never executed");
  await mkdir(join(paths.maibotRoot, "config"), { recursive: true });
  return { paths, manager: new InitManager(paths) };
}

test("Core readiness ignores absent optional protocol payload on macOS", async () => {
  const { manager } = await fixture();
  const state = await manager.getState({ refreshDependencies: false });
  expect(state.coreReady).toBe(true);
  expect(state.isReady).toBe(process.platform === "darwin");
  if (process.platform === "darwin") {
    expect(state.checks.some(check => check.id.startsWith("napcat"))).toBe(false);
    expect(state.optionalComponents?.every(item => item.status === "unsupported")).toBe(true);
    await expect(manager.ensureServiceReady("napcat")).rejects.toThrow("unsupported");
  }
});

test("repair uses the same required-component policy as readiness", async () => {
  const { manager } = await fixture(); const calls: ServiceId[] = [];
  manager.ensureServiceReady = async id => { calls.push(id); return []; };
  await manager.ensureModulesReady();
  expect(calls).toEqual(process.platform === "darwin" ? ["maibot"] : ["maibot", "napcat"]);
});

test("modern HTTP host arrays, wildcard, IPv6 and legacy WebUI use active instance settings", async () => {
  const { paths, manager } = await fixture();
  for (const [toml, url] of [
    ['[http]\nhost=["0.0.0.0"]\nport=18123', 'http://127.0.0.1:18123'],
    ['[http]\nhost=["::1"]\nport=18124', 'http://[::1]:18124'],
    ['[http]\nhost=["0.0.0.0","127.0.0.1"]\nport=18125', 'http://127.0.0.1:18125'],
    ['[webui]\nhost="127.0.0.1"\nport=18126', 'http://127.0.0.1:18126'],
    ['[http]\nhost=["::"]\nport=18127\n[webui]\nport=19999', 'http://127.0.0.1:18127'],
  ]) {
    await writeFile(join(paths.maibotRoot, "config", "bot_config.toml"), toml);
    expect(manager.readMaiBotWebUiEndpointSync().url).toBe(url);
  }
});

test("Core-only auto-start does not wait for QQ credentials", async () => {
  let started = 0;
  const controller = new LauncherAutoStart(true, async () => { started++; }, error => { throw error; });
  controller.consider({ serviceStartupSettings: { autoStartServices: true }, services: [],
    initState: { coreOnly: true, isReady: true, messagePlatformConfigured: false }, runtimeOperation: undefined } as any);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(started).toBe(1);
});

test("component selection rejects directories anywhere inside the app bundle", async () => {
  const { paths } = await fixture();
  paths.appBundleRoot = join(paths.installRoot, "Launcher.app");
  paths.resourceRoot = paths.defaultResourceRoot = paths.installRoot;
  paths.defaultMaibotRoot = paths.maibotRoot; paths.defaultNapcatRoot = paths.napcatRoot; paths.defaultSnowlumaRoot = paths.snowlumaRoot;
  const target = join(paths.appBundleRoot, "Contents/Resources/instance"); await mkdir(target, { recursive: true });
  await writeFile(join(target, "bot.py"), "# fixture");
  const resources = new ResourceLocationManager(paths, true);
  await expect(resources.inspectPath("maibot", target, "existing")).rejects.toThrow("App bundle");
  resources.release();
});


test("Mac runtime failures do not direct clean users to global Python or Windows Git", async () => {
  const { paths } = await fixture();
  await rm(join(paths.runtimeRoot, "python", "bin", "python3"));
  const checks = await new InitManager(paths, "darwin").refreshDependencyChecks();
  const python = checks.find(check => check.id === "python-dependencies")!;
  expect(python.status).toBe("error");
  expect(python.detail).toContain("内置运行时");
  expect(python.actionUrl).toBeUndefined();
  const git = checks.find(check => check.id === "git-runtime")!;
  expect(git.status).toBe("warning");
  expect(git.detail).toContain("不需要 Git");
  expect(git.actionUrl).toBeUndefined();
});


test("Core-only cleanup refuses to restore or delete an existing QQ integration", async () => {
  const { paths } = await fixture();
  const qqApp = join(paths.installRoot, "Existing QQ.app");
  const qqPackage = join(qqApp, "Contents/Resources/app/package.json");
  const container = join(paths.installRoot, "existing-qq-container");
  const loader = join(container, "Documents/loadNapCat.js");
  const data = join(container, "Documents/napcat/existing-data.txt");
  await mkdir(join(qqApp, "Contents/Resources/app"), { recursive: true });
  await mkdir(join(container, "Documents/napcat"), { recursive: true });
  await writeFile(qqPackage, '{"main":"loadNapCat.js"}');
  await writeFile(`${qqPackage}.maibot-onekey.bak`, '{"main":"original.js"}');
  await writeFile(loader, "existing loader"); await writeFile(data, "existing data");
  const previous = [process.env.NAPCAT_QQ_APP, process.env.NAPCAT_QQ_CONTAINER];
  process.env.NAPCAT_QQ_APP = qqApp; process.env.NAPCAT_QQ_CONTAINER = container;
  try {
    await expect(new InitManager(paths, "darwin").cleanupMacNapCatQqIntegration()).rejects.toThrow("unsupported");
    expect(await readFile(qqPackage, "utf8")).toBe('{"main":"loadNapCat.js"}');
    expect(await readFile(loader, "utf8")).toBe("existing loader");
    expect(await readFile(data, "utf8")).toBe("existing data");
  } finally {
    for (const [key, value] of [["NAPCAT_QQ_APP", previous[0]], ["NAPCAT_QQ_CONTAINER", previous[1]]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
});


test("Mac external-terminal requests fail explicitly and cannot hide the embedded terminal", async () => {
  const { paths } = await fixture();
  await mkdir(paths.userDataRoot, { recursive: true });
  const file = join(paths.userDataRoot, "terminal-settings.json");
  await writeFile(file, JSON.stringify({ version: 1, useEmbeddedTerminal: false, fontSize: 14 }));
  const pty = new PtySessionManager();
  const services = new ServiceManager(paths, new InitManager(paths, "darwin"), new LogStore(paths), pty);
  try {
    expect(services.getTerminalSettings()).toEqual({ useEmbeddedTerminal: true, fontSize: 14 });
    await expect(services.saveTerminalSettings({ useEmbeddedTerminal: false, fontSize: 14 })).rejects.toThrow("unsupported");
    expect(JSON.parse(await readFile(file, "utf8")).useEmbeddedTerminal).toBe(false);
    expect(await services.saveTerminalSettings({ useEmbeddedTerminal: true, fontSize: 15 })).toEqual({ useEmbeddedTerminal: true, fontSize: 15 });
  } finally { services.dispose(); pty.dispose(); }
});
