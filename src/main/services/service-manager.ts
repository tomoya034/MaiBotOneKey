import { RuntimeOperationLock } from "./runtime-operation-lock";
import { componentPolicy, requireLocalProtocol, UnsupportedPlatformFeatureError } from "./component-policy";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { delimiter, dirname, join } from "node:path";
import { activePythonEnvironmentRoot, isMaiBotPackageMode, readMaiBotDeployment } from "./maibot-deployment-state";
import { assertCorePortsAvailable } from "./core-listener-ports";
import { MaiBotHostCommand } from "./maibot-host-command";
import type {
  MaiBotInstanceStatus,
  PtyDataEvent,
  PtyErrorEvent,
  PtyExitEvent,
  PtySessionSnapshot,
  RuntimePaths,
  ServiceCommandConfig,
  ServiceCommandUpdate,
  ServiceDescriptor,
  ServiceHealth,
  ServiceId,
  ServiceStartupSettings,
  ServiceStatus,
  TerminalMode,
  TerminalSettings,
} from "../../shared/contracts";
import type { PtySessionManager } from "../pty/pty-session-manager";
import { InitManager } from "./init-manager";
import { LogStore } from "./log-store";
import { PythonDependencyManager } from "./python-dependency-manager";
import { SnowLumaWebuiAuth } from "./snowluma-webui-auth";
import { defaultServiceStartupSettings, isLocalDashboardDevLaunch } from "./service-startup-defaults";
import { prepareSnowLumaEntry } from "./snowluma-auto-inject";
import { version as launcherVersion } from "../../../package.json";
import { mergeProcessEnvironment } from "../process-environment";
import { workspaceDeployment } from "./macos-runtime-layout";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";
import { macOwnedProcessTree, waitMacOwnedProcessesStopped, assertMacManagedListener, type MacOwnedProcess } from "./macos-process-identity";
import { readActiveWorkspaceBots } from "./macos-workspace-layout";
import { assertWorkspaceDashboardAvailable, createLiveWorkspaceVerifier } from "./macos-live-workspace-health";
import { hasManagedArchiveBoundary } from "../security-policy";

interface ServiceDefinition {
  readyHost?: string;
  id: ServiceId;
  name: string;
  port: number;
  ports: number[];
  url: string;
  detail?: string;
  cwd: string;
  defaultRequiredPaths: string[];
  conflictPorts: number[];
  readyPorts: number[];
  buildDefaultCommand?: () => Promise<string[]>;
  buildDefaultCommandLine: () => Promise<string>;
  displayDefaultCommandLine?: () => Promise<string>;
}

interface ResolvedServiceCommand {
  cwd: string;
  command?: string[];
  commandLine: string;
  requiredPaths: string[];
  customized: boolean;
}

interface ServiceState {
  status: ServiceStatus;
  health: ServiceHealth;
  managed: boolean;
  pid?: number;
  terminalMode?: TerminalMode;
  detail?: string;
  error?: string;
  desired?: boolean;
  restartAttempts?: number;
  command?: string[];
  cwd?: string;
  dynamicUrl?: string;
  startedAt?: number;
  stoppedAt?: number;
  ptySessionId?: string;
  stopTimer?: NodeJS.Timeout;
  restartTimer?: NodeJS.Timeout;
  healthFailures?: number;
  startupHealthDeadline?: number;
  hostOnly?: boolean;
  /** Full update/recovery starts must pass complete health before the UI may
   * independently control Bots. Candidate acceptance always verifies itself. */
  hostUiReady?: boolean;
}

interface StoredServiceCommand {
  cwd?: string;
  commandLine?: string;
}

/** In-memory update intent, not a persisted Core/catalog format. */
export interface MaiBotHostRunState {
  root: string;
  hostOnly: true;
  runningBotIds: readonly string[];
}

interface StoredCommandFile {
  version: 1;
  services: Partial<Record<ServiceId, StoredServiceCommand>>;
}

interface StoredTerminalSettingsFile {
  version: 1;
  useEmbeddedTerminal?: boolean;
  fontSize?: number;
}

interface StoredServiceStartupSettingsFile {
  version: 1;
  useLocalDashboard?: boolean;
  autoStartServices?: boolean;
}

const STOP_FORCE_AFTER_MS = 10_000;
const WATCHDOG_INTERVAL_MS = 5_000;
const STARTUP_HEALTH_TIMEOUT_MS = 20_000;
const MAX_RESTART_ATTEMPTS = 3;
const RESTART_DELAY_MS = 2_500;
const LOCAL_DASHBOARD_ENV_NAME = "MAIBOT_WEBUI_USE_LOCAL_DASHBOARD";
const COMMAND_CONFIG_FILE = "service-commands.json";
const TERMINAL_SETTINGS_FILE = "terminal-settings.json";
const SERVICE_STARTUP_SETTINGS_FILE = "service-startup-settings.json";
const SERVICE_IDS: ServiceId[] = ["maibot", "napcat"];
const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  useEmbeddedTerminal: true,
  fontSize: 12,
};
const MIN_TERMINAL_FONT_SIZE = 10;
const MAX_TERMINAL_FONT_SIZE = 22;

function quoteCommandPart(value: string): string {
  const normalized = normalizePathLikeValue(value);
  if (!/[ \t&()^|<>"]/u.test(normalized)) {
    return normalized;
  }

  return `"${normalized.replace(/"/g, '\\"')}"`;
}

function normalizePathLikeValue(value: string): string {
  let normalized = value.trim();
  normalized = normalized.replace(/^\\(["'])/u, "$1").replace(/\\(["'])$/u, "$1");

  const first = normalized[0];
  const last = normalized[normalized.length - 1];
  if ((first === `"` && last === `"`) || (first === `'` && last === `'`)) {
    normalized = normalized.slice(1, -1).trim();
  }

  return normalized;
}

function normalizeCommandLine(value: string): string {
  return value
    .trim()
    .replace(/(^|\s)\\(["'])/gu, "$1$2")
    .replace(/\\(["'])(?=\s|$)/gu, "$1");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replaceAllPathVariants(value: string, search: string, replacement: string): string {
  const flags = process.platform === "win32" ? "giu" : "gu";
  const variants = new Set([
    search,
    search.replace(/\\/gu, "/"),
    search.replace(/\//gu, "\\"),
  ]);

  let nextValue = value;
  for (const variant of variants) {
    if (!variant) {
      continue;
    }

    nextValue = nextValue.replace(new RegExp(escapeRegExp(variant), flags), replacement);
  }

  return nextValue;
}

function relocateBundledModuleReferences(value: string, paths: RuntimePaths): string {
  return [
    [join(paths.bundledModulesRoot, "MaiBot"), paths.maibotRoot],
    [join(paths.bundledModulesRoot, "napcat"), paths.napcatRoot],
    [join(paths.bundledModulesRoot, "SnowLuma"), paths.snowlumaRoot],
  ].reduce((nextValue, [search, replacement]) => replaceAllPathVariants(nextValue, search, replacement), value);
}

function extractLeadingExecutablePath(commandLine: string): string | undefined {
  const trimmed = commandLine.trim();
  if (!trimmed) {
    return undefined;
  }

  const quoted = trimmed.match(/^"([^"]+)"/u) ?? trimmed.match(/^'([^']+)'/u);
  const candidate = quoted?.[1] ?? trimmed.split(/\s+/u)[0];
  if (!candidate) {
    return undefined;
  }

  const looksLikePath =
    /^[a-zA-Z]:[\\/]/u.test(candidate) ||
    /^\\\\/u.test(candidate) ||
    candidate.includes("/") ||
    candidate.includes("\\");
  return looksLikePath ? candidate : undefined;
}

function serviceSessionId(serviceId: ServiceId): string {
  return `service:${serviceId}`;
}

function serviceIdFromSession(sessionId: string): ServiceId | undefined {
  const id = sessionId.replace(/^service:/u, "");
  return SERVICE_IDS.includes(id as ServiceId) ? (id as ServiceId) : undefined;
}

function isLivePtyStatus(status: PtySessionSnapshot["status"]): boolean {
  return status === "starting" || status === "running" || status === "stopping";
}

function createServiceEnv(extraEnv: Record<string, string> | undefined): NodeJS.ProcessEnv {
  return mergeProcessEnvironment(process.env, extraEnv);
}

function createServiceSpecificEnv(
  serviceId: ServiceId,
  startupSettings: ServiceStartupSettings,
): Record<string, string> {
  if (serviceId !== "maibot") return {};
  return {
    MAIBOT_ONEKEY: "1",
    MAIBOT_ONEKEY_VERSION: launcherVersion,
    ...(startupSettings.useLocalDashboard ? { [LOCAL_DASHBOARD_ENV_NAME]: "1" } : {}),
  };
}

function killWindowsProcessTree(pid: number, force: boolean): Promise<void> {
  const args = force ? ["/F", "/T", "/PID", String(pid)] : ["/T", "/PID", String(pid)];
  return new Promise((resolve, reject) => {
    const child = spawn("taskkill", args, {
      windowsHide: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`taskkill exited with code ${code ?? "unknown"}`));
    });
  });
}

function probePort(port: number, host = "127.0.0.1", timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (result: boolean): void => {
      if (settled) {
        return;
      }

      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

async function waitForPort(port: number, timeoutMs = 18_000, host = "127.0.0.1"): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await probePort(port, host)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

class ServiceCommandStore {
  private readonly protocolStore?: ServiceCommandStore;
  private readonly path: string;
  private cache: StoredCommandFile | null = null;

  constructor(private readonly paths: RuntimePaths, overridePath?: string) {
    this.path = overridePath ?? join(paths.userDataRoot, COMMAND_CONFIG_FILE);
    if (!overridePath && paths.protocolSettingsRoot && paths.protocolSettingsRoot !== paths.userDataRoot) this.protocolStore = new ServiceCommandStore(paths, join(paths.protocolSettingsRoot, COMMAND_CONFIG_FILE));
  }

  async get(serviceId: ServiceId): Promise<StoredServiceCommand | undefined> {
    if (serviceId === "napcat" && this.protocolStore) return this.protocolStore.get(serviceId);
    const command = (await this.read()).services[serviceId];
    if (!command) {
      return undefined;
    }

    return {
      commandLine: command.commandLine
        ? relocateBundledModuleReferences(normalizeCommandLine(command.commandLine), this.paths)
        : undefined,
    };
  }

  async set(serviceId: ServiceId, command: StoredServiceCommand): Promise<void> {
    if (serviceId === "napcat" && this.protocolStore) return this.protocolStore.set(serviceId, command);
    const file = await this.read();
    file.services[serviceId] = {
      commandLine: command.commandLine
        ? relocateBundledModuleReferences(normalizeCommandLine(command.commandLine), this.paths) || undefined
        : undefined,
    };
    await this.write(file);
  }

  async reset(serviceId: ServiceId): Promise<void> {
    if (serviceId === "napcat" && this.protocolStore) return this.protocolStore.reset(serviceId);
    const file = await this.read();
    delete file.services[serviceId];
    await this.write(file);
  }

  private async read(): Promise<StoredCommandFile> {
    if (this.cache) {
      return this.cache;
    }

    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as StoredCommandFile;
      this.cache = {
        version: 1,
        services: raw.services ?? {},
      };
    } catch {
      this.cache = { version: 1, services: {} };
    }

    return this.cache;
  }

  private async write(file: StoredCommandFile): Promise<void> {
    this.cache = file;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  }
}

class TerminalSettingsStore {
  private readonly path: string;
  private cache: TerminalSettings;

  constructor(paths: RuntimePaths) {
    this.path = join(paths.userDataRoot, TERMINAL_SETTINGS_FILE);
    this.cache = this.read();
  }

  get(): TerminalSettings {
    return { ...this.cache };
  }

  async set(settings: TerminalSettings): Promise<TerminalSettings> {
    this.cache = {
      useEmbeddedTerminal: settings.useEmbeddedTerminal !== false,
      fontSize: normalizeTerminalFontSize(settings.fontSize),
    };
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(
      this.path,
      `${JSON.stringify({ version: 1, ...this.cache } satisfies StoredTerminalSettingsFile, null, 2)}\n`,
      "utf8",
    );
    return this.get();
  }

  private read(): TerminalSettings {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as StoredTerminalSettingsFile;
      return {
        useEmbeddedTerminal: raw.useEmbeddedTerminal !== false,
        fontSize: normalizeTerminalFontSize(raw.fontSize),
      };
    } catch {
      return { ...DEFAULT_TERMINAL_SETTINGS };
    }
  }
}

class ServiceStartupSettingsStore {
  private readonly path: string;
  private cache: ServiceStartupSettings;

  constructor(paths: RuntimePaths) {
    this.path = join(paths.userDataRoot, SERVICE_STARTUP_SETTINGS_FILE);
    this.cache = this.read();
  }

  get(): ServiceStartupSettings {
    return { ...this.cache };
  }

  async set(settings: ServiceStartupSettings): Promise<ServiceStartupSettings> {
    this.cache = {
      useLocalDashboard: settings.useLocalDashboard === true,
      autoStartServices: settings.autoStartServices === true,
    };
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(
      this.path,
      `${JSON.stringify({ version: 1, ...this.cache } satisfies StoredServiceStartupSettingsFile, null, 2)}\n`,
      "utf8",
    );
    return this.get();
  }

  private read(): ServiceStartupSettings {
    // Development entry points explicitly choose the initial Dashboard source.
    const forceDashboard = isLocalDashboardDevLaunch() || process.env.MAIBOT_ONEKEY_DEV_LOCAL_DASHBOARD === "0";
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as StoredServiceStartupSettingsFile;
      return {
        useLocalDashboard: forceDashboard ? defaultServiceStartupSettings().useLocalDashboard
          : raw.useLocalDashboard ?? defaultServiceStartupSettings().useLocalDashboard,
        autoStartServices: raw.autoStartServices === true,
      };
    } catch {
      return defaultServiceStartupSettings();
    }
  }
}

function normalizeTerminalFontSize(value: unknown): number {
  const fontSize = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(fontSize)) {
    return DEFAULT_TERMINAL_SETTINGS.fontSize;
  }
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(fontSize)));
}

export class ServiceManager extends EventEmitter {
  private readonly hostClient: MaiBotHostCommand;
  private hostCapable = false;
  private hostRuntimeRevision = 0;
  private hostStart?: Promise<ServiceDescriptor>;
  private hostStatusRequest?: Promise<void>;
  private hostStatusError?: string;
  private hostInstances: MaiBotInstanceStatus[] = [];
  private selectedHostBotId?: string | null;
  private hostActionPending = false;
  private readonly states = new Map<ServiceId, ServiceState>();
  private definitions: ServiceDefinition[];
  private readonly watchdogTimer: NodeJS.Timeout;
  private readonly commandStore: ServiceCommandStore;
  private readonly terminalSettingsStore: TerminalSettingsStore;
  private readonly startupSettingsStore: ServiceStartupSettingsStore;
  private readonly externalProcesses = new Map<ServiceId, ChildProcess>();
  private readonly logLineBuffers = new Map<ServiceId, string>();
  private snowLumaWebuiAuth: SnowLumaWebuiAuth;
  private snowLumaPasswordSaveInProgress = false;
  private workspaceStopTree: MacOwnedProcess[] = [];
  private workspaceHealth?: { generation:string; verify:(version:string)=>Promise<void>; error?:string };

  private isMacWorkspace(): boolean { return process.platform === "darwin" && workspaceDeployment(readMaiBotDeployment(this.paths.maibotRoot)); }
  async assertMaiBotListenerOwned(): Promise<void> {
    const state=this.getState("maibot"),endpoint=this.initManager.readMaiBotWebUiEndpointSync();
    if(!state.managed||!state.pid||endpoint.fallbackUsed)throw new Error("受控宿主尚未在有效地址监听，未传送登入资料");
    await assertMacManagedListener(state.pid,endpoint.port,state.startedAt);
  }
  private async finishWorkspaceStop():Promise<void> {
    if(!this.isMacWorkspace()&&!this.workspaceStopTree.length)return;
    const python=this.pythonDependencyManager?.getPythonPath();
    if(!python)throw new Error("缺少验证Host／Bot停止所需的Python");
    await withMacWorkspaceStopped([this.paths.maibotRoot],python,async lease=>{lease.assertHeld();await waitMacOwnedProcessesStopped(this.workspaceStopTree);});
    this.workspaceStopTree=[];this.workspaceHealth=undefined;
  }

  constructor(
    private readonly paths: RuntimePaths,
    private readonly initManager: InitManager,
    private readonly logs: LogStore,
    private readonly pty: PtySessionManager,
    private readonly pythonDependencyManager?: PythonDependencyManager,
    private readonly operationLock = new RuntimeOperationLock(),
  ) {
    super();
    this.hostClient = new MaiBotHostCommand(paths, () => this.maiBotPythonPath());
    this.snowLumaWebuiAuth = new SnowLumaWebuiAuth(paths.snowlumaRoot, paths.protocolSettingsRoot ?? paths.userDataRoot);
    this.commandStore = new ServiceCommandStore(paths);
    this.terminalSettingsStore = new TerminalSettingsStore(paths);
    this.startupSettingsStore = new ServiceStartupSettingsStore(paths);
    this.definitions = this.createDefinitions();
    for (const definition of this.definitions) {
      this.states.set(definition.id, {
        status: "stopped",
        health: "unknown",
        managed: false,
        desired: false,
        restartAttempts: 0,
        healthFailures: 0,
        detail: definition.detail ?? "\u7b49\u5f85\u542f\u52a8",
      });
    }

    this.pty.on("data", (event) => this.handlePtyData(event));
    this.pty.on("exit", (event) => this.handlePtyExit(event));
    this.pty.on("error", (event) => this.handlePtyError(event));
    this.pty.on("snapshot", (snapshot) => this.handlePtySnapshot(snapshot));

    this.watchdogTimer = setInterval(() => {
      void this.refresh().catch((error: unknown) => {
        this.logs.append("desktop", "system", `service watchdog failed: ${String(error)}`);
      });
    }, WATCHDOG_INTERVAL_MS);
  }

  private requestMissingQqAccount(): boolean {
    if (componentPolicy(this.initManager.platform).coreOnly) return false;
    if (this.initManager.getQqProtocolSync() === "official" || this.initManager.hasMessagePlatformConfigured()) return false;
    this.emit("qq-account-setup-required", this.initManager.getQqBackendSync());
    return true;
  }

  async detectMaiBotLaunchMode(): Promise<"host" | "legacy" | undefined> {
    const context = this.hostContextKey();
    const mode = await this.hostClient.detect();
    if (context !== this.hostContextKey()) return undefined;
    if (mode !== undefined && this.hostCapable !== (mode === "host")) {
      this.hostCapable = mode === "host";
      this.emit("snapshot", this.snapshot());
    }
    return mode;
  }

  private hostContextKey(): string {
    const deployment = readMaiBotDeployment(this.paths.maibotRoot);
    return JSON.stringify([this.hostRuntimeRevision, this.paths.maibotRoot,
      this.maiBotPythonPath(), deployment?.generation, deployment?.packageVersion]);
  }

  private isCurrentHost(state: ServiceState, context: string): boolean {
    const current = this.getState("maibot");
    return context === this.hostContextKey() && current.managed && current.status === "running" &&
      current.desired !== false && current.pid === state.pid && current.ptySessionId === state.ptySessionId &&
      current.startedAt === state.startedAt && current.hostOnly === state.hostOnly;
  }

  private usesHostControls(state: ServiceState): boolean {
    return Boolean(state.hostOnly || (state.hostUiReady && this.hostCapable && this.isMacWorkspace()));
  }

  startMaiBotHost(): Promise<ServiceDescriptor> {
    const current = this.getState("maibot");
    if (current.status === "stopping") return Promise.reject(new Error("MaiBot 宿主正在关闭"));
    if (current.status === "running" && this.usesHostControls(current)) {
      return Promise.resolve(this.toDescriptor(this.getDefinition("maibot"), current));
    }
    return this.prepareMaiBotWebui("host");
  }

  async captureMaiBotHostRunState(): Promise<MaiBotHostRunState | undefined> {
    const state = this.getState("maibot");
    if (!state.hostOnly) return undefined;
    if (this.hostActionPending || !state.managed || state.status !== "running" || state.health !== "ready") {
      throw new Error("宿主仍在准备或处理实例操作，请稍后更新");
    }
    const context = this.hostContextKey(), instances = await this.hostClient.status();
    const expected = this.isMacWorkspace() ? await readActiveWorkspaceBots(this.paths.maibotRoot, this.maiBotPythonPath()) : undefined;
    if (!this.isCurrentHost(state, context)) throw new Error("宿主在记录更新前状态时改变，请重新操作");
    if (new Set(instances.map(bot => bot.id)).size !== instances.length ||
      instances.some(bot => !/^[a-f0-9]{32}$/u.test(bot.id) || bot.status === "starting" || bot.status === "stopping")) {
      throw new Error("实例仍在启动或停止，或清单无效，请稍后更新");
    }
    if (expected && (instances.length !== expected.length || expected.some(bot => !instances.some(row => row.id === bot.id)) ||
      instances.some(bot => bot.status === "running" && !expected.some(row => row.id === bot.id && row.desiredState === "running")))) {
      throw new Error("实际运行清单与受控工作区不符，未停止或更新原环境");
    }
    return { root: this.paths.maibotRoot, hostOnly: true,
      runningBotIds: instances.filter(bot => bot.status === "running").map(bot => bot.id).sort() };
  }

  async startMaiBotWithRunState(saved?: MaiBotHostRunState): Promise<ServiceDescriptor> {
    if (!saved) return this.start("maibot");
    const ids = [...saved.runningBotIds];
    if (saved.root !== this.paths.maibotRoot || saved.hostOnly !== true || new Set(ids).size !== ids.length ||
      ids.some(id => !/^[a-f0-9]{32}$/u.test(id))) throw new Error("更新前的宿主运行状态无效，未启动其他实例");
    await this.start("maibot", true, "host");
    if (!this.getState("maibot").hostOnly) throw new Error("宿主未按更新前模式启动，已取消恢复 Bot");
    if (!ids.length) return this.toDescriptor(this.getDefinition("maibot"), this.getState("maibot"));
    return this.operationLock.serviceStart(async () => {
      if (this.hostActionPending) throw new Error("正在处理麦麦实例操作");
      this.hostActionPending = true;
      const state = this.getState("maibot"), context = this.hostContextKey();
      const assertCurrent = (): void => {
        this.operationLock.assertCanStart();
        if (!state.hostOnly || !this.isCurrentHost(state, context)) throw new Error("恢复运行状态时宿主已停止或替换");
      };
      try {
        const deadline = Date.now() + STARTUP_HEALTH_TIMEOUT_MS;
        for (;;) {
          assertCurrent();
          if (await this.areReadyPortsOpen(this.getDefinition("maibot"))) break;
          if (Date.now() >= deadline) throw new Error("宿主尚未就绪，无法恢复更新前的 Bot");
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        assertCurrent();
        const instances = await this.hostClient.status();
        assertCurrent();
        if (ids.some(id => !instances.some(bot => bot.id === id))) throw new Error("更新前运行的 Bot 不在当前工作区，未启动其他 Bot");
        for (const id of ids) {
          assertCurrent();
          await this.hostClient.control("start", id);
        }
        assertCurrent();
        return this.toDescriptor(this.getDefinition("maibot"), this.getState("maibot"));
      } finally {
        this.hostActionPending = false;
        void this.refreshMaiBotInstances();
      }
    });
  }

  prepareMaiBotWebui(mode: "host" | "detect" = "detect"): Promise<ServiceDescriptor> {
    this.hostStart ??= this.start("maibot", true, mode).finally(() => {
      this.hostStart = undefined;
    });
    return this.hostStart;
  }

  selectMaiBotInstance(botId: string | null): void {
    if (!this.hostCapable || this.selectedHostBotId === botId) return;
    this.selectedHostBotId = botId;
    this.emit("snapshot", this.snapshot());
  }

  private selectedMaiBotInstance(): MaiBotInstanceStatus | null {
    if (this.selectedHostBotId !== undefined) {
      return this.hostInstances.find((instance) => instance.id === this.selectedHostBotId) ?? null;
    }
    return this.hostInstances.length === 1 ? this.hostInstances[0] : null;
  }

  private refreshMaiBotInstances(): Promise<void> {
    const state = this.getState("maibot");
    if (this.hostActionPending || !this.usesHostControls(state) || state.status !== "running" || state.health !== "ready") return Promise.resolve();
    const context = this.hostContextKey();
    this.hostStatusRequest ??= this.hostClient.status().then((instances) => {
      if (!this.isCurrentHost(state, context)) return;
      this.hostStatusError = undefined;
      if (JSON.stringify(this.hostInstances) === JSON.stringify(instances)) return;
      this.hostInstances = instances;
      this.emit("snapshot", this.snapshot());
    }).catch((error: unknown) => {
      if (!this.isCurrentHost(state, context)) return;
      const message = String(error);
      if (message !== this.hostStatusError) this.logs.append("maibot", "system", `读取实例状态失败：${message}`);
      this.hostStatusError = message;
      if (this.hostInstances.length === 0) return;
      this.hostInstances = [];
      this.emit("snapshot", this.snapshot());
    }).finally(() => { this.hostStatusRequest = undefined; });
    return this.hostStatusRequest;
  }

  async runLauncherAction(serviceId: ServiceId, action: "start" | "stop" | "restart", expectedBotId?: string): Promise<ServiceDescriptor> {
    if (serviceId !== "maibot") return this[action](serviceId);
    const mode = await this.detectMaiBotLaunchMode();
    if (mode === "legacy") return this[action](serviceId);
    if (mode === undefined) {
      if (action !== "start") return this[action](serviceId);
      const service = await this.prepareMaiBotWebui();
      if (!service.maibotHost) return service;
    }
    return this.operationLock.serviceStart(async () => {
      if (this.hostActionPending) throw new Error("正在处理麦麦实例操作");
      this.hostActionPending = true;
      try {
        await this.hostStatusRequest;
        const host = this.getState("maibot");
        const context = this.hostContextKey();
        const assertCurrent = (): void => {
          this.operationLock.assertCanStart();
          if (!this.isCurrentHost(host, context)) throw new Error("MaiBot 宿主已停止或替换，请重新操作");
        };
        if (!this.usesHostControls(host) || host.status !== "running" || !await this.areReadyPortsOpen(this.getDefinition("maibot"), 20_000)) {
          throw new Error("MaiBot 宿主尚未就绪");
        }
        assertCurrent();
        const selectedId = this.selectedHostBotId;
        const instances = await this.hostClient.status();
        assertCurrent();
        if (this.selectedHostBotId !== selectedId) throw new Error("当前麦麦实例已切换，请重新操作");
        const target = selectedId === undefined
          ? (instances.length === 1 ? instances[0] : undefined)
          : instances.find((instance) => instance.id === selectedId);
        if (!target) throw new Error("请先在 WebUI 中选择要操作的麦麦实例");
        if (expectedBotId !== undefined && target.id !== expectedBotId) throw new Error("当前麦麦实例已切换，请重新操作");
        const updated = await this.hostClient.control(action, target.id);
        assertCurrent();
        this.hostInstances = instances.map((instance) => instance.id === updated.id ? updated : instance);
        this.emit("snapshot", this.snapshot());
        return this.toDescriptor(this.getDefinition("maibot"), this.getState("maibot"));
      } finally {
        this.hostActionPending = false;
        void this.refreshMaiBotInstances();
      }
    });
  }

  async runLauncherGroupAction(action: "start" | "stop"): Promise<ServiceDescriptor[]> {
    const mode = await this.detectMaiBotLaunchMode();
    if (mode === "legacy" || (mode === undefined && action === "stop")) {
      return action === "start" ? this.startAll() : this.stopAll();
    }
    const service = await this.runLauncherAction("maibot", action);
    if (mode === undefined && action === "start" && !service.maibotHost &&
      this.initManager.getQqProtocolSync() !== "official" && !this.requestMissingQqAccount()) {
      await this.start("napcat");
    }
    return this.snapshot();
  }

  async startAll(): Promise<ServiceDescriptor[]> {
    this.operationLock.assertCanStart();
    const missingAccount = this.requestMissingQqAccount();
    const serviceIds: ServiceId[] = componentPolicy(this.initManager.platform).coreOnly || missingAccount || this.initManager.getQqProtocolSync() === "official" ? ["maibot"] : ["napcat", "maibot"];
    const failures: string[] = [];
    for (const serviceId of serviceIds) {
      try {
        await this.start(serviceId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${this.getDefinition(serviceId).name} 启动失败：${message}`);
        this.logs.append(serviceId, "system", `start-all failed: ${message}`);
      }
    }
    const services = await this.refresh();
    if (failures.length > 0) throw new Error(failures.join("；"));
    return services;
  }

  async stopAll(): Promise<ServiceDescriptor[]> {
    this.initManager.cancelMaiBotInstall();
    for (const serviceId of ["maibot", "napcat"] as ServiceId[]) {
      await this.stop(serviceId);
    }
    return this.snapshot();
  }

  async shutdownAll(timeoutMs = STOP_FORCE_AFTER_MS + 2_000): Promise<ServiceDescriptor[]> {
    if(this.isMacWorkspace())timeoutMs=Math.max(timeoutMs,82000);
    await this.stopAll();

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const running = [...this.states.values()].some(
        (state) =>
          (state.ptySessionId || state.terminalMode === "external") &&
          state.status !== "stopped" &&
          state.status !== "error",
      );
      if (!running) {
        await this.finishWorkspaceStop();
        return this.snapshot();
      }

      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    for (const serviceId of ["maibot", "napcat"] as ServiceId[]) {
      await this.kill(serviceId);
    }
    await this.finishWorkspaceStop();
    return this.snapshot();
  }

  async stopAndWait(serviceId: ServiceId): Promise<ServiceDescriptor> {
    await this.stop(serviceId);
    if (process.platform === "darwin") {
      const live = () => this.pty.list().some(session => session.id === serviceSessionId(serviceId) && isLivePtyStatus(session.status));
      const deadline = Date.now() + (serviceId==="maibot"&&this.isMacWorkspace()?82000:STOP_FORCE_AFTER_MS+2000);
      while (live() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      if (live()) {
        await this.kill(serviceId);
        const forceDeadline = Date.now() + 2_000;
        while (live() && Date.now() < forceDeadline) await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (live()) throw new Error("旧服务尚未退出，已取消重启，避免产生重复进程。");
    }
    if (serviceId === "maibot") {
      await this.pythonDependencyManager?.waitForStartupUpgradeIdle();
      await this.finishWorkspaceStop();
    }
    return this.snapshot().find(service => service.id === serviceId)!;
  }

  async restart(serviceId: ServiceId): Promise<ServiceDescriptor> {
    await this.stopAndWait(serviceId);
    return this.start(serviceId);
  }

  start(serviceId: ServiceId, resetRestartAttempts = true, launchMode?: "host" | "detect"): Promise<ServiceDescriptor> {
    return this.operationLock.serviceStart(() => this.startUnlocked(serviceId, resetRestartAttempts, launchMode));
  }

  private async startUnlocked(serviceId: ServiceId, resetRestartAttempts: boolean, launchMode?: "host" | "detect"): Promise<ServiceDescriptor> {
    if(serviceId==="maibot"&&this.isMacWorkspace()&&this.initManager.readMaiBotWebUiEndpointSync().fallbackUsed)throw new Error("宿主HTTP设定损坏；未启动Core，请从GUI恢复配对资料");
    if (serviceId === "napcat") requireLocalProtocol(this.initManager.platform);
    if (serviceId === "napcat" && this.snowLumaPasswordSaveInProgress) {
      throw new Error("正在保存 SnowLuma WebUI 密码，请稍后再启动 QQ 后端。");
    }
    this.definitions = this.createDefinitions();
    let definition = this.getDefinition(serviceId);
    const state = this.getState(serviceId);
    if (state.status === "stopping") return this.toDescriptor(definition, state);
    const sessionId = serviceSessionId(serviceId);
    const existingSession = this.pty.list().find((session) => session.id === sessionId);

    if (serviceId === "napcat" && this.initManager.getQqProtocolSync() === "official") {
      throw new Error("当前选择的是官方 QQ 适配器，请在 MaiBot 中配置并启用。");
    }
    if (serviceId === "napcat" && this.requestMissingQqAccount()) {
      return this.toDescriptor(definition, state);
    }

    if (state.status === "starting") {
      return this.toDescriptor(definition, state);
    }

    if (serviceId === "napcat") {
      const repairedPaths = await this.initManager.ensureServiceReady("napcat");
      if (repairedPaths.length > 0) {
        this.logs.append(serviceId, "system", `startup repair copied ${repairedPaths.length} path(s): ${repairedPaths.join(", ")}`);
        this.definitions = this.createDefinitions();
        definition = this.getDefinition(serviceId);
      }
    }

    if (existingSession && isLivePtyStatus(existingSession.status)) {
      this.setState(serviceId, {
        ...state,
        status: "running",
        health: definition.readyPorts.length > 0 ? "checking" : "ready",
        managed: true,
        desired: true,
        pid: existingSession.pid,
        terminalMode: "embedded",
        ptySessionId: existingSession.id,
        startupHealthDeadline: serviceId === "maibot" && process.platform === "darwin" ? Date.now() + STARTUP_HEALTH_TIMEOUT_MS : undefined,
        detail: `已接管现有 PTY 会话，PID ${existingSession.pid ?? "未知"}`,
      });
      return this.toDescriptor(definition, this.getState(serviceId));
    }

    let resolved: ResolvedServiceCommand;
    let hostOnly = false;
    try {
      if (serviceId === "maibot" && isMaiBotPackageMode(this.paths)) {
        this.setState(serviceId, { ...state, status: "starting", desired: true, detail: "正在准备 MaiBot PyPI 环境" });
        await this.initManager.ensureMaiBotPackage(
          (line) => this.logs.append("maibot", "system", `MaiBot preparation: ${line}`),
          (progress) => this.setState(serviceId, { ...this.getState(serviceId), detail: progress.label }),
        );
        await this.initManager.ensureServiceReady("maibot");
        if (!this.getState(serviceId).desired) return this.toDescriptor(definition, this.getState(serviceId));
        this.definitions = this.createDefinitions();
        definition = this.getDefinition(serviceId);
      }
      const mode = serviceId === "maibot" && (launchMode !== undefined || this.isMacWorkspace())
        ? await this.detectMaiBotLaunchMode() : undefined;
      hostOnly = serviceId === "maibot" && launchMode !== undefined && mode === "host";
      if (launchMode === "host" && !hostOnly) throw new Error("当前 MaiBot 不支持只启动宿主");
      resolved = hostOnly ? this.resolveHostStartCommand(definition) : await this.resolveStartCommand(definition);
      if(serviceId==="maibot"&&this.isMacWorkspace()&&resolved.customized)throw new Error("宿主模式需使用OneKey受控启动指令；自订指令已保留但本次不执行");
      if (serviceId === "maibot" && isMaiBotPackageMode(this.paths) && resolved.customized && /\bbot\.py\b/iu.test(resolved.commandLine)) {
        throw new Error("当前自定义命令仍使用 bot.py，请恢复 MaiBot 默认启动命令后启动 PyPI 实例");
      }
      this.assertRequiredPaths(definition, resolved.requiredPaths);
      if (serviceId === "maibot" && componentPolicy(this.initManager.platform).coreOnly && readMaiBotDeployment(this.paths.maibotRoot) && !this.isMacWorkspace()) {
        await assertCorePortsAvailable(this.paths.maibotRoot, join(activePythonEnvironmentRoot(this.paths), "bin", "python3.13"));
        if (!this.getState(serviceId).desired) return this.toDescriptor(definition, this.getState(serviceId));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const current = this.getState(serviceId);
      // stop() can cancel a pending package install before a PTY exists. Its
      // expected rejection must not overwrite the user's stopped state or make
      // startAll report a failure dialog.
      if (current !== state && current.status === "stopped" && !current.desired && !current.ptySessionId) {
        this.logs.append(serviceId, "system", `preparation cancelled before PTY session was created: ${message}`);
        return this.toDescriptor(definition, current);
      }
      this.logs.append(serviceId, "system", `start failed: ${message}`);
      this.setState(serviceId, {
        ...state,
        status: "error",
        health: "unreachable",
        desired: false,
        error: message,
        detail: message,
        managed: false,
      });
      throw error;
    }

    await this.assertPortsFree(definition);

    let displayCommand = resolved.command ?? [resolved.commandLine];
    const dynamicUrl = await this.resolveServiceUrl(definition.id, definition.url);

    if (hostOnly) this.hostInstances = [];
    this.setState(serviceId, {
      ...state,
      hostOnly,
      hostUiReady: false,
      status: "starting",
      health: "checking",
      desired: true,
      restartAttempts: resetRestartAttempts ? 0 : (state.restartAttempts ?? 0),
      healthFailures: 0,
      error: undefined,
      detail: `\u6b63\u5728\u542f\u52a8 ${definition.name} PTY`,
      stoppedAt: undefined,
      terminalMode: hostOnly || this.shouldUseEmbeddedTerminal() ? "embedded" : "external",
      pid: undefined,
      ptySessionId: undefined,
      command: displayCommand,
      cwd: resolved.cwd,
      dynamicUrl,
    });

    try {
      const agreementEnv = await this.initManager.getAgreementEnvVars();
      const usePythonEnvironment = definition.id === "maibot" && Boolean(this.pythonDependencyManager);
      const serviceEnv = createServiceSpecificEnv(definition.id, this.startupSettingsStore.get());
      const mergedEnv: Record<string, string> = { ...agreementEnv, ...serviceEnv };
      if (serviceId === "maibot" && this.pythonDependencyManager && isMaiBotPackageMode(this.paths)) {
        const root = this.pythonDependencyManager.getPythonEnvRoot();
        Object.assign(mergedEnv, { PYTHONNOUSERSITE: "1", PYTHONPATH: "", PYTHONHOME: "", PYTHONSAFEPATH: "1",
          PATH: [root, join(root, "Scripts"), join(root, "bin"), process.env.PATH ?? process.env.Path ?? ""].join(delimiter) });
      }
      if (serviceId === "napcat" && this.initManager.getQqBackendSync() === "snowluma") {
        mergedEnv.SNOWLUMA_WEBUI_TARGET = "maibot";
        Object.assign(mergedEnv, await this.snowLumaWebuiAuth.prepareEnvironment());
      }
      if (serviceEnv[LOCAL_DASHBOARD_ENV_NAME]) {
        this.logs.append("maibot", "system", `local dashboard enabled: ${LOCAL_DASHBOARD_ENV_NAME}=1`);
      }
      if (usePythonEnvironment && this.pythonDependencyManager) {
        let dependencyUpgradeHeartbeat: ReturnType<typeof setInterval> | undefined;
        let lastDependencyOutputAt = Date.now();
        let nextIdleNoticeAt = lastDependencyOutputAt + 30_000;
        const upgradeResult = await this.pythonDependencyManager.upgradeStartupDependencies((line) => {
          if (!dependencyUpgradeHeartbeat) return;
          lastDependencyOutputAt = Date.now();
          nextIdleNoticeAt = lastDependencyOutputAt + 30_000;
          this.logs.append("maibot", "system", `startup dependency upgrade: ${line}`);
        }, () => {
          this.setState("maibot", { ...this.getState("maibot"), detail: "正在检查 MaiBot 启动依赖" });
          this.logs.append("maibot", "system", "startup dependency upgrade: checking MaiBot dependencies in portable Python environment");
          dependencyUpgradeHeartbeat = setInterval(() => {
            const now = Date.now();
            if (now < nextIdleNoticeAt) return;
            const idleSeconds = Math.floor((now - lastDependencyOutputAt) / 1000);
            this.logs.append("maibot", "system", `依赖检查已 ${idleSeconds} 秒没有新输出，仍在等待 pip 响应。`);
            nextIdleNoticeAt = now + 30_000;
          }, 15_000);
        }).finally(() => clearInterval(dependencyUpgradeHeartbeat));
        if (!this.getState("maibot").desired) return this.toDescriptor(definition, this.getState("maibot"));
        if (dependencyUpgradeHeartbeat) {
          this.logs.append("maibot", "system", `startup dependency upgrade completed: ${upgradeResult.sourceFile} -> ${upgradeResult.targetDir}`);
          this.definitions = this.createDefinitions();
          definition = this.getDefinition(serviceId);
          resolved = hostOnly ? this.resolveHostStartCommand(definition) : await this.resolveStartCommand(definition);
          this.assertRequiredPaths(definition, resolved.requiredPaths);
          displayCommand = resolved.command ?? [resolved.commandLine];
          this.setState("maibot", {
            ...this.getState("maibot"),
            detail: "依赖检查完成，正在启动 MaiBot Core",
            command: displayCommand,
            cwd: resolved.cwd,
          });
        }
      }
      if (serviceId === "maibot") {
        const git = await this.initManager.getGitPath();
        if (git) {
          mergedEnv.PATH = [dirname(git), mergedEnv.PATH ?? process.env.PATH ?? process.env.Path ?? ""].join(delimiter);
          mergedEnv.GIT_PYTHON_GIT_EXECUTABLE = git;
          if (process.platform === "darwin") mergedEnv.GIT_EXEC_PATH = join(dirname(git), "../libexec/git-core");
        }
        this.logs.append("maibot", "system", git ? `Git executable: ${git}` : "Git unavailable: official plugin installation and updates require the bundled Git runtime");
      }
      this.logs.append(
        serviceId,
        "system",
        `start: ${resolved.commandLine} cwd=${resolved.cwd}${resolved.customized ? " customized=true" : ""}`,
      );
      const useCommandLine = !resolved.command;
      if (!hostOnly && !this.shouldUseEmbeddedTerminal()) {
        const child = this.startExternalTerminal(definition, resolved, mergedEnv);
        this.setState(serviceId, {
          ...this.getState(serviceId),
          status: "running",
          health: definition.readyPorts.length > 0 ? "checking" : "ready",
          managed: true,
          desired: true,
          pid: child.pid,
          terminalMode: "external",
          command: displayCommand,
          cwd: resolved.cwd,
          detail: "\u5916\u90e8 Windows \u7ec8\u7aef\u5df2\u6253\u5f00\uff0c\u6b63\u5728\u68c0\u6d4b\u670d\u52a1\u7aef\u53e3",
          startedAt: Date.now(),
          startupHealthDeadline: serviceId === "maibot" && process.platform === "darwin" ? Date.now() + STARTUP_HEALTH_TIMEOUT_MS : undefined,
        });

        void this.waitUntilReady(definition);
        return this.toDescriptor(definition, this.getState(serviceId));
      }

      const session = this.pty.start({
        id: sessionId,
        title: definition.name,
        cwd: resolved.cwd,
        command: useCommandLine ? undefined : resolved.command,
        commandLine: useCommandLine ? resolved.commandLine : undefined,
        encoding: "auto",
        env: Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
      });

      this.setState(serviceId, {
        ...this.getState(serviceId),
        status: "running",
        health: definition.readyPorts.length > 0 ? "checking" : "ready",
        managed: true,
        desired: true,
        pid: session.pid,
        terminalMode: "embedded",
        ptySessionId: session.id,
        command: displayCommand,
        cwd: resolved.cwd,
        detail: "PTY \u5df2\u542f\u52a8\uff0c\u6b63\u5728\u68c0\u6d4b\u670d\u52a1\u7aef\u53e3",
        startedAt: Date.now(),
        startupHealthDeadline: serviceId === "maibot" && process.platform === "darwin" ? Date.now() + STARTUP_HEALTH_TIMEOUT_MS : undefined,
      });

      void this.waitUntilReady(definition);
      return this.toDescriptor(definition, this.getState(serviceId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const current = this.getState(serviceId);
      if (!current.desired && !current.ptySessionId) {
        this.logs.append(serviceId, "system", `start cancelled before PTY session was created: ${message}`);
        this.setState(serviceId, {
          ...current,
          status: "stopped",
          health: "unknown",
          managed: false,
          pid: undefined,
          error: undefined,
          detail: "\u5df2\u53d6\u6d88\u542f\u52a8",
          stoppedAt: Date.now(),
        });
        return this.toDescriptor(definition, this.getState(serviceId));
      }
      this.logs.append(serviceId, "system", `start process failed: ${message}`);
      this.setState(serviceId, {
        ...this.getState(serviceId),
        status: "error",
        health: "unreachable",
        managed: false,
        desired: false,
        error: message,
        detail: message,
        pid: undefined,
        stoppedAt: Date.now(),
      });
      throw error;
    }
  }

  async stop(serviceId: ServiceId): Promise<ServiceDescriptor> {
    if (serviceId === "maibot") this.initManager.cancelMaiBotInstall();
    const definition = this.getDefinition(serviceId);
    let state = this.getState(serviceId);
    const isWorkspaceHost = serviceId === "maibot" && this.isMacWorkspace();
    if (isWorkspaceHost && state.status !== "stopping" && state.pid && !this.workspaceStopTree.length) {
      const tree = await macOwnedProcessTree(state.pid);
      const current = this.getState(serviceId);
      // Process discovery yields. A second stop, exit, or replacement may have
      // completed while ps was running. Never signal a new session for this request.
      if (current.pid !== state.pid || current.startedAt !== state.startedAt || current.ptySessionId !== state.ptySessionId) {
        return this.toDescriptor(definition, current);
      }
      if (!this.workspaceStopTree.length) this.workspaceStopTree = tree;
      state = current;
    }
    // An exited process can still have a watchdog restart queued. Revoke it
    // before every early return, including the no-PTY path used by rollback.
    this.clearRestartTimer(state);
    // App quit calls stopAll before shutdownAll. A second Ctrl-C can interrupt
    // the Host's graceful Bot cleanup; keep the first signal and its deadline.
    if (isWorkspaceHost && state.status === "stopping") return this.toDescriptor(definition, state);
    const stopDelay = isWorkspaceHost ? 80_000 : STOP_FORCE_AFTER_MS;
    if (!state.ptySessionId && state.status === "starting") {
      const cancelledDependencyUpdate =
        serviceId === "maibot" ? (this.pythonDependencyManager?.cancelStartupUpgrade() ?? false) : false;
      this.logs.append(serviceId, "system", "startup cancelled before PTY session was created");
      this.setState(serviceId, {
        ...state,
        status: "stopped",
        health: "unknown",
        desired: false,
        managed: false,
        detail: cancelledDependencyUpdate ? "已取消启动并中断依赖更新" : "已取消启动",
        stoppedAt: Date.now(),
      });
      return this.toDescriptor(definition, this.getState(serviceId));
    }
    if (state.terminalMode === "external" && state.pid) {
      return this.stopExternalTerminal(definition, state, false);
    }
    if (!state.ptySessionId || state.status === "stopped") {
      this.setState(serviceId, {
        ...state,
        status: "stopped",
        health: "unknown",
        managed: false,
        desired: false,
        pid: undefined,
        ptySessionId: undefined,
        error: undefined,
        detail: "已停止",
        stoppedAt: Date.now(),
      });
      await this.restoreMacNapCatQqPatch(serviceId, "stop requested while service is not running");
      if(serviceId==="maibot")await this.finishWorkspaceStop();
      return this.toDescriptor(definition, this.getState(serviceId));
    }

    this.setState(serviceId, {
      ...state,
      status: "stopping",
      desired: false,
      detail: "正在温和停止后台 PTY，超时后会强制结束",
    });
    this.logs.append(serviceId, "system", "stop requested");
    this.clearRestartTimer(state);

    try {
      let requested = false;
      if (isWorkspaceHost && this.pythonDependencyManager) {
        const controlStartedAt = Date.now();
        this.logs.append(serviceId, "system", `Host shutdown control started (pid ${state.pid})`);
        try {
          // The official control request lets HostMaintenance.finish drain
          // exports before releasing run.lock; no terminal interrupt is needed.
          await this.pythonDependencyManager.execute(["-I", "-m", "src.cli.tool", "host", "shutdown", "--directory", this.paths.maibotRoot], () => {});
          requested = true;
        } catch { /* A failed control request may fall back only for the original PTY. */ }
        const current = this.getState(serviceId);
        if (current.status !== "stopping" || current.pid !== state.pid ||
            current.ptySessionId !== state.ptySessionId || current.startedAt !== state.startedAt) {
          return this.toDescriptor(definition, current);
        }
        const controlElapsedMs = Date.now() - controlStartedAt;
        this.logs.append(serviceId, "system", requested
          ? `Host shutdown control completed in ${controlElapsedMs}ms (pid ${state.pid}); waiting for managed process exit`
          : `Host shutdown control unavailable after ${controlElapsedMs}ms (pid ${state.pid}); falling back to the managed PTY stop`);
      }
      if (!requested) this.pty.stop({ sessionId: state.ptySessionId, forceAfterMs: stopDelay });
    } catch (error) {
      this.logs.append(serviceId, "system", `soft stop failed: ${String(error)}`);
      this.setState(serviceId, {
        ...this.getState(serviceId),
        status: "stopped",
        health: "unknown",
        managed: false,
        desired: false,
        pid: undefined,
        detail: "PTY \u4f1a\u8bdd\u4e0d\u5b58\u5728\uff0c\u5df2\u6807\u8bb0\u4e3a\u505c\u6b62",
        stoppedAt: Date.now(),
      });
    }

    const nextState = this.getState(serviceId);
    if (nextState.status === "stopped" || !nextState.ptySessionId) return this.toDescriptor(definition, nextState);
    this.clearStopTimer(nextState);
    nextState.stopTimer = setTimeout(() => {
      void this.kill(serviceId);
    }, stopDelay + 500);
    this.states.set(serviceId, nextState);
    await this.restoreMacNapCatQqPatch(serviceId, "stop requested");
    return this.toDescriptor(definition, nextState);
  }

  async kill(serviceId: ServiceId): Promise<ServiceDescriptor> {
    if (serviceId === "maibot") this.initManager.cancelMaiBotInstall();
    const definition = this.getDefinition(serviceId);
    const state = this.getState(serviceId);
    if(serviceId==="maibot"&&this.isMacWorkspace()&&state.pid&&!this.workspaceStopTree.length)this.workspaceStopTree=await macOwnedProcessTree(state.pid);
    if (state.terminalMode === "external" && state.pid) {
      return this.stopExternalTerminal(definition, state, true);
    }
    if (!state.ptySessionId) {
      if (state.status === "starting") {
        const cancelledDependencyUpdate =
          serviceId === "maibot" ? (this.pythonDependencyManager?.cancelStartupUpgrade() ?? false) : false;
        this.logs.append(serviceId, "system", "startup force-cancelled before PTY session was created");
        this.setState(serviceId, {
          ...state,
          status: "stopped",
          health: "unknown",
          desired: false,
          managed: false,
          pid: undefined,
          error: undefined,
          detail: cancelledDependencyUpdate ? "\u5df2\u5f3a\u5236\u53d6\u6d88\u542f\u52a8\u5e76\u4e2d\u65ad\u4f9d\u8d56\u66f4\u65b0" : "\u5df2\u5f3a\u5236\u53d6\u6d88\u542f\u52a8",
          stoppedAt: Date.now(),
        });
        return this.toDescriptor(definition, this.getState(serviceId));
      }
      await this.restoreMacNapCatQqPatch(serviceId, "force kill requested while service is not running");
      if(serviceId==="maibot")await this.finishWorkspaceStop();
      return this.toDescriptor(definition, state);
    }

    this.logs.append(serviceId, "system", "force kill requested");
    this.clearRestartTimer(state);
    this.setState(serviceId, {
      ...state,
      desired: false,
      detail: "\u6b63\u5728\u5f3a\u5236\u7ed3\u675f\u540e\u53f0 PTY \u8fdb\u7a0b\u6811",
    });

    try {
      this.pty.kill(state.ptySessionId);
    } catch (error) {
      this.logs.append(serviceId, "system", `force kill failed: ${String(error)}`);
      this.setState(serviceId, {
        ...this.getState(serviceId),
        status: "stopped",
        health: "unknown",
        managed: false,
        pid: undefined,
        detail: "PTY \u4f1a\u8bdd\u4e0d\u5b58\u5728\uff0c\u5df2\u6807\u8bb0\u4e3a\u505c\u6b62",
        stoppedAt: Date.now(),
      });
    }

    await this.restoreMacNapCatQqPatch(serviceId, "force kill requested");
    if(serviceId==="maibot")await this.finishWorkspaceStop();
    return this.toDescriptor(definition, this.getState(serviceId));
  }

  async refresh(): Promise<ServiceDescriptor[]> {
    this.definitions = this.createDefinitions();
    this.attachLivePtySessions();
    this.reconcileExitedPtySessions();

    for (const definition of this.definitions) {
      const state = this.getState(definition.id);
      const dynamicUrl = await this.resolveServiceUrl(definition.id, definition.url);
      // PTY exit/start/stop events can replace this state while I/O is pending.
      // A probe for an older lifecycle must never resurrect that lifecycle.
      if (this.getState(definition.id) !== state) continue;
      if (state.managed && state.status === "running") {
        const ready = await this.areReadyPortsOpen(definition);
        if (this.getState(definition.id) !== state) continue;
        const healthFailures = ready ? 0 : (state.healthFailures ?? 0) + 1;
        const initializing = !ready && Date.now() < (state.startupHealthDeadline ?? 0);
        this.setState(definition.id, {
          ...state,
          hostUiReady: state.hostUiReady || (ready && definition.id === "maibot" && this.hostCapable && this.isMacWorkspace()),
          health: ready ? "ready" : !initializing && healthFailures >= 3 ? "unreachable" : "checking",
          startupHealthDeadline: ready ? undefined : state.startupHealthDeadline,
          healthFailures,
          dynamicUrl,
          detail: ready ? (this.isMacWorkspace()&&definition.id==="maibot" ? this.usesHostControls(state) ? "Host Dashboard 已就绪，Bot 状态另行显示" : "Host及预期Bot完整健康检查通过" : "服务端口可访问") : initializing ? (this.isMacWorkspace() ? this.usesHostControls(state) ? "正在等待 Host Dashboard 完成初始化" : "正在等待 Host 与预期 Bot 完成初始化" : "正在等待 MaiBot 完成初始化") : this.workspaceHealth?.error ?? (healthFailures >= 3 ? "服务端口连续不可达" : state.detail),
        });
      } else if (!state.managed && definition.readyPorts.length > 0) {
        const occupied = await this.areReadyPortsOpen(definition);
        if (this.getState(definition.id) !== state) continue;
        if (occupied) {
          this.setState(definition.id, {
            ...state,
            health: "conflict",
            dynamicUrl,
            detail: "\u9ed8\u8ba4\u7aef\u53e3\u5df2\u88ab\u5916\u90e8\u8fdb\u7a0b\u5360\u7528",
          });
        } else if (state.dynamicUrl !== dynamicUrl) {
          this.setState(definition.id, {
            ...state,
            dynamicUrl,
          });
        }
      } else if (state.dynamicUrl !== dynamicUrl) {
        this.setState(definition.id, {
          ...state,
          dynamicUrl,
        });
      }
    }
    await this.refreshMaiBotInstances();
    return this.snapshot();
  }

  snapshot(): ServiceDescriptor[] {
    return this.definitions.map((definition) => this.toDescriptor(definition, this.getState(definition.id)));
  }

  async getCommandConfigs(): Promise<ServiceCommandConfig[]> {
    return Promise.all(this.definitions.map((definition) => this.getCommandConfig(definition)));
  }

  async saveCommandConfig(update: ServiceCommandUpdate): Promise<ServiceCommandConfig[]> {
    this.getDefinition(update.serviceId);
    await this.commandStore.set(update.serviceId, {
      cwd: update.cwd,
      commandLine: update.commandLine,
    });
    this.emit("snapshot", this.snapshot());
    return this.getCommandConfigs();
  }

  async resetCommandConfig(serviceId: ServiceId): Promise<ServiceCommandConfig[]> {
    this.getDefinition(serviceId);
    await this.commandStore.reset(serviceId);
    this.emit("snapshot", this.snapshot());
    return this.getCommandConfigs();
  }

  getTerminalSettings(): TerminalSettings {
    const settings = this.terminalSettingsStore.get();
    return componentPolicy(this.initManager.platform).coreOnly ? { ...settings, useEmbeddedTerminal: true } : settings;
  }

  async saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettings> {
    if (componentPolicy(this.initManager.platform).coreOnly && settings.useEmbeddedTerminal === false) {
      throw new UnsupportedPlatformFeatureError("外部 Windows 终端", "macOS Alpha 使用内嵌终端，暂不支持外部终端。");
    }
    const nextSettings = await this.terminalSettingsStore.set(settings);
    this.emit("snapshot", this.snapshot());
    return nextSettings;
  }

  getStartupSettings(): ServiceStartupSettings {
    return this.startupSettingsStore.get();
  }

  async saveStartupSettings(settings: ServiceStartupSettings): Promise<ServiceStartupSettings> {
    const nextSettings = await this.startupSettingsStore.set(settings);
    this.emit("snapshot", this.snapshot());
    return nextSettings;
  }

  reloadRuntimePaths(): void {
    this.hostRuntimeRevision++;
    this.hostCapable = false;
    this.hostInstances = [];
    this.selectedHostBotId = undefined;
    this.hostStatusError = undefined;
    this.workspaceHealth=undefined;
    this.snowLumaWebuiAuth = new SnowLumaWebuiAuth(this.paths.snowlumaRoot, this.paths.protocolSettingsRoot ?? this.paths.userDataRoot);
    this.definitions = this.createDefinitions();
    this.emit("snapshot", this.snapshot());
  }

  dispose(): void {
    clearInterval(this.watchdogTimer);
    for (const serviceId of SERVICE_IDS) {
      const state = this.getState(serviceId);
      this.clearStopTimer(state);
      this.clearRestartTimer(state);
      void this.kill(serviceId);
    }
    void this.restoreMacNapCatQqPatch("napcat", "service manager disposed");
    this.removeAllListeners();
  }

  private async restoreMacNapCatQqPatch(serviceId: ServiceId, reason: string): Promise<void> {
    if (serviceId !== "napcat" || process.platform !== "darwin" || componentPolicy(this.initManager.platform).coreOnly) {
      return;
    }

    try {
      const result = await this.initManager.cleanupMacNapCatQqIntegration();
      if (result.restoredPackage) {
        this.logs.append(serviceId, "system", `restored QQ package.json after NapCat patch: ${reason}`);
      }
      if (result.cleanedRuntime) {
        this.logs.append(serviceId, "system", `cleaned QQ NapCat runtime files: ${reason}`);
      }
    } catch (error) {
      this.logs.append(serviceId, "system", `failed to restore QQ package.json after NapCat patch: ${String(error)}`);
    }
  }

  private maiBotPythonPath(): string {
    const portablePython = this.pythonDependencyManager?.getPythonPath();
    return portablePython && existsSync(portablePython) ? portablePython : this.initManager.getPythonPath();
  }

  private resolveHostStartCommand(definition: ServiceDefinition): ResolvedServiceCommand {
    // The Mac entry retains official transfer leases and paired-update guards.
    // Calling the raw upstream CLI here would bypass that existing boundary.
    const macWorkspace = this.isMacWorkspace();
    const entry = join(this.paths.runtimeRoot, "../macos-update/host-entry.py");
    const command = macWorkspace ? this.macWorkspaceLaunchCommand(true) : this.hostClient.launchCommand();
    return {
      command, cwd: definition.cwd, commandLine: command.map(quoteCommandPart).join(" "),
      requiredPaths: [command[0], definition.cwd, ...(macWorkspace ? [entry] : [])], customized: false,
    };
  }

  private macWorkspaceLaunchCommand(hostOnly = false): string[] {
    return [this.maiBotPythonPath(), "-B", "-I", "-X", "utf8",
      join(this.paths.runtimeRoot, "../macos-update/host-entry.py"),
      ...(hostOnly ? ["--host-only"] : []), this.paths.maibotRoot];
  }

  private createDefinitions(): ServiceDefinition[] {
    const python = this.maiBotPythonPath();
    const maibotRoot = this.paths.maibotRoot;
    const maibotWebUi = this.initManager.readMaiBotWebUiEndpointSync();
    const napcatRoot = this.paths.napcatRoot;
    const qqBackend = this.initManager.getQqBackendSync();
    const snowLumaPorts = qqBackend === "snowluma" ? this.initManager.readSnowLumaServicePortsSync() : { webui: 5099, onebot: 7988 };
    const snowlumaRoot = this.paths.snowlumaRoot;
    const snowlumaNode = join(snowlumaRoot, "node.exe");
    const snowlumaEntry = join(snowlumaRoot, "index.mjs");
    const napcatExe = join(napcatRoot, "NapCatWinBootMain.exe");
    const napcatNode = join(napcatRoot, "node.exe");
    const napcatNodeEntry = join(napcatRoot, "index.js");
    const napcatMacLauncher = join(napcatRoot, "napcat-macos-launch.sh");
    const napcatLauncherName = "napcat-launch.cmd";
    const napcatLauncherPath = join(napcatRoot, napcatLauncherName);
    const cmdShell = process.env.ComSpec || "cmd.exe";
    const defaultMacQqExecutable = "/Applications/QQ.app/Contents/MacOS/QQ";

    return [
      {
        id: "maibot",
        name: "MaiBot Core",
        readyHost: maibotWebUi.host.replace(/^\[|\]$/gu, ""),
        port: maibotWebUi.port,
        ports: [maibotWebUi.port],
        url: maibotWebUi.url,
        detail: maibotWebUi.fallbackReason
          ? `${maibotWebUi.fallbackReason}；当前使用 ${maibotWebUi.url}`
          : undefined,
        cwd: maibotRoot,
        defaultRequiredPaths: isMaiBotPackageMode(this.paths) ? [python, maibotRoot] : [python, maibotRoot, join(maibotRoot, "bot.py")],
        conflictPorts: [maibotWebUi.port],
        readyPorts: [maibotWebUi.port],
        buildDefaultCommand: async () => this.isMacWorkspace()
          ? this.macWorkspaceLaunchCommand()
          : isMaiBotPackageMode(this.paths) ? [python, "-I", "-X", "utf8", "-m", "src.cli.tool", "run", "--directory", maibotRoot] : [python, "bot.py"],
        buildDefaultCommandLine: async () => this.isMacWorkspace()
          ? this.macWorkspaceLaunchCommand().map(quoteCommandPart).join(" ")
          : isMaiBotPackageMode(this.paths) ? `${quoteCommandPart(python)} -I -X utf8 -m src.cli.tool run --directory ${quoteCommandPart(maibotRoot)}` : `${quoteCommandPart(python)} bot.py`,
      },
      {
        id: "napcat",
        name: qqBackend === "snowluma" ? "SnowLuma" : "NapCat",
        detail: qqBackend === "snowluma" ? snowLumaPorts.error : undefined,
        port: qqBackend === "snowluma" ? snowLumaPorts.webui : 6099,
        ports: qqBackend === "snowluma" ? [snowLumaPorts.webui, snowLumaPorts.onebot] : [6099],
        url: qqBackend === "snowluma" ? `http://127.0.0.1:${snowLumaPorts.webui}` : "http://127.0.0.1:6099/webui",
        cwd: qqBackend === "snowluma" ? snowlumaRoot : napcatRoot,
        defaultRequiredPaths: qqBackend === "snowluma"
          ? [snowlumaRoot, snowlumaEntry]
          : [
              napcatRoot,
              ...(process.platform === "darwin" ? [napcatMacLauncher, defaultMacQqExecutable] : []),
            ],
        conflictPorts: qqBackend === "snowluma" ? [snowLumaPorts.webui, snowLumaPorts.onebot] : [6099],
        readyPorts: qqBackend === "snowluma" ? [snowLumaPorts.webui] : [6099],
        displayDefaultCommandLine: async () => {
          if (qqBackend === "snowluma") {
            return existsSync(snowlumaNode)
              ? `${quoteCommandPart(snowlumaNode)} index.mjs`
              : "node index.mjs";
          }
          if (process.platform === "darwin" && existsSync(napcatMacLauncher)) {
            return `/bin/bash ${quoteCommandPart(napcatMacLauncher)} -q <QQ>`;
          }
          if (existsSync(napcatNode) && existsSync(napcatNodeEntry)) {
            return `${quoteCommandPart(napcatNode)} index.js -q <QQ>`;
          }
          return `${quoteCommandPart(napcatExe)} -q <QQ>`;
        },
        buildDefaultCommand: async () => {
          if (qqBackend === "snowluma") {
            if (snowLumaPorts.error) throw new Error(snowLumaPorts.error);
            const account = this.initManager.getMessagePlatformQqAccount();
            if (!account) throw new Error("请先在消息平台配置中填写机器人 QQ 号，再启动 SnowLuma。");
            const entry = await prepareSnowLumaEntry(snowlumaRoot, account);
            this.logs.append("napcat", "system", `SnowLuma 将持续检测并自动注入 QQ ${account}，其他 QQ 不会自动注入。`);
            return [existsSync(snowlumaNode) ? snowlumaNode : "node", entry];
          }
          const qq = this.initManager.getMessagePlatformQqAccount();
          await this.initManager.ensureNapCatWebUiConfig();
          if (process.platform === "darwin" && existsSync(napcatMacLauncher)) {
            return qq ? ["/bin/bash", napcatMacLauncher, "-q", qq] : ["/bin/bash", napcatMacLauncher];
          }
          if (existsSync(napcatNode) && existsSync(napcatNodeEntry)) {
            return qq ? [napcatNode, napcatNodeEntry, "-q", qq] : [napcatNode, napcatNodeEntry];
          }
          if (process.platform === "win32" && existsSync(napcatLauncherPath)) {
            // 通过 cmd.exe 调用磁盘上的 napcat-launch.cmd（已固定 chcp 65001），
            // argv entries are passed independently and do not trigger cmd /C string quote issues.
            const args = ["/D", "/S", "/C", napcatLauncherName];
            if (qq) {
              args.push("-q", qq);
            }
            return [cmdShell, ...args];
          }
          return qq ? [napcatExe, "-q", qq] : [napcatExe];
        },
        buildDefaultCommandLine: async () => {
          if (qqBackend === "snowluma") {
            return existsSync(snowlumaNode)
              ? `${quoteCommandPart(snowlumaNode)} index.mjs`
              : "node index.mjs";
          }
          await this.initManager.ensureNapCatWebUiConfig();
          if (process.platform === "darwin" && existsSync(napcatMacLauncher)) {
            return this.applyServicePlaceholders("napcat", `/bin/bash ${quoteCommandPart(napcatMacLauncher)} -q <QQ>`);
          }
          if (existsSync(napcatNode) && existsSync(napcatNodeEntry)) {
            return this.applyServicePlaceholders("napcat", `${quoteCommandPart(napcatNode)} index.js -q <QQ>`);
          }
          return this.applyServicePlaceholders("napcat", `${quoteCommandPart(napcatExe)} -q <QQ>`);
        },
      },
    ];
  }

  private shouldUseEmbeddedTerminal(): boolean {
    return process.platform !== "win32" || this.terminalSettingsStore.get().useEmbeddedTerminal;
  }

  private startExternalTerminal(
    definition: ServiceDefinition,
    resolved: ResolvedServiceCommand,
    env: Record<string, string>,
  ): ChildProcess {
    const commandLine = `title MaiBot OneKey - ${definition.name} & chcp 65001 > nul & ${resolved.commandLine}`;
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/D", "/S", "/K", commandLine], {
      cwd: resolved.cwd,
      detached: true,
      env: createServiceEnv(Object.keys(env).length > 0 ? env : undefined),
      shell: false,
      stdio: "ignore",
      windowsHide: false,
    });

    this.externalProcesses.set(definition.id, child);
    child.once("error", (error) => this.handleExternalTerminalError(definition.id, child.pid, error));
    child.once("exit", (code, signal) => this.handleExternalTerminalExit(definition.id, child.pid, code, signal));
    child.unref();

    this.logs.append(definition.id, "system", `external terminal launched: pid=${child.pid ?? "unknown"}`);
    return child;
  }

  private handleExternalTerminalError(serviceId: ServiceId, pid: number | undefined, error: unknown): void {
    const current = this.getState(serviceId);
    if (current.terminalMode !== "external" || current.pid !== pid) {
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    this.externalProcesses.delete(serviceId);
    this.logs.append(serviceId, "system", `external terminal error: ${message}`);
    this.setState(serviceId, {
      ...current,
      status: "error",
      health: "unreachable",
      managed: false,
      desired: false,
      pid: undefined,
      error: message,
      detail: message,
      stoppedAt: Date.now(),
    });
  }

  private handleExternalTerminalExit(
    serviceId: ServiceId,
    pid: number | undefined,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const current = this.getState(serviceId);
    if (current.terminalMode !== "external" || current.pid !== pid) {
      return;
    }

    this.externalProcesses.delete(serviceId);
    const shouldRestart = Boolean(current.desired && current.status !== "stopping");
    const stoppedByRequest = current.status === "stopping" || !current.desired;
    if (!stoppedByRequest && serviceId === "maibot" && current.health !== "ready") {
      void this.pythonDependencyManager?.invalidateStartupDependencies();
    }
    this.logs.append(serviceId, "system", `external terminal exit: code=${code ?? "null"} signal=${signal ?? "null"}`);
    void this.restoreMacNapCatQqPatch(serviceId, "external terminal exited");
    this.setState(serviceId, {
      ...current,
      status: stoppedByRequest ? "stopped" : "error",
      health: "unknown",
      managed: false,
      pid: undefined,
      terminalMode: undefined,
      error: stoppedByRequest ? undefined : shouldRestart ? undefined : `外部终端异常退出: ${code ?? "unknown"}`,
      detail: stoppedByRequest
        ? "外部终端已停止"
        : shouldRestart
          ? `外部终端退出，准备自动重启: ${code ?? "unknown"}`
          : `外部终端异常退出: ${code ?? "unknown"}`,
      stoppedAt: Date.now(),
    });

    if (shouldRestart) {
      this.scheduleRestart(serviceId);
    }
  }

  private async stopExternalTerminal(
    definition: ServiceDefinition,
    state: ServiceState,
    force: boolean,
  ): Promise<ServiceDescriptor> {
    if (!state.pid) {
      return this.toDescriptor(definition, state);
    }

    this.clearRestartTimer(state);
    this.setState(definition.id, {
      ...state,
      status: "stopping",
      desired: false,
      detail: force ? "正在强制结束外部 Windows 终端进程树" : "正在停止外部 Windows 终端进程树",
    });
    this.logs.append(definition.id, "system", force ? "external terminal force kill requested" : "external terminal stop requested");

    try {
      await killWindowsProcessTree(state.pid, force);
    } catch (error) {
      this.logs.append(definition.id, "system", `external terminal stop failed: ${String(error)}`);
    }

    await this.restoreMacNapCatQqPatch(definition.id, force ? "external terminal force kill requested" : "external terminal stop requested");
    this.externalProcesses.delete(definition.id);
    this.setState(definition.id, {
      ...this.getState(definition.id),
      status: "stopped",
      health: "unknown",
      managed: false,
      desired: false,
      pid: undefined,
      terminalMode: undefined,
      error: undefined,
      detail: "外部终端已停止",
      stoppedAt: Date.now(),
    });
    return this.toDescriptor(definition, this.getState(definition.id));
  }

  private async waitUntilReady(definition: ServiceDefinition): Promise<void> {
    if (definition.readyPorts.length === 0) {
      return;
    }

    const initial = this.getState(definition.id);
    const ready = await this.areReadyPortsOpen(definition, STARTUP_HEALTH_TIMEOUT_MS);
    const state = this.getState(definition.id);
    if (state.status !== "running" || state.pid !== initial.pid || state.ptySessionId !== initial.ptySessionId || state.startedAt !== initial.startedAt) {
      return;
    }

    const dynamicUrl = await this.resolveServiceUrl(definition.id, definition.url);
    if (this.getState(definition.id) !== state) return;
    // A listening Host is not yet a healthy Bot. Keep the existing startup
    // budget until full verification succeeds; refresh still reports a real
    // failure after the deadline, and steady-state probes get no grace.
    const initializing = !ready && Date.now() < (state.startupHealthDeadline ?? 0);
    this.setState(definition.id, {
      ...state,
      hostUiReady: state.hostUiReady || (ready && definition.id === "maibot" && this.hostCapable && this.isMacWorkspace()),
      health: ready ? "ready" : initializing ? "checking" : "unreachable",
      startupHealthDeadline: ready ? undefined : state.startupHealthDeadline,
      healthFailures: ready ? 0 : (state.healthFailures ?? 0) + 1,
      detail: ready ? (definition.id==="maibot"&&this.isMacWorkspace() ? this.usesHostControls(state) ? "Host Dashboard 已就绪，Bot 状态另行显示" : "Host及预期Bot完整健康检查通过" : "服务端口可访问") : initializing ? (this.isMacWorkspace() ? this.usesHostControls(state) ? "正在等待 Host Dashboard 完成初始化" : "正在等待 Host 与预期 Bot 完成初始化" : "正在等待 MaiBot 完成初始化") : this.workspaceHealth?.error ?? "PTY 已启动，但端口暂不可访问",
      dynamicUrl,
    });
    if (definition.id === "maibot") await this.refreshMaiBotInstances();
  }

  private async areReadyPortsOpen(definition: ServiceDefinition, timeoutMs?: number): Promise<boolean> {
    if (definition.readyPorts.length === 0) {
      return true;
    }

    const results = await Promise.all(
      definition.readyPorts.map((port) => (timeoutMs ? waitForPort(port, timeoutMs, definition.readyHost) : probePort(port, definition.readyHost))),
    );
    if(!results.every(Boolean))return false;
    if(definition.id==="maibot"&&this.isMacWorkspace()) {
      const service = this.getState("maibot");
      const state=readMaiBotDeployment(this.paths.maibotRoot)!;
      if(this.workspaceHealth?.generation!==state.generation)this.workspaceHealth={generation:state.generation,verify:createLiveWorkspaceVerifier(this.paths,()=>this.initManager.readMaiBotWebUiEndpointSync().url,()=>readActiveWorkspaceBots(this.paths.maibotRoot,this.pythonDependencyManager!.getPythonPath()))};
      const health = this.workspaceHealth;
      try {
        await this.assertMaiBotListenerOwned();
        if (this.getState("maibot") !== service) return false;
        if (this.usesHostControls(service)) {
          await assertWorkspaceDashboardAvailable(() => this.initManager.readMaiBotWebUiEndpointSync().url);
        } else await health.verify(state.packageVersion);
        if (this.getState("maibot") !== service || this.workspaceHealth !== health) return false;
        health.error=undefined;return true;
      }
      catch(error){if(this.workspaceHealth === health)health.error=String(error);return false;}
    }
    return true;
  }

  private async assertPortsFree(definition: ServiceDefinition): Promise<void> {
    for (const port of definition.conflictPorts) {
      if (await probePort(port)) {
        this.setState(definition.id, {
          ...this.getState(definition.id),
          health: "conflict",
          status: "error",
          error: `端口 ${port} 已被占用`,
          detail: `端口 ${port} 已被外部进程占用，请停止占用进程后重试`,
        });
        throw new Error(`端口 ${port} 已被占用，请停止占用进程后重试`);
      }
    }
  }

  private assertRequiredPaths(definition: ServiceDefinition, paths: string[]): void {
    const missing = paths.find((path) => !existsSync(path));
    if (!missing) {
      return;
    }

    this.setState(definition.id, {
      ...this.getState(definition.id),
      status: "error",
      health: "unreachable",
      error: `缺少必要路径: ${missing}`,
      detail: `缺少必要路径: ${missing}`,
    });
    throw new Error(`缺少必要路径: ${missing}`);
  }

  private async resolveStartCommand(definition: ServiceDefinition): Promise<ResolvedServiceCommand> {
    const override = await this.commandStore.get(definition.id);
    const cwd = definition.cwd;
    const commandLine = override?.commandLine ? normalizeCommandLine(override.commandLine) : undefined;
    if (commandLine) {
      const executablePath = extractLeadingExecutablePath(commandLine);
      return {
        cwd,
        commandLine: await this.applyServicePlaceholders(definition.id, commandLine),
        requiredPaths: executablePath ? [cwd, executablePath] : [cwd],
        customized: true,
      };
    }

    const command = definition.buildDefaultCommand ? await definition.buildDefaultCommand() : undefined;
    return {
      cwd,
      command,
      commandLine: command ? command.map(quoteCommandPart).join(" ") : await definition.buildDefaultCommandLine(),
      requiredPaths: [...definition.defaultRequiredPaths, cwd],
      customized: false,
    };
  }

  private async getCommandConfig(definition: ServiceDefinition): Promise<ServiceCommandConfig> {
    if (definition.id === "maibot" && this.hostCapable) {
      const { commandLine, cwd } = this.resolveHostStartCommand(definition);
      return {
        serviceId: definition.id, serviceName: definition.name, cwd, commandLine,
        defaultCwd: cwd, defaultCommandLine: commandLine, customized: false,
      };
    }
    const override = await this.commandStore.get(definition.id);
    const defaultCommandLine = definition.displayDefaultCommandLine
      ? await definition.displayDefaultCommandLine()
      : await definition.buildDefaultCommandLine();

    return {
      serviceId: definition.id,
      serviceName: definition.name,
      cwd: definition.cwd,
      commandLine: override?.commandLine?.trim() || defaultCommandLine,
      defaultCwd: definition.cwd,
      defaultCommandLine,
      customized: Boolean(override?.commandLine?.trim()),
    };
  }

  private async applyServicePlaceholders(serviceId: ServiceId, commandLine: string): Promise<string> {
    if (serviceId !== "napcat" || !commandLine.includes("<QQ>")) {
      return commandLine;
    }

    const qq = this.initManager.getMessagePlatformQqAccount();
    return commandLine
      .replace(/(["'])<QQ>\1/gu, qq ? quoteCommandPart(qq) : "")
      .replace(/<QQ>/gu, qq ? quoteCommandPart(qq) : "")
      .replace(/\s+/gu, " ")
      .trim();
  }

  private async resolveServiceUrl(serviceId: ServiceId, fallback: string): Promise<string> {
    if (serviceId === "napcat") {
      if (this.initManager.getQqBackendSync() === "snowluma") {
        return this.snowLumaWebuiAuth.resolveUrl(fallback);
      }
      return this.resolveNapCatUrl(fallback);
    }
    if (serviceId === "maibot") {
      return this.resolveMaiBotUrl(fallback);
    }
    return fallback;
  }

  async readQqWebuiTokens(): Promise<{ napcat?: string; snowluma?: string }> {
    const [napcat, snowlumaUrl] = await Promise.all([
      this.initManager.readNapCatWebUiToken(),
      this.snowLumaWebuiAuth.resolveUrl("http://127.0.0.1:5099/"),
    ]);
    return {
      napcat: napcat.token,
      snowluma: new URL(snowlumaUrl).searchParams.get("token") ?? undefined,
    };
  }

  async saveSnowLumaWebuiPassword(password: string): Promise<void> {
    if (this.snowLumaPasswordSaveInProgress) throw new Error("正在保存 SnowLuma WebUI 密码，请稍后重试。");
    this.snowLumaPasswordSaveInProgress = true;
    try {
      const state = this.getState("napcat");
      if (this.initManager.getQqBackendSync() === "snowluma"
        && (state.managed || state.desired || ["starting", "running", "stopping"].includes(state.status))) {
        throw new Error("请先停止 SnowLuma，再保存 WebUI 密码。");
      }
      const runtime = await readFile(join(this.paths.snowlumaRoot, "config", "runtime.json"), "utf8")
        .then((text) => JSON.parse(text)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return {};
        });
      const port = Number(runtime.webuiPort || 5099);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SnowLuma WebUI 端口配置无效。");
      const occupied = await Promise.all([probePort(port), probePort(port, "::1")]);
      if (occupied.some(Boolean)) throw new Error(`SnowLuma WebUI 端口 ${port} 正在使用，请先停止服务再保存密码。`);
      await this.snowLumaWebuiAuth.savePassword(password);
      this.logs.append("napcat", "system", "SnowLuma WebUI 密码与自动登录凭据已更新。");
    } finally {
      this.snowLumaPasswordSaveInProgress = false;
    }
  }

  private async resolveNapCatUrl(fallback: string): Promise<string> {
    try {
      const { token } = await this.initManager.readNapCatWebUiToken();
      if (!token) {
        return fallback;
      }
      const target = new URL(fallback);
      target.pathname = "/webui/web_login";
      target.search = "";
      target.searchParams.set("token", token);
      return target.toString();
    } catch {
      // Any read error falls back to the normal login page, avoiding a blocked main panel.
      return fallback;
    }
  }

  /**
   * MaiBot Core WebUI supports direct login through `/auth?token=<access_token>`.
   * If webui.json has not been generated or fields are missing, return the root URL for normal login.
   */
  private async resolveMaiBotUrl(fallback: string): Promise<string> {
    // macOS authenticates the embedded session using an HttpOnly cookie in the
    // main process. Never distribute its credential through URL snapshots.
    if (process.platform === "darwin") return fallback;
    try {
      const { token } = await this.initManager.readMaiBotWebUiToken();
      if (!token) {
        return fallback;
      }
      const base = fallback.replace(/\/+$/u, "");
      return `${base}/auth?token=${encodeURIComponent(token)}`;
    } catch {
      return fallback;
    }
  }

  private attachLivePtySessions(): void {
    for (const session of this.pty.list()) {
      const serviceId = serviceIdFromSession(session.id);
      if (!serviceId || !isLivePtyStatus(session.status)) {
        continue;
      }

      const definition = this.getDefinition(serviceId);
      const state = this.getState(serviceId);
      if (state.managed && state.ptySessionId === session.id) {
        continue;
      }

      this.setState(serviceId, {
        ...state,
        status: "running",
        health: definition.readyPorts.length > 0 ? "checking" : "ready",
        managed: true,
        desired: state.desired ?? true,
        pid: session.pid,
        terminalMode: "embedded",
        ptySessionId: session.id,
        command: session.command,
        cwd: session.cwd,
        detail: `\u5df2\u9644\u52a0\u5230\u540e\u53f0 PTY\uff0cPID ${session.pid ?? "\u672a\u77e5"}`,
        startedAt: state.startedAt ?? session.startedAt,
      });
    }
  }

  private reconcileExitedPtySessions(): void {
    const sessions = new Map(this.pty.list().map((session) => [session.id, session]));

    for (const definition of this.definitions) {
      const state = this.getState(definition.id);
      if (!state.ptySessionId || state.status === "stopped" || state.status === "error") {
        continue;
      }

      const session = sessions.get(state.ptySessionId);
      if (!session || session.status === "starting" || session.status === "running" || session.status === "stopping") {
        continue;
      }

      const stoppedByRequest = state.status === "stopping" || !state.desired;
      void this.restoreMacNapCatQqPatch(definition.id, "pty session reconciled as exited");
      this.setState(definition.id, {
        ...state,
        status: stoppedByRequest ? "stopped" : "error",
        health: "unknown",
        managed: false,
        desired: stoppedByRequest ? false : state.desired,
        pid: undefined,
        ptySessionId: undefined,
        error: stoppedByRequest ? undefined : (session.error ?? `进程异常退出: ${session.exitCode ?? "未知"}`),
        detail: stoppedByRequest ? "已停止" : `进程异常退出: ${session.exitCode ?? "未知"}`,
        stoppedAt: session.endedAt ?? Date.now(),
      });
    }
  }

  private handlePtyData(event: PtyDataEvent): void {
    const serviceId = serviceIdFromSession(event.sessionId);
    if (!serviceId) {
      return;
    }

    let buffered = `${this.logLineBuffers.get(serviceId) ?? ""}${event.data}`;
    buffered = buffered.replace(/\r(?!\n)/gu, "\n");
    const lines = buffered.split(/\n/u);
    this.logLineBuffers.set(serviceId, lines.pop() ?? "");

    for (const line of lines) {
      if (line.length > 0) {
        if (serviceId === "napcat" && this.initManager.getQqBackendSync() === "snowluma") {
          this.snowLumaWebuiAuth.captureOutput(line);
        }
        this.logs.append(serviceId, "stdout", line);
      }
    }
  }

  private handlePtyExit(event: PtyExitEvent): void {
    const serviceId = serviceIdFromSession(event.sessionId);
    if (!serviceId) {
      return;
    }

    const remaining = this.logLineBuffers.get(serviceId);
    if (remaining) {
      this.logs.append(serviceId, "stdout", remaining);
      this.logLineBuffers.delete(serviceId);
    }

    const current = this.getState(serviceId);
    if (current.ptySessionId !== event.sessionId) {
      return;
    }

    this.clearStopTimer(current);
    const shouldRestart = Boolean(current.desired && current.status !== "stopping");
    const stoppedByRequest = current.status === "stopping" || !current.desired;
    if (!stoppedByRequest && serviceId === "maibot" && current.health !== "ready") {
      void this.pythonDependencyManager?.invalidateStartupDependencies();
    }
    this.logs.append(serviceId, "system", `exit: code=${event.exitCode} signal=${event.signal ?? "null"}`);
    void this.restoreMacNapCatQqPatch(serviceId, "pty exited");
    this.setState(serviceId, {
      ...current,
      status: stoppedByRequest ? "stopped" : "error",
      health: "unknown",
      managed: false,
      pid: undefined,
      ptySessionId: undefined,
      detail: stoppedByRequest
        ? "已停止"
        : shouldRestart
          ? `进程退出，准备自动重启: ${event.exitCode}`
          : `进程异常退出: ${event.exitCode}`,
      error: stoppedByRequest ? undefined : shouldRestart ? undefined : `Process exited unexpectedly: ${event.exitCode}`,
      stoppedAt: Date.now(),
    });

    if (shouldRestart) {
      this.scheduleRestart(serviceId);
    }
  }

  private handlePtyError(event: PtyErrorEvent): void {
    const serviceId = serviceIdFromSession(event.sessionId);
    if (!serviceId) {
      return;
    }

    this.logs.append(serviceId, "system", `pty error: ${event.message}`);
    this.setState(serviceId, {
      ...this.getState(serviceId),
      status: "error",
      health: "unreachable",
      managed: false,
      desired: false,
      pid: undefined,
      error: event.message,
      detail: event.message,
      stoppedAt: Date.now(),
    });
  }

  private handlePtySnapshot(snapshot: PtySessionSnapshot): void {
    const serviceId = serviceIdFromSession(snapshot.id);
    if (!serviceId) {
      return;
    }

    const state = this.getState(serviceId);
    if (state.ptySessionId !== snapshot.id) {
      return;
    }

    if (snapshot.status === "exited" || snapshot.status === "error") {
      const stoppedByRequest = state.status === "stopping" || !state.desired;
      void this.restoreMacNapCatQqPatch(serviceId, "pty snapshot exited");
      this.setState(serviceId, {
        ...state,
        status: stoppedByRequest ? "stopped" : "error",
        health: "unknown",
        managed: false,
        desired: stoppedByRequest ? false : state.desired,
        pid: undefined,
        ptySessionId: undefined,
        error: stoppedByRequest ? undefined : (snapshot.error ?? `进程异常退出: ${snapshot.exitCode ?? "未知"}`),
        detail: stoppedByRequest ? "已停止" : `进程异常退出: ${snapshot.exitCode ?? "未知"}`,
        stoppedAt: snapshot.endedAt ?? Date.now(),
      });
      return;
    }

    // A PTY resize can arrive while the Host is draining via its control
    // channel. Only a terminal exit/error can end a pending service stop.
    if (state.status === "stopping") return;
    this.setState(serviceId, {
      ...state,
      pid: snapshot.pid,
      command: snapshot.command,
      managed: isLivePtyStatus(snapshot.status),
      status: snapshot.status === "starting" ? "starting" : snapshot.status === "running" ? "running" : state.status,
    });
  }

  private setState(serviceId: ServiceId, state: ServiceState): void {
    this.clearStopTimer(this.getState(serviceId));
    this.states.set(serviceId, state);
    this.emit("snapshot", this.snapshot());
  }

  private clearStopTimer(state: ServiceState): void {
    if (!state.stopTimer) {
      return;
    }

    clearTimeout(state.stopTimer);
    state.stopTimer = undefined;
  }

  private clearRestartTimer(state: ServiceState): void {
    if (!state.restartTimer) {
      return;
    }

    clearTimeout(state.restartTimer);
    state.restartTimer = undefined;
  }

  private scheduleRestart(serviceId: ServiceId): void {
    const definition = this.getDefinition(serviceId);
    const state = this.getState(serviceId);
    const restartAttempts = (state.restartAttempts ?? 0) + 1;

    if (restartAttempts > MAX_RESTART_ATTEMPTS) {
      this.setState(serviceId, {
        ...state,
        desired: false,
        restartAttempts,
        status: "error",
        health: "unreachable",
        error: `自动重启超过 ${MAX_RESTART_ATTEMPTS} 次，已停止守护`,
        detail: `自动重启超过 ${MAX_RESTART_ATTEMPTS} 次，已停止守护`,
      });
      return;
    }

    this.clearRestartTimer(state);
    const restartTimer = setTimeout(() => {
      const current = this.getState(serviceId);
      if (current.restartTimer !== restartTimer || !current.desired || current.status !== "stopped") return;
      current.restartTimer = undefined;
      void this.start(serviceId, false, current.hostOnly ? "host" : undefined).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logs.append(serviceId, "system", `restart failed: ${message}`);
        this.setState(serviceId, {
          ...this.getState(serviceId),
          status: "error",
          health: "unreachable",
          error: message,
          detail: message,
        });
      });
    }, RESTART_DELAY_MS);

    this.setState(serviceId, {
      ...state,
      desired: true,
      restartAttempts,
      restartTimer,
      status: "stopped",
      health: "checking",
      managed: false,
      pid: undefined,
      detail: `${definition.name} \u5f02\u5e38\u9000\u51fa\uff0c${Math.round(RESTART_DELAY_MS / 1000)} \u79d2\u540e\u81ea\u52a8\u91cd\u542f (${restartAttempts}/${MAX_RESTART_ATTEMPTS})`,
    });
  }

  private getDefinition(serviceId: ServiceId): ServiceDefinition {
    const definition = this.definitions.find((item) => item.id === serviceId);
    if (!definition) {
      throw new Error(`Unknown service: ${serviceId}`);
    }
    return definition;
  }

  private getState(serviceId: ServiceId): ServiceState {
    const state = this.states.get(serviceId);
    if (!state) {
      throw new Error(`Unknown service status: ${serviceId}`);
    }
    return state;
  }

  private toDescriptor(definition: ServiceDefinition, state: ServiceState): ServiceDescriptor {
    return {
      legacyDataToolsProblem: definition.id === "maibot" ? this.initManager.getLegacyDataToolsProblem() : undefined,
      hostTransfersCoordinated: definition.id === "maibot" && this.isMacWorkspace() && hasManagedArchiveBoundary(state, join(this.paths.runtimeRoot, "../macos-update/host-entry.py")) || undefined,
      support: definition.id === "napcat" ? componentPolicy(this.initManager.platform).protocolSupport : "supported",
      id: definition.id,
      name: definition.name,
      port: definition.port,
      ports: definition.ports,
      url: state.dynamicUrl ?? definition.url,
      status: state.status,
      health: state.health,
      managed: state.managed,
      desired: state.desired,
      restartAttempts: state.restartAttempts,
      pid: state.pid,
      terminalMode: state.terminalMode,
      detail: definition.id === "napcat" && componentPolicy(this.initManager.platform).coreOnly ? componentPolicy(this.initManager.platform).reason : state.detail,
      cwd: state.cwd ?? definition.cwd,
      command: state.command,
      logPath: this.logs.getServiceLogPath(definition.id),
      startedAt: state.startedAt,
      stoppedAt: state.stoppedAt,
      error: state.error,
      ...(definition.id === "maibot" && this.hostCapable ? {
        maibotHost: { instance: state.status === "running" && state.health === "ready" && this.usesHostControls(state) ? this.selectedMaiBotInstance() : null },
      } : {}),
    };
  }
}
