import { assertTrustedRenderer, externalHttpUrl } from "../security-policy";
import { setNativeFullscreen, WindowOperationQueue } from "../native-fullscreen";
import {
  app,
  autoUpdater,
  BrowserWindow,
  dialog,
  ipcMain,
  screen,
  session,
  shell,
} from "electron";
import { spawn } from "node:child_process";
import { componentPolicy, UnsupportedPlatformFeatureError } from "../services/component-policy";
import { assertMacUpdatePath, MacCompatibilityPolicy } from "../services/macos-compatibility-policy";
import { maiBotUpdateErrorSummary } from "../../shared/maibot-update-error";
import { createLiveCoreVerifier, verifyLiveCore } from "../services/macos-live-health";
import { createLiveWorkspaceVerifier } from "../services/macos-live-workspace-health";
import { workspaceDeployment } from "../services/macos-runtime-layout";
import { checkMacWorkspace } from "../services/macos-workspace-update";
import { completeMacActivation, macActivationBots, macActivationProgress, type MacActivationWorkspace } from "../services/macos-activation";
import { readActiveWorkspaceBots } from "../services/macos-workspace-layout";
import { persistenceProblem } from "../services/deployment-recovery";
import { InstanceRegistry } from "../services/instance-registry";
import { MacDataImport } from "../services/macos-data-import";
import { instanceRelaunchOptions } from "../services/instance-relaunch";
import { repairCorePortConflicts } from "../services/core-listener-ports";
import { DEV_RESTART_FILE_ENV } from "../../shared/development-restart";
import type { InstanceCreateRequest } from "../../shared/contracts";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { fetchMirrorManifest, isOfficialLauncherDownloadUrl, withDownloadFallback } from "../services/launcher-update-mirror";
import { resolveMaiBotUpdateTarget } from "../../shared/maibot-update-target";
import { isWindowsLongPathError } from "../../shared/windows-long-path";
import { enableWindowsLongPaths, windowsLongPathsEnabled } from "../services/windows-long-path";
import { readSnowLumaVersion } from "../services/snowluma-version";
import { LauncherAutoStart, LauncherStartupCoordinator, readOpenAtLogin, saveOpenAtLogin } from "../services/launcher-startup";
import { createWriteStream, existsSync, writeFileSync, type WriteStream } from "node:fs";
import {
  mkdir,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import {
  basename,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type {
  CloseAction,
  AppIconId,
  AppIconSettings,
  DesktopSnapshot,
  InitRepairResult,
  InitState,
  LauncherUiSettings,
  LauncherUpdateApplyResult,
  LauncherUpdateDownloadProgress,
  LauncherUpdateInfo,
  LauncherResetResult,
  LogEntry,
  MaiBotBackupExportResult,
  MaiBotBackupImportResult,
  MaiBotBackupProgress,
  MaiBotConfigFileName,
  MaiBotConfigImportResult,
  MaiBotDataImportResult,
  MaiBotDataResetResult,
  MaiBotStorageCleanupResult,
  MaiBotStorageCleanupTarget,
  MaiBotStorageStats,
  MaiBotUpdateInfo,
  MaiBotModuleUpdateProgress,
  ManagedPythonPackageName,
  ModuleRuntimeVersions,
  ModuleUpdateResult,
  NetworkProxySettings,
  ModuleTagOption,
  ModuleUpdateTarget,
  PythonEnvironmentState,
  PythonPackageSourcePreset,
  PythonPackageInstallRequest,
  PythonPackageInstallResult,
  PythonPackageVersionList,
  QqBackend,
  QqAccountSetupRequest,
  RuntimePaths,
  RuntimeResourcePathChangeResult,
  RuntimeResourcePathKey,
  ResourcePathMode,
  ResourcePathPlan,
  ResourcePathProgress,
  ServiceCommandUpdate,
  ServiceDescriptor,
  ServiceId,
  ServiceStartupSettings,
  SourceSettings,
  SourceSettingsUpdate,
  SystemPerformanceSnapshot,
  StartupAgreementDismissResult,
  StartupAgreementState,
  TerminalSettings,
  WindowResizeEdge,
  WindowState,
} from "../../shared/contracts";
import { InitManager } from "../services/init-manager";
import { activePythonEnvironmentRoot, readMaiBotDeployment } from "../services/maibot-deployment-state";
import type { AppIconManager } from "../services/app-icon-manager";
import { LogStore } from "../services/log-store";
import { createWebuiSessionSync } from "../services/webui-session";
import { LauncherUiSettingsManager } from "../services/launcher-ui-settings-manager";
import { getLauncherUpdateDownloadRoot } from "../services/launcher-update-cleanup";
import { inspectMacUpdateIdentity, MacLauncherUpdater } from "../services/macos-launcher-update";
import { ModuleUpdater } from "../services/module-updater";
import { NetworkProxyManager } from "../services/network-proxy-manager";
import { PythonDependencyManager } from "../services/python-dependency-manager";
import { ResourceLocationManager } from "../services/resource-location-manager";
import { ServiceManager, type MaiBotHostRunState } from "../services/service-manager";
import { defaultServiceStartupSettings } from "../services/service-startup-defaults";
import { SourceSettingsManager } from "../services/source-settings-manager";
import {
  getWindowWorkAreaBounds,
  isWindowVisuallyMaximized,
} from "../window-state";
import { getMiniWindowBounds } from "../mini-window-bounds";

let previousCpuSample: { idle: number; total: number } | null = null;

const LAUNCHER_SETTING_FILES = [
  "resource-paths.json",
  "resource-location.json",
  "service-commands.json",
  "runtime-paths.json",
  "terminal-settings.json",
  "service-startup-settings.json",
  "qq-backend.json",
  "message-platform.json",
  "module-sources.json",
  "maibot-update-selection.json",
  "python-dependency-source.json",
  "source-settings.json",
  "network-proxy.json",
  "launcher-ui-settings.json",
  "app-icon-settings.json",
  "qq-component-upgrade-state.json",
];
const LAUNCHER_RUNTIME_DIRECTORIES = ["modules", "python-env", "python-overrides", "logs"];
const RETIRED_ENTRY_DIRECTORY = ".reset-pending-delete";
const REMOVE_RETRY_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 8,
  retryDelay: 250,
} as const;
const NORMAL_MINIMUM_SIZE = { width: 1000, height: 680 };
const NORMAL_DEFAULT_SIZE = { width: 1100, height: 720 };
const NORMAL_RESTORE_MARGIN = 48;
const WINDOW_RESIZE_EDGES = new Set<WindowResizeEdge>([
  "top",
  "right",
  "bottom",
  "left",
  "top-left",
  "top-right",
  "bottom-right",
  "bottom-left",
]);
const MAIBOT_WEBVIEW_PARTITION = "persist:maibot-webui";
const ONEKEY_LATEST_RELEASE_API_URL =
  "https://api.github.com/repos/Mai-with-u/MaiBotOneKey/releases/latest";
const ONEKEY_RELEASES_API_URL =
  "https://api.github.com/repos/Mai-with-u/MaiBotOneKey/releases?per_page=100";
const ONEKEY_RELEASE_SOURCE = "Mai-with-u/MaiBotOneKey";
const MAIBOT_UPDATE_SELECTION_FILE = "maibot-update-selection.json";

interface GitHubReleaseAsset {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
  fallback_download_url?: string;
  sha256?: string;
}

interface GitHubReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  html_url?: unknown;
  body?: unknown;
  prerelease?: unknown;
  draft?: unknown;
  assets?: unknown;
}

interface LauncherUpdateInternalInfo extends LauncherUpdateInfo {
  downloadUrl?: string;
  fallbackDownloadUrl?: string;
  sha256?: string;
}

interface LauncherUpdateDownloadResult {
  installerPath: string;
  receivedBytes: number;
  totalBytes?: number;
}

type LauncherUpdateDownloadProgressCallback = (
  progress: LauncherUpdateDownloadProgress,
) => void;

interface RegisterAppIpcOptions {
  paths: RuntimePaths;
  initManager: InitManager;
  moduleUpdater: ModuleUpdater;
  networkProxyManager: NetworkProxyManager;
  launcherUiSettingsManager: LauncherUiSettingsManager;
  pythonDependencyManager: PythonDependencyManager;
  sourceSettingsManager: SourceSettingsManager;
  resourceLocationManager: ResourceLocationManager;
  serviceManager: ServiceManager;
  logStore: LogStore;
  appIconManager: AppIconManager;
  applyAppIcon: () => void;
  getMainWindow: () => BrowserWindow | null;
  requestQuit: () => void;
  requestQuitForLauncherUpdate: () => void;
  showMainWindow: () => void;
  rendererUrl: string;
  isQuitting: () => boolean;
}

interface WindowResizeState {
  edge: WindowResizeEdge;
  startScreenX: number;
  startScreenY: number;
  bounds: Electron.Rectangle;
}

export interface RegisteredAppIpcDisposables {
  dispose: () => void;
  toggleFullscreen: () => Promise<WindowState>;
  leaveFullscreen: () => Promise<WindowState>;
  toggleMaximize: () => Promise<WindowState>;
  normalWindowBounds: () => Electron.Rectangle | undefined;
  cancelBackupOperation: () => void;
  cancelUpdateForQuit: () => void;
  importCompatibilityPolicy: () => Promise<void>;
}

function readWindowState(
  window: BrowserWindow | null,
  isShellMaximized = false,
): WindowState {
  if (!window || window.isDestroyed()) {
    return {
      isMaximized: false,
      isFullScreen: false,
      isFocused: false,
    };
  }

  return {
    isMaximized: !window.isFullScreen() && (isShellMaximized || isWindowVisuallyMaximized(window)),
    isFullScreen: window.isFullScreen(),
    isFocused: window.isFocused(),
  };
}

function isRuntimeBusy(service: ServiceDescriptor): boolean {
  return (
    service.status === "starting" ||
    service.status === "running" ||
    service.status === "stopping"
  );
}

function isLauncherUpdateBlockedService(service: ServiceDescriptor): boolean {
  return (
    service.id === "maibot" ||
    service.id === "napcat"
  ) && (isRuntimeBusy(service) || Boolean(service.managed));
}

async function assertLauncherUpdateAllowed(serviceManager: ServiceManager): Promise<void> {
  await serviceManager.refresh();
  const busyService = serviceManager.snapshot().find(isLauncherUpdateBlockedService);
  if (!busyService) {
    return;
  }

  const serviceName = busyService.id === "maibot" ? "MaiBot Core" : busyService.name || "QQ 后端";
  throw new Error(`请先停止 ${serviceName}，再更新一键包。`);
}

function normalizePathForCompare(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return normalizePathForCompare(left) === normalizePathForCompare(right);
}

function isPathInside(parent: string, child: string): boolean {
  const resolvedParent = resolve(parent);
  const resolvedChild = resolve(child);
  const diff = relative(resolvedParent, resolvedChild);
  return (
    Boolean(diff) &&
    diff !== ".." &&
    !diff.startsWith(`..${sep}`) &&
    !isAbsolute(diff)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function readSystemPerformance(): SystemPerformanceSnapshot {
  const cpuList = cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpuList) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
  }

  let cpuUsagePercent: number | undefined;
  if (previousCpuSample && total > previousCpuSample.total) {
    const idleDelta = idle - previousCpuSample.idle;
    const totalDelta = total - previousCpuSample.total;
    cpuUsagePercent = Math.max(
      0,
      Math.min(100, (1 - idleDelta / totalDelta) * 100),
    );
  }
  previousCpuSample = { idle, total };

  const memoryTotalBytes = totalmem();
  const memoryFreeBytes = freemem();
  return {
    cpuCores: cpuList.length,
    cpuModel: cpuList[0]?.model ?? "Unknown CPU",
    cpuUsagePercent,
    loadAverage: loadavg(),
    memoryFreeBytes,
    memoryTotalBytes,
    memoryUsedPercent:
      memoryTotalBytes > 0
        ? ((memoryTotalBytes - memoryFreeBytes) / memoryTotalBytes) * 100
        : 0,
    uptimeSeconds: uptime(),
  };
}

function isBusyFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
}

async function removePathWithRetry(path: string): Promise<void> {
  try {
    await rm(path, REMOVE_RETRY_OPTIONS);
    return;
  } catch (error) {
    if (!isBusyFsError(error)) {
      throw error;
    }
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(500 + attempt * 500);
    try {
      await rm(path, REMOVE_RETRY_OPTIONS);
      return;
    } catch (error) {
      if (!isBusyFsError(error) || attempt === 4) {
        throw error;
      }
    }
  }
}

async function retireAndRemovePath(path: string, root: string): Promise<void> {
  try {
    await removePathWithRetry(path);
    return;
  } catch (error) {
    if (!isBusyFsError(error)) {
      throw error;
    }
  }

  const retiredRoot = join(root, RETIRED_ENTRY_DIRECTORY);
  await mkdir(retiredRoot, { recursive: true });
  const retiredPath = join(
    retiredRoot,
    `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  try {
    await rename(path, retiredPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return;
    }
    throw error;
  }

  void removePathWithRetry(retiredPath).catch(() => undefined);
}

async function removeExistingPath(path: string): Promise<string[]> {
  if (!existsSync(path)) {
    return [];
  }
  await removePathWithRetry(path);
  return [path];
}

async function clearDirectoryContents(
  root: string,
  entryNames?: string[],
): Promise<string[]> {
  if (!existsSync(root)) {
    await mkdir(root, { recursive: true });
    return [];
  }

  const entries = entryNames ?? (await readdir(root));
  const removedEntries = entries.map((entry) => join(root, entry));
  await Promise.all(
    removedEntries.map((entryPath) => retireAndRemovePath(entryPath, root)),
  );
  await mkdir(root, { recursive: true });
  return removedEntries;
}

interface ParsedVersionTag {
  tag: string;
  parts: number[];
  prerelease: boolean;
  prereleaseLabel?: string;
  prereleaseNumber?: number;
}

async function readPyprojectVersion(path: string): Promise<string | undefined> {
  try {
    const { readFile } = await import("node:fs/promises");
    const content = await readFile(path, "utf8");
    return content.match(/^\s*version\s*=\s*["']([^"']+)["']/mu)?.[1];
  } catch {
    return undefined;
  }
}

function normalizePythonPackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, "-");
}

function normalizePythonVersion(version: string): number[] {
  const clean = version
    .trim()
    .toLowerCase()
    .replace(/^v/u, "")
    .split(/[+-]/u, 1)[0];
  return clean.split(/[._-]/u).map((part) => {
    const value = part.match(/^\d+/u)?.[0];
    return value ? Number(value) : 0;
  });
}

function comparePythonVersions(left: string, right: string): number {
  const leftParts = normalizePythonVersion(left);
  const rightParts = normalizePythonVersion(right);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index++) {
    const diff = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return left.localeCompare(right, "en-US", {
    numeric: true,
    sensitivity: "base",
  });
}

async function readPythonDistInfoVersion(
  root: string,
  packageName: string,
): Promise<string | undefined> {
  try {
    const { readdir, readFile } = await import("node:fs/promises");
    const expectedName = normalizePythonPackageName(packageName);
    const versions: string[] = [];
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) {
        continue;
      }
      const metadata = await readFile(
        join(root, entry.name, "METADATA"),
        "utf8",
      ).catch(() => undefined);
      if (!metadata) {
        continue;
      }
      const name = metadata.match(/^Name:\s*(.+)$/imu)?.[1]?.trim();
      if (!name || normalizePythonPackageName(name) !== expectedName) {
        continue;
      }
      const version = metadata.match(/^Version:\s*(.+)$/imu)?.[1]?.trim();
      if (version) {
        versions.push(version);
      }
    }
    return versions.sort(comparePythonVersions).at(-1);
  } catch {
    return undefined;
  }
}

function parseVersionTag(tag: string): ParsedVersionTag | undefined {
  const normalized = tag.replace(/^v/iu, "");
  const match = normalized.match(
    /^(\d+(?:\.\d+){0,3})(?:[-._]?([a-z]+)\.?(\d*)?)?$/iu,
  );
  if (!match) {
    return undefined;
  }
  const prereleaseLabel = match[2]?.toLowerCase();
  const prereleaseNumber = match[3] ? Number(match[3]) : undefined;

  return {
    tag,
    parts: match[1].split(".").map((part) => Number(part)),
    prerelease: Boolean(prereleaseLabel),
    prereleaseLabel,
    prereleaseNumber,
  };
}

function prereleaseRank(label: string | undefined): number {
  switch (label) {
    case "dev":
      return 0;
    case "a":
    case "alpha":
      return 1;
    case "b":
    case "beta":
      return 2;
    case "pre":
    case "preview":
      return 3;
    case "rc":
      return 4;
    default:
      return 5;
  }
}

function compareParsedTags(
  left: ParsedVersionTag,
  right: ParsedVersionTag,
): number {
  const length = Math.max(left.parts.length, right.parts.length);
  for (let index = 0; index < length; index++) {
    const diff = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  if (left.prerelease !== right.prerelease) {
    return left.prerelease ? -1 : 1;
  }
  if (left.prerelease && right.prerelease) {
    const rankDiff =
      prereleaseRank(left.prereleaseLabel) -
      prereleaseRank(right.prereleaseLabel);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const numberDiff =
      (left.prereleaseNumber ?? 0) - (right.prereleaseNumber ?? 0);
    if (numberDiff !== 0) {
      return numberDiff;
    }
  }
  return left.tag.localeCompare(right.tag, "en-US", {
    numeric: true,
    sensitivity: "base",
  });
}

function compareVersionTags(
  left: string | undefined,
  right: string | undefined,
): number {
  const parsedLeft = left ? parseVersionTag(left) : undefined;
  const parsedRight = right ? parseVersionTag(right) : undefined;
  if (parsedLeft && parsedRight) {
    return compareParsedTags(parsedLeft, parsedRight);
  }
  return (left ?? "").localeCompare(right ?? "", "en-US", {
    numeric: true,
    sensitivity: "base",
  });
}

function releaseTagToVersion(tag: string | undefined): string | undefined {
  return tag?.trim().replace(/^v/iu, "") || undefined;
}

function versionAsTag(version: string | undefined): string | undefined {
  const trimmed = version?.trim();
  if (!trimmed) {
    return undefined;
  }
  return /^v/iu.test(trimmed) ? trimmed : `v${trimmed}`;
}

function launcherUpdatePackageLabel(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") {
    return "macOS DMG 安装包";
  }
  if (platform === "win32") {
    return "Windows 安装包";
  }
  return "当前平台安装包";
}

function launcherUpdateDefaultFileName(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") {
    return "MaiBot-OneKey-update.dmg";
  }
  if (platform === "win32") {
    return "MaiBot-OneKey-update.exe";
  }
  return "MaiBot-OneKey-update";
}

function launcherAssetArchNames(arch: string): string[] {
  if (arch === "arm64") {
    return ["arm64", "aarch64"];
  }
  if (arch === "x64") {
    return ["x64", "x86_64", "amd64"];
  }
  return [arch.toLowerCase()];
}

function scoreLauncherUpdateAsset(
  asset: GitHubReleaseAsset,
  platformNames: string[],
  arch: string,
): number {
  const name = String(asset.name ?? "").toLowerCase();
  const archNames = launcherAssetArchNames(arch);
  let score = 0;
  if (platformNames.some((platformName) => name.includes(platformName))) {
    score += 20;
  }
  if (archNames.some((archName) => name.includes(archName))) {
    score += 10;
  }
  if (name.includes("universal")) {
    score += 5;
  }
  return score;
}

function selectBestLauncherUpdateAsset(
  assets: GitHubReleaseAsset[],
  platformNames: string[],
  arch: string,
): GitHubReleaseAsset | undefined {
  return assets
    .map((asset, index) => ({
      asset,
      index,
      score: scoreLauncherUpdateAsset(asset, platformNames, arch),
    }))
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      return left.index - right.index;
    })[0]?.asset;
}

function sanitizeDownloadFileName(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const sanitized = basename(value)
    .replace(/[<>:"/\\|?*\u0000-\u001F]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[. ]+$/u, "");
  return sanitized || launcherUpdateDefaultFileName(platform);
}

function selectLauncherUpdateAsset(
  rawAssets: unknown,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): GitHubReleaseAsset | undefined {
  const assets = Array.isArray(rawAssets)
    ? rawAssets.filter((item): item is GitHubReleaseAsset => {
        return Boolean(item && typeof item === "object");
      })
    : [];
  const downloadableAssets = assets.filter((asset) => {
    const name = typeof asset.name === "string" ? asset.name.toLowerCase() : "";
    const url =
      typeof asset.browser_download_url === "string"
        ? asset.browser_download_url
        : "";
    return Boolean(name && isOfficialLauncherDownloadUrl(url));
  });

  if (platform === "darwin") {
    const dmgAssets = downloadableAssets.filter((asset) => {
      const name =
        typeof asset.name === "string" ? asset.name.toLowerCase() : "";
      return name.endsWith(".dmg");
    });
    return selectBestLauncherUpdateAsset(
      dmgAssets,
      ["mac", "darwin", "osx"],
      arch,
    );
  }

  if (platform === "win32") {
    const executableAssets = downloadableAssets.filter((asset) => {
      const name =
        typeof asset.name === "string" ? asset.name.toLowerCase() : "";
      return name.endsWith(".exe") && !name.includes("uninstaller");
    });
    return selectBestLauncherUpdateAsset(
      executableAssets,
      ["win", "windows"],
      arch,
    );
  }

  const linuxAssets = downloadableAssets.filter((asset) => {
    const name = typeof asset.name === "string" ? asset.name.toLowerCase() : "";
    return (
      name.endsWith(".appimage") ||
      name.endsWith(".deb") ||
      name.endsWith(".rpm")
    );
  });
  return selectBestLauncherUpdateAsset(linuxAssets, ["linux"], arch);
}

async function fetchLauncherReleaseNotesInRange(
  currentTag: string,
  latestTag: string,
): Promise<string | undefined> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(ONEKEY_RELEASES_API_URL, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`GitHub Releases returned HTTP ${response.status}`);
    }

    const releases = (await response.json()) as unknown;
    if (!Array.isArray(releases)) {
      return undefined;
    }

    const notes = releases
      .filter((release): release is GitHubReleasePayload => {
        if (!release || typeof release !== "object") {
          return false;
        }
        const tag = release.tag_name;
        return (
          release.draft !== true &&
          typeof tag === "string" &&
          compareVersionTags(tag, currentTag) > 0 &&
          compareVersionTags(tag, latestTag) <= 0
        );
      })
      .sort((left, right) =>
        compareVersionTags(String(right.tag_name), String(left.tag_name)),
      )
      .map((release) => {
        const tag = String(release.tag_name);
        const title =
          typeof release.name === "string" && release.name.trim()
            ? release.name.trim()
            : tag;
        const body =
          typeof release.body === "string" && release.body.trim()
            ? release.body.trim()
            : "此版本没有填写更新说明。";
        return `## ${title}\n\n${body}`;
      });

    return notes.length > 1 ? notes.join("\n\n---\n\n") : undefined;
  } finally {
    clearTimeout(timeout);
  }
}

function releaseBody(release: GitHubReleasePayload): string | undefined {
  return typeof release.body === "string" && release.body.trim()
    ? release.body.trim()
    : undefined;
}

function releaseTitle(
  release: GitHubReleasePayload,
  fallbackTag: string,
): string {
  return typeof release.name === "string" && release.name.trim()
    ? release.name.trim()
    : fallbackTag;
}

async function fetchMaiBotReleaseByTag(
  tag: string,
): Promise<GitHubReleasePayload | undefined> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const url = `https://api.github.com/repos/Mai-with-u/MaiBot/releases/tags/${encodeURIComponent(tag)}`;
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    });
    if (response.status === 404) {
      return undefined;
    }
    if (!response.ok) {
      throw new Error(`GitHub Release returned HTTP ${response.status}`);
    }

    const release = (await response.json()) as unknown;
    return release &&
      typeof release === "object" &&
      (release as GitHubReleasePayload).draft !== true &&
      typeof (release as GitHubReleasePayload).tag_name === "string"
      ? (release as GitHubReleasePayload)
      : undefined;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchOneKeyReleases(): Promise<GitHubReleasePayload[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(ONEKEY_RELEASES_API_URL, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`GitHub Releases returned HTTP ${response.status}`);
    }

    const releases = (await response.json()) as unknown;
    if (!Array.isArray(releases)) {
      return [];
    }

    return releases.filter(
      (release): release is GitHubReleasePayload =>
        Boolean(release && typeof release === "object") &&
        release.draft !== true &&
        typeof release.tag_name === "string",
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchMaiBotUpdateInfo(
  currentVersion: string | undefined,
  target: ModuleUpdateTarget,
): Promise<MaiBotUpdateInfo> {
  const currentTag = versionAsTag(currentVersion);
  const targetName = target.name.trim();
  const release = await fetchMaiBotReleaseByTag(`v${targetName}`).catch(() => undefined);
  return { currentVersion, currentTag, target, releaseName: `MaiBot ${targetName} (PyPI)`,
    releaseUrl: `https://pypi.org/project/maibot/${encodeURIComponent(targetName)}/`,
    releaseNotes: release ? releaseBody(release) : `安装 MaiBot ${targetName} 及其依赖。更新会备份配置、数据和插件，并保留上一个运行环境。`,
    available: currentVersion !== targetName, checkedAt: Date.now(), source: "PyPI" };
}

async function fetchLauncherUpdateInfo(
  currentVersion: string,
): Promise<LauncherUpdateInternalInfo> {
  let mirror = await fetchMirrorManifest().catch(() => undefined);
  if (mirror && !mirror.releases.some((release) => selectLauncherUpdateAsset(release.assets))) {
    mirror = undefined;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    let release: GitHubReleasePayload;
    if (mirror) {
      release = mirror.latest;
    } else {
      const response = await fetch(ONEKEY_LATEST_RELEASE_API_URL, {
        cache: "no-store",
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`GitHub Releases returned HTTP ${response.status}`);
      }

      release = (await response.json()) as GitHubReleasePayload;
    }
    if (release.draft === true || typeof release.tag_name !== "string") {
      throw new Error("Latest release metadata is incomplete");
    }

    const latestTag = release.tag_name;
    const currentTag = `v${currentVersion}`;
    const latestAvailable = compareVersionTags(latestTag, currentTag) > 0;
    let targetRelease = release;
    const latestAsset = selectLauncherUpdateAsset(release.assets);
    let asset = latestAsset;
    if (latestAvailable && !asset) {
      const releases = mirror?.releases ?? await fetchOneKeyReleases().catch(() => []);
      const fallbackRelease = releases
        .filter((item) => {
          const tag = String(item.tag_name);
          return compareVersionTags(tag, currentTag) > 0 && compareVersionTags(tag, latestTag) <= 0;
        })
        .sort((left, right) =>
          compareVersionTags(String(right.tag_name), String(left.tag_name))
        )
        .find((item) => Boolean(selectLauncherUpdateAsset(item.assets)));
      const fallbackAsset = fallbackRelease
        ? selectLauncherUpdateAsset(fallbackRelease.assets)
        : undefined;
      if (fallbackRelease && fallbackAsset) {
        targetRelease = fallbackRelease;
        asset = fallbackAsset;
      }
    }
    const downloadTag = typeof targetRelease.tag_name === "string" ? targetRelease.tag_name : latestTag;
    const available = Boolean(asset) && compareVersionTags(downloadTag, currentTag) > 0;
    const latestReleaseNotes =
      typeof release.body === "string" && release.body.trim()
        ? release.body.trim()
        : undefined;
    const releaseNotes = mirror ? releaseBody(targetRelease) : available
      ? ((await fetchLauncherReleaseNotesInRange(currentTag, downloadTag).catch(
          () => undefined,
        )) ?? releaseBody(targetRelease) ?? latestReleaseNotes)
      : latestReleaseNotes;
    return {
      currentVersion,
      latestTag,
      latestVersion: releaseTagToVersion(latestTag),
      downloadTag,
      downloadVersion: releaseTagToVersion(downloadTag),
      releaseName: releaseTitle(targetRelease, downloadTag),
      releaseUrl:
        typeof targetRelease.html_url === "string"
          ? targetRelease.html_url
          : "https://github.com/Mai-with-u/MaiBotOneKey/releases",
      releaseNotes,
      assetName: typeof asset?.name === "string" ? asset.name : undefined,
      assetSize: typeof asset?.size === "number" ? asset.size : undefined,
      latestAssetUnavailable: latestAvailable && !latestAsset,
      available,
      checkedAt: Date.now(),
      source: mirror ? "CNB · Mai-with-u/MaiBotOneKey" : `GitHub 官方 · ${ONEKEY_RELEASE_SOURCE}`,
      fallbackDownloadUrl: asset?.fallback_download_url,
      sha256: asset?.sha256,
      downloadUrl:
        typeof asset?.browser_download_url === "string"
          ? asset.browser_download_url
          : undefined,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function publicLauncherUpdateInfo(
  update: LauncherUpdateInternalInfo,
): LauncherUpdateInfo {
  const { downloadUrl: _downloadUrl, fallbackDownloadUrl: _fallback, sha256: _sha256, ...publicUpdate } = update;
  return publicUpdate;
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const length = Number(value);
  return Number.isFinite(length) && length > 0 ? length : undefined;
}

function launcherDownloadProgress(
  phase: LauncherUpdateDownloadProgress["phase"],
  update: LauncherUpdateInternalInfo,
  receivedBytes: number,
  totalBytes?: number,
): LauncherUpdateDownloadProgress {
  return {
    phase,
    assetName: update.assetName,
    receivedBytes,
    totalBytes,
    percent: totalBytes
      ? Math.min(100, Math.round((receivedBytes / totalBytes) * 1000) / 10)
      : undefined,
  };
}

async function writeDownloadChunk(
  stream: WriteStream,
  chunk: Buffer,
): Promise<void> {
  if (stream.write(chunk)) {
    return;
  }
  await once(stream, "drain");
}

async function finishDownloadStream(stream: WriteStream): Promise<void> {
  stream.end();
  await once(stream, "finish");
}

async function downloadLauncherUpdate(
  paths: RuntimePaths,
  update: LauncherUpdateInternalInfo,
  onProgress?: LauncherUpdateDownloadProgressCallback,
): Promise<LauncherUpdateDownloadResult> {
  if (!update.downloadUrl) throw new Error("没有可下载的安装包");
  if ([update.downloadUrl, update.fallbackDownloadUrl].some((url) => url && !isOfficialLauncherDownloadUrl(url))) {
    throw new Error("安装包只允许从 CNB 或 GitHub 官方仓库下载");
  }
  return withDownloadFallback(
    [update.downloadUrl, update.fallbackDownloadUrl].filter((url): url is string => Boolean(url)),
    (downloadUrl) => downloadLauncherUpdateFromUrl(paths, { ...update, downloadUrl }, onProgress),
  );
}

async function downloadLauncherUpdateFromUrl(
  paths: RuntimePaths,
  update: LauncherUpdateInternalInfo,
  onProgress?: LauncherUpdateDownloadProgressCallback,
): Promise<LauncherUpdateDownloadResult> {
  if (!update.downloadUrl || !update.assetName) {
    throw new Error(`最新版本没有可下载的${launcherUpdatePackageLabel()}`);
  }

  const controller = new AbortController();
  let timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(update.downloadUrl, {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(), 30_000);
    if (!response.ok) {
      throw new Error(`安装包下载失败: HTTP ${response.status}`);
    }

    if (!response.body) {
      throw new Error("安装包下载失败：服务器没有返回可读取的内容");
    }

    const updatesRoot = getLauncherUpdateDownloadRoot(paths);
    await mkdir(updatesRoot, { recursive: true });
    const installerPath = join(
      updatesRoot,
      sanitizeDownloadFileName(update.assetName),
    );
    const partialPath = `${installerPath}.download`;
    await rm(partialPath, { force: true }).catch(() => undefined);

    const totalBytes =
      parseContentLength(response.headers.get("content-length")) ??
      update.assetSize;
    const reader = response.body.getReader();
    const stream = createWriteStream(partialPath);
    const hash = createHash("sha256");
    let receivedBytes = 0;
    let lastProgressAt = 0;

    const emitProgress = (
      phase: LauncherUpdateDownloadProgress["phase"],
      force = false,
    ): void => {
      if (!onProgress) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastProgressAt < 120) {
        return;
      }
      lastProgressAt = now;
      onProgress(
        launcherDownloadProgress(phase, update, receivedBytes, totalBytes),
      );
    };

    emitProgress("downloading", true);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        timeout.refresh();
        const chunk = Buffer.from(value);
        hash.update(chunk);
        receivedBytes += chunk.length;
        await writeDownloadChunk(stream, chunk);
        emitProgress("downloading", receivedBytes === totalBytes);
      }

      await finishDownloadStream(stream);
      if (update.assetSize && receivedBytes !== update.assetSize) {
        throw new Error(
          `安装包大小校验失败: ${receivedBytes} / ${update.assetSize}`,
        );
      }

      if (update.sha256 && hash.digest("hex") !== update.sha256) {
        throw new Error("安装包 SHA-256 校验失败");
      }

      await rm(installerPath, { force: true }).catch(() => undefined);
      await rename(partialPath, installerPath);
      emitProgress("starting", true);
      return {
        installerPath,
        receivedBytes,
        totalBytes,
      };
    } catch (error: unknown) {
      await reader.cancel().catch(() => undefined);
      const closed = stream.closed ? Promise.resolve() : new Promise<void>((resolve) => stream.once("close", resolve));
      stream.destroy();
      await closed;
      await rm(partialPath, { force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

function parsePackageVersion(version: string): ParsedVersionTag | undefined {
  const normalized = version.replace(/^v/iu, "");
  const match = normalized.match(
    /^(\d+(?:\.\d+){0,3})(?:(?:[-._]?(?:dev|a|alpha|b|beta|rc|pre|preview))\d*)?/iu,
  );
  if (!match) {
    return undefined;
  }

  return {
    tag: version,
    parts: match[1].split(".").map((part) => Number(part)),
    prerelease: /(?:^|[._+-])(?:dev|a|alpha|b|beta|rc|pre|preview)\d*/iu.test(
      version,
    ),
  };
}

async function fetchPypiVersionSummary(
  packageName: string,
): Promise<
  Pick<
    ModuleRuntimeVersions,
    | "dashboardLatestPypi"
    | "dashboardLatestStablePypi"
    | "dashboardLatestPrereleasePypi"
  >
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`https://pypi.org/pypi/${packageName}/json`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      return {};
    }
    const data = (await response.json()) as {
      info?: { version?: unknown };
      releases?: Record<string, unknown>;
    };
    const latestPypi =
      typeof data.info?.version === "string" ? data.info.version : undefined;
    const parsed = Object.keys(data.releases ?? {})
      .map(parsePackageVersion)
      .filter((version): version is ParsedVersionTag => Boolean(version));
    const stable = parsed
      .filter((version) => !version.prerelease)
      .sort(compareParsedTags)
      .at(-1)?.tag;
    const prerelease = parsed
      .filter((version) => version.prerelease)
      .sort(compareParsedTags)
      .at(-1)?.tag;
    return {
      dashboardLatestPypi: latestPypi ?? stable,
      dashboardLatestStablePypi: stable,
      dashboardLatestPrereleasePypi: prerelease,
    };
  } catch {
    return {};
  } finally {
    clearTimeout(timeout);
  }
}


export function registerAppIpc({
  paths,
  initManager,
  moduleUpdater,
  networkProxyManager,
  launcherUiSettingsManager,
  pythonDependencyManager,
  sourceSettingsManager,
  resourceLocationManager,
  serviceManager,
  logStore,
  appIconManager,
  applyAppIcon,
  getMainWindow,
  rendererUrl,
  isQuitting,
  requestQuit,
  requestQuitForLauncherUpdate,
  showMainWindow,
}: RegisterAppIpcOptions): RegisteredAppIpcDisposables {
  const macLauncherUpdater = process.platform === "darwin" ? new MacLauncherUpdater({
    identity: signal => inspectMacUpdateIdentity(paths.appBundleRoot, app.getVersion(), signal),
    fetch, native: autoUpdater, cacheRoot: getLauncherUpdateDownloadRoot(paths),
  }) : undefined;
  const handle: typeof ipcMain.handle = (channel, listener) => ipcMain.handle(channel, (event, ...args) => {
    assertTrustedRenderer(event, getMainWindow(), rendererUrl);
    return listener(event, ...args);
  });
  let remoteModuleVersionsCache: ModuleRuntimeVersions = {};
  let remoteAppVersionCache: Pick<
    DesktopSnapshot,
    "appLatestTag" | "appLatestSource"
  > = {};
  let remoteModuleVersionsRefreshPromise: Promise<void> | null = null;
  let remoteVersionsInitialized = false;
  let initDependencyRefreshPromise: Promise<void> | null = null;
  let miniMode = false;
  let miniRestoreBounds: Electron.Rectangle | null = null;
  let miniRestoreMaximized = false;
  let miniRestoreFullscreen = false;
  const windowOperations = new WindowOperationQueue();
  let shellMaximized = false;
  let shellRestoreBounds: Electron.Rectangle | null = null;
  let resizeState: WindowResizeState | null = null;
  const maibotUpdateSelectionPath = join(
    paths.userDataRoot,
    MAIBOT_UPDATE_SELECTION_FILE,
  );
  let maiBotBackupAbortController: AbortController | null = null;
  const coreImport = new MacDataImport(paths);

  const readManagedWindowState = (window: BrowserWindow | null): WindowState =>
    ({
      ...readWindowState(window, shellMaximized),
      isMiniMode: miniMode,
    });

  const sendWindowState = (window: BrowserWindow | null): WindowState => {
    const state = readManagedWindowState(window);
    window?.webContents.send("desktop:window-state", state);
    return state;
  };

  const restoreNormalWindowChrome = (window: BrowserWindow): void => {
    window.setResizable(process.platform === "darwin" && !miniMode);
    window.setMaximizable(true);
    const workArea = process.platform === "darwin" ? getWindowWorkAreaBounds(window) : undefined;
    window.setMinimumSize(
      miniMode ? 1 : Math.min(NORMAL_MINIMUM_SIZE.width, workArea?.width ?? NORMAL_MINIMUM_SIZE.width),
      miniMode ? 1 : Math.min(NORMAL_MINIMUM_SIZE.height, workArea?.height ?? NORMAL_MINIMUM_SIZE.height),
    );
  };

  const clampNormalBounds = (
    bounds: Electron.Rectangle,
  ): Electron.Rectangle => {
    const workArea = screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(
      Math.max(bounds.width, NORMAL_MINIMUM_SIZE.width),
      workArea.width,
    );
    const height = Math.min(
      Math.max(bounds.height, NORMAL_MINIMUM_SIZE.height),
      workArea.height,
    );
    return {
      x: Math.round(
        Math.min(
          Math.max(bounds.x, workArea.x),
          workArea.x + workArea.width - width,
        ),
      ),
      y: Math.round(
        Math.min(
          Math.max(bounds.y, workArea.y),
          workArea.y + workArea.height - height,
        ),
      ),
      width: Math.round(width),
      height: Math.round(height),
    };
  };

  const fallbackNormalBounds = (window: BrowserWindow): Electron.Rectangle => {
    const workArea = getWindowWorkAreaBounds(window);
    const width = Math.min(
      Math.max(
        NORMAL_MINIMUM_SIZE.width,
        Math.min(
          NORMAL_DEFAULT_SIZE.width,
          workArea.width - NORMAL_RESTORE_MARGIN * 2,
        ),
      ),
      workArea.width,
    );
    const height = Math.min(
      Math.max(
        NORMAL_MINIMUM_SIZE.height,
        Math.min(
          NORMAL_DEFAULT_SIZE.height,
          workArea.height - NORMAL_RESTORE_MARGIN * 2,
        ),
      ),
      workArea.height,
    );
    return {
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + (workArea.height - height) / 2),
      width: Math.round(width),
      height: Math.round(height),
    };
  };

  const isShellWindowMaximized = (window: BrowserWindow): boolean =>
    shellMaximized || isWindowVisuallyMaximized(window);

  const rememberShellRestoreBounds = (window: BrowserWindow): void => {
    if (!isShellWindowMaximized(window)) {
      shellRestoreBounds = clampNormalBounds(window.getBounds());
    }
  };

  const getShellRestoreBounds = (window: BrowserWindow): Electron.Rectangle => {
    if (shellRestoreBounds) {
      return clampNormalBounds(shellRestoreBounds);
    }
    if (window.isMaximized()) {
      return clampNormalBounds(window.getNormalBounds());
    }
    return fallbackNormalBounds(window);
  };

  const maximizeShellWindow = (window: BrowserWindow): WindowState => {
    resizeState = null;
    rememberShellRestoreBounds(window);
    restoreNormalWindowChrome(window);
    shellMaximized = true;
    window.setBounds(getWindowWorkAreaBounds(window), true);
    window.show();
    return sendWindowState(window);
  };

  const restoreShellWindow = (window: BrowserWindow): WindowState => {
    resizeState = null;
    const restoreBounds = getShellRestoreBounds(window);
    shellMaximized = false;
    shellRestoreBounds = null;
    if (window.isMaximized()) {
      window.unmaximize();
    }
    restoreNormalWindowChrome(window);
    window.setBounds(restoreBounds, true);
    window.show();
    return sendWindowState(window);
  };

  const startWindowResize = (
    edge: WindowResizeEdge,
    screenX: number,
    screenY: number,
  ): WindowState => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) {
      return readManagedWindowState(window);
    }
    if (
      miniMode ||
      isShellWindowMaximized(window) ||
      window.isFullScreen() ||
      !WINDOW_RESIZE_EDGES.has(edge)
    ) {
      return sendWindowState(window);
    }

    restoreNormalWindowChrome(window);
    resizeState = {
      edge,
      startScreenX: Math.round(screenX),
      startScreenY: Math.round(screenY),
      bounds: window.getBounds(),
    };
    return sendWindowState(window);
  };

  const resizeWindowTo = (screenX: number, screenY: number): WindowState => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) {
      resizeState = null;
      return readManagedWindowState(window);
    }
    if (
      !resizeState ||
      miniMode ||
      isShellWindowMaximized(window) ||
      window.isFullScreen()
    ) {
      return sendWindowState(window);
    }

    const deltaX = Math.round(screenX) - resizeState.startScreenX;
    const deltaY = Math.round(screenY) - resizeState.startScreenY;
    const { edge, bounds } = resizeState;
    const minWidth = NORMAL_MINIMUM_SIZE.width;
    const minHeight = NORMAL_MINIMUM_SIZE.height;
    let x = bounds.x;
    let y = bounds.y;
    let width = bounds.width;
    let height = bounds.height;

    if (edge === "right" || edge.endsWith("-right")) {
      width = Math.max(minWidth, bounds.width + deltaX);
    }
    if (edge === "left" || edge.endsWith("-left")) {
      width = Math.max(minWidth, bounds.width - deltaX);
      x = bounds.x + bounds.width - width;
    }
    if (edge === "bottom" || edge.startsWith("bottom-")) {
      height = Math.max(minHeight, bounds.height + deltaY);
    }
    if (edge === "top" || edge.startsWith("top-")) {
      height = Math.max(minHeight, bounds.height - deltaY);
      y = bounds.y + bounds.height - height;
    }

    window.setBounds({ x, y, width, height }, false);
    return sendWindowState(window);
  };

  const finishWindowResize = (): WindowState => {
    resizeState = null;
    return sendWindowState(getMainWindow());
  };

  const applyMiniMode = async (enabled: boolean, restoreFullscreen = true): Promise<WindowState> => {
    const window = getMainWindow();
    if (isQuitting()) return readManagedWindowState(window);
    if (!window || window.isDestroyed()) return readManagedWindowState(window);
    if (miniMode === enabled) return sendWindowState(window);
    resizeState = null;
    if (enabled) {
      miniRestoreMaximized = isShellWindowMaximized(window);
      miniRestoreFullscreen = process.platform === "darwin" && window.isFullScreen();
      miniRestoreBounds = miniRestoreMaximized ? getShellRestoreBounds(window) : miniRestoreFullscreen ? window.getNormalBounds() : window.getBounds();
      shellMaximized = false;
      shellRestoreBounds = null;
      if (window.isFullScreen()) {
        if (process.platform === "darwin") await setNativeFullscreen(window, false);
        else window.setFullScreen(false);
      }
      if (window.isMaximized()) window.unmaximize();
      miniMode = true;
      restoreNormalWindowChrome(window);
      window.setBounds(getMiniWindowBounds(getWindowWorkAreaBounds(window)));
    } else {
      miniMode = false;
      restoreNormalWindowChrome(window);
      window.setBounds(clampNormalBounds(miniRestoreBounds ?? fallbackNormalBounds(window)));
      if (miniRestoreMaximized) maximizeShellWindow(window);
      if (miniRestoreFullscreen && restoreFullscreen) await setNativeFullscreen(window, true);
      miniRestoreBounds = null;
      miniRestoreMaximized = false;
      miniRestoreFullscreen = false;
    }
    window.show();
    return sendWindowState(window);
  };

  const toggleFullscreen = (): Promise<WindowState> => windowOperations.run(async () => {
    const window = getMainWindow();
    if (isQuitting()) return readManagedWindowState(window);
    if (!window || window.isDestroyed()) return readManagedWindowState(window);
    if (miniMode) {
      await applyMiniMode(false, false);
      await setNativeFullscreen(window, true);
    } else {
      restoreNormalWindowChrome(window);
      await setNativeFullscreen(window, !window.isFullScreen());
    }
    return sendWindowState(window);
  });
  const leaveFullscreen = (): Promise<WindowState> => windowOperations.run(async () => {
    const window = getMainWindow();
    if (window && !window.isDestroyed() && window.isFullScreen()) await setNativeFullscreen(window, false);
    return sendWindowState(window);
  });
  const toggleMaximize = (): Promise<WindowState> => windowOperations.run(async () => {
    const window = getMainWindow();
    if (isQuitting()) return readManagedWindowState(window);
    if (!window || window.isDestroyed()) return readManagedWindowState(window);
    if (miniMode) return applyMiniMode(false);
    if (process.platform === "darwin" && window.isFullScreen()) await setNativeFullscreen(window, false);
    return isShellWindowMaximized(window) ? restoreShellWindow(window) : maximizeShellWindow(window);
  });

  const readLocalModuleVersions = async (): Promise<ModuleRuntimeVersions> => {
    const versions: ModuleRuntimeVersions = {};
    [versions.snowlumaLocal, versions.snowlumaBundled] = await Promise.all([
      readSnowLumaVersion(paths.snowlumaRoot),
      readSnowLumaVersion(join(paths.bundledModulesRoot, "SnowLuma")),
    ]);
    const maibotRoot = paths.maibotRoot;

    const deployment = readMaiBotDeployment(maibotRoot);
    versions.maibotDeploymentMode = moduleUpdater.isPackageMode() ? "pypi" : "source";
    versions.maibotCanRollback = Boolean(deployment?.previous && (deployment.snapshot || deployment.updateTransaction));

    const pyprojectVersion = await readPyprojectVersion(
      join(maibotRoot, "pyproject.toml"),
    );
    if (deployment) {
      versions.maibotLocal = await readPythonDistInfoVersion(pythonDependencyManager.getPythonPackagesRoot(), "maibot");
      versions.maibotLocalSource = "pypi";
      versions.maibotSelectedTarget = { type: "package", name: deployment.packageVersion };
      versions.maibotSelectedAt = deployment.installedAt;
      versions.maibotSelectedChannel = deployment.packageVersion === remoteModuleVersionsCache.maibotLatestStableTag ? "stable" : "custom";
    } else if (pyprojectVersion) {
      versions.maibotLocal = pyprojectVersion;
      versions.maibotLocalSource = "pyproject";
    }

    const dashboardVersion = await readPythonDistInfoVersion(
      pythonDependencyManager.getPythonPackagesRoot(),
      "maibot-dashboard",
    );
    if (dashboardVersion) {
      versions.dashboardPythonEnv = dashboardVersion;
      versions.dashboardPythonEnvSource = "python-env";
    }

    return versions;
  };

  const readRemoteModuleVersions = async (): Promise<ModuleRuntimeVersions> => {
    const versions: ModuleRuntimeVersions = {};
    try {
      const packages = await moduleUpdater.listMaiBotPackageVersions();
      for (const line of packages.output) logStore.append("desktop", "system", line);
      versions.maibotLatestStableTag = packages.versions.find((item) => !item.isPrerelease)?.version;
      versions.maibotLatestPrereleaseTag = packages.versions.find((item) => item.isPrerelease)?.version;
      versions.maibotRemoteSource = packages.sourceUrl;
      if (!versions.maibotLatestStableTag) versions.maibotRemoteError = "未找到可安装的 MaiBot 正式包";
    } catch (error) { versions.maibotRemoteError = String(error); }

    const dashboardVersions = await fetchPypiVersionSummary("maibot-dashboard");
    if (
      dashboardVersions.dashboardLatestPypi ||
      dashboardVersions.dashboardLatestStablePypi ||
      dashboardVersions.dashboardLatestPrereleasePypi
    ) {
      Object.assign(versions, dashboardVersions);
      versions.dashboardPypiSource = "PyPI";
    }

    return versions;
  };

  const readRemoteAppVersion = async (): Promise<
    Pick<DesktopSnapshot, "appLatestTag" | "appLatestSource">
  > => {
    try {
      if (macLauncherUpdater) {
        const update = await macLauncherUpdater.check();
        return update ? { appLatestTag: update.latestTag, appLatestSource: update.source }
          : {appLatestTag:app.getVersion(),appLatestSource:"私人 macOS Alpha / DMG 手动更新"};
      }
      const update = await fetchLauncherUpdateInfo(app.getVersion());
      return { appLatestTag: update.latestTag, appLatestSource: update.source };
    } catch {
      return {};
    }
  };

  const readModuleVersions = async (): Promise<ModuleRuntimeVersions> => ({
    ...remoteModuleVersionsCache,
    ...(await readLocalModuleVersions()),
  });

  const checkLauncherUpdate = async (): Promise<LauncherUpdateInternalInfo> => {
    if (process.platform === "darwin" && componentPolicy().coreOnly) {
      const update = await macLauncherUpdater?.check();
      if (update) {
        remoteAppVersionCache = { appLatestTag: update.latestTag, appLatestSource: update.source };
        await broadcastSnapshot();
        return update;
      }
      return {currentVersion:app.getVersion(),manualUpdateOnly:true,available:false,checkedAt:Date.now(),source:"macOS 测试版本；使用安装包手动更新",releaseName:"DMG 手动更新",releaseNotes:"此版本使用手动更新，尚未配置自动更新源。取得维护者提供且校验通过的新版 DMG 后，退出 OneKey，将新版拖到 Applications 替换 App，再从图示开启。Core、实例与聊天资料位于 Application Support，不随 App 替换重装。"};
    }
    const update = await fetchLauncherUpdateInfo(app.getVersion());
    remoteAppVersionCache = update.latestTag
      ? {
          appLatestTag: update.latestTag,
          appLatestSource: update.source,
        }
      : {};
    await broadcastSnapshot();
    return update;
  };

  let longPathRepairPrompt: Promise<void> | undefined;
  const offerLongPathRepair = async (): Promise<void> => {
    const show = (options: Electron.MessageBoxOptions) => {
      const window = getMainWindow();
      return window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
    };
    if (await windowsLongPathsEnabled().catch(() => false)) {
      await show({ type: "info", title: "Windows 长路径支持", message: "系统已开启长路径支持", detail: "请保存工作并重启 Windows 后重新安装。若重启后仍然失败，请将实例迁移到更短的目录，并提供完整错误日志。", buttons: ["知道了"] });
      return;
    }
    const result = await show({ type: "warning", title: "安装路径过长", message: "是否开启 Windows 长路径支持？", detail: "安装依赖时文件路径超过了系统限制。开启将修改系统设置，随后 Windows 会请求管理员授权。完成后建议重启电脑，再重新安装。", buttons: ["开启长路径支持", "暂不开启"], defaultId: 0, cancelId: 1, noLink: true });
    if (result.response !== 0) return;
    try {
      await enableWindowsLongPaths();
      await show({ type: "info", title: "已开启长路径支持", message: "Windows 长路径支持已开启", detail: "请保存工作并重启 Windows，之后回到启动器重新安装。", buttons: ["知道了"] });
    } catch {
      await show({ type: "warning", title: "未能开启长路径支持", message: "设置未完成或管理员授权被取消", detail: "请重试并允许 Windows 管理员授权；如果电脑由组织管理，请联系管理员开启长路径支持。", buttons: ["知道了"] });
    }
  };
  const withLongPathRepair = async <T,>(operation: () => Promise<T>): Promise<T> => {
    try { return await operation(); }
    catch (error) {
      if (process.platform === "win32" && isWindowsLongPathError(error)) {
        longPathRepairPrompt ??= offerLongPathRepair().finally(() => { longPathRepairPrompt = undefined; });
        // Preserve the install error even if displaying the repair dialog fails.
        await longPathRepairPrompt.catch(() => undefined);
      }
      throw error;
    }
  };
  let updateInFlight = false;
  const handleRuntimeMutation: typeof ipcMain.handle = (channel, listener) => {
    handle(channel, (event, ...args) => { if(updateInFlight) throw new Error("Core 更新／启动验证仍在进行，请稍后操作"); return withLongPathRepair(() => resourceLocationManager.withRuntimeActivity(async () => listener(event, ...args))); });
  };
  let updateShutdownRequested = false;
  let updateCancelRequested = false;
  const handleDeploymentMutation: typeof ipcMain.handle = (channel, listener) => {
    handle(channel, (event, ...args) => { if(updateInFlight) throw new Error("Core 更新／启动验证仍在进行，请稍后操作"); return withLongPathRepair(() => resourceLocationManager.withDeploymentOperation(async () => listener(event, ...args))); });
  };

  const readStartupSettings = (): ServiceStartupSettings => ({
    ...serviceManager.getStartupSettings(),
    openAtLogin: readOpenAtLogin(app),
  });
  const autoStart = new LauncherAutoStart(serviceManager.getStartupSettings().autoStartServices === true,
    async () => {
      logStore.append("desktop", "system", "启动器就绪，自动启动服务");
      await withLongPathRepair(() => resourceLocationManager.withRuntimeActivity(() => serviceManager.startAll()));
      await broadcastSnapshot();
    },
    (error) => {
      logStore.append("desktop", "system", `自动启动服务失败: ${String(error)}`);
      showMainWindow();
      const message = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox("自动启动服务失败", process.platform === "darwin" ? maiBotUpdateErrorSummary(message) : message);
    }, process.platform === "darwin");
  const startup = new LauncherStartupCoordinator(
    autoStart,
    () => serviceManager.detectMaiBotLaunchMode(),
    async () => {
      logStore.append("desktop", "system", "启动器就绪，自动启动 MaiBot 宿主");
      await withLongPathRepair(() => resourceLocationManager.withRuntimeActivity(() => serviceManager.startMaiBotHost()));
    },
    (message) => logStore.append("desktop", "system", `MaiBot 宿主启动检查失败：${message}`),
  );
  const cancelAutoStart = (): void => startup.cancel();
  app.on("before-quit", cancelAutoStart);

  const syncWebuiSession = createWebuiSessionSync(
    () => session.fromPartition(MAIBOT_WEBVIEW_PARTITION),
    async () => {
      const endpoint=initManager.readMaiBotWebUiEndpointSync(),token=(await initManager.readMaiBotWebUiToken()).token;
      if(workspaceDeployment(readMaiBotDeployment(paths.maibotRoot))) {
        if(endpoint.fallbackUsed)throw new Error("宿主HTTP设置无效，未传送登入资料");
        await serviceManager.assertMaiBotListenerOwned();
        return {url:endpoint.url,token,cookie:await initManager.host.browserSessionCookie()};
      }
      return {url:endpoint.url,token};
    });
  let reportedSessionFailure = false;
  const buildSnapshot = async (
    options: { refreshDependencies?: boolean } = {},
  ): Promise<DesktopSnapshot> => {
    if (process.platform === "darwin") {
      try { await syncWebuiSession(); reportedSessionFailure = false; }
      catch {
        if (!reportedSessionFailure) logStore.append("desktop", "system", "WebUI 自动登录未完成，请使用正常登录页面。");
        reportedSessionFailure = true;
      }
    }
    // Complete filesystem reads before capturing volatile runtime state. A full
    // snapshot assembled across awaits could otherwise overwrite a newer PTY
    // exit notification with its earlier "stopping" state.
    const serviceCommands = await serviceManager.getCommandConfigs();
    const moduleVersions = await readModuleVersions();
    const initState = await initManager.getState({
      refreshDependencies: options.refreshDependencies ?? false,
    });
    const startupAgreement = await initManager.getAgreementState();
    return ({
    paths,
    runtimeOperation: resourceLocationManager.getOperationLabel(),
    services: serviceManager.snapshot(),
    serviceCommands,
    runtimeResourcePathConfigs: resourceLocationManager.getPathConfigs(),
    terminalSettings: serviceManager.getTerminalSettings(),
    serviceStartupSettings: readStartupSettings(),
    launcherUiSettings: launcherUiSettingsManager.getSettings(),
    appIconSettings: appIconManager.getSettings(),
    networkProxySettings: networkProxyManager.getSettings(),
    appVersion: app.getVersion(),
    appLatestTag: remoteAppVersionCache.appLatestTag,
    appLatestSource: remoteAppVersionCache.appLatestSource,
    moduleVersions,
    platform: process.platform,
    windowState: readManagedWindowState(getMainWindow()),
    initState,
    startupAgreement,
    recentLogs: logStore.list(),
    });
  };

  const broadcastSnapshot = async (): Promise<void> => {
    const snapshot = await buildSnapshot();
    startup.consider(snapshot);
    const window = getMainWindow();
    if (!window || window.isDestroyed()) {
      return;
    }
    window.webContents.send("desktop:snapshot", snapshot);
  };

  const scheduleRemoteModuleVersionsRefresh = (): void => {
    // Local status polling must not repeatedly query external update services.
    if (remoteVersionsInitialized || remoteModuleVersionsRefreshPromise) {
      return;
    }
    remoteVersionsInitialized = true;
    remoteModuleVersionsRefreshPromise = Promise.all([
      readRemoteModuleVersions(),
      readRemoteAppVersion(),
    ])
      .then(async ([versions, appVersion]) => {
        remoteModuleVersionsCache = versions;
        remoteAppVersionCache = appVersion;
        await broadcastSnapshot();
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logStore.append("desktop", "system", `读取远端版本失败: ${message}`);
      })
      .finally(() => {
        remoteModuleVersionsRefreshPromise = null;
      });
  };

  const refreshRemoteVersionsNow = async (): Promise<DesktopSnapshot> => {
    remoteVersionsInitialized = true;
    if (remoteModuleVersionsRefreshPromise) {
      await remoteModuleVersionsRefreshPromise;
    } else {
      const [versions, appVersion] = await Promise.all([
        readRemoteModuleVersions(),
        readRemoteAppVersion(),
      ]);
      remoteModuleVersionsCache = versions;
      remoteAppVersionCache = appVersion;
    }
    const snapshot = await buildSnapshot();
    const window = getMainWindow();
    window?.webContents.send("desktop:snapshot", snapshot);
    return snapshot;
  };

  const scheduleInitDependencyRefresh = (): void => {
    if (initDependencyRefreshPromise) {
      return;
    }
    initDependencyRefreshPromise = initManager
      .refreshDependencyChecks()
      .then(async () => {
        await broadcastSnapshot();
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logStore.append("desktop", "system", `环境依赖检查失败: ${message}`);
      })
      .finally(() => {
        initDependencyRefreshPromise = null;
      });
  };

  const mutateQqBackendSafely = async <T>(
    requestedBackend: QqBackend,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const currentInitState = await initManager.getState();
    const switchingBackend = requestedBackend !== currentInitState.qqBackend;
    await serviceManager.refresh();
    const runtimeServices = serviceManager.snapshot();
    const qqBackendService = runtimeServices.find((service) => service.id === "napcat");

    if (switchingBackend && qqBackendService && isRuntimeBusy(qqBackendService)) {
      throw new Error("请先停止当前 QQ 后端，再切换 NapCat / SnowLuma。");
    }

    let operationCompleted = false;
    try {
      const result = await operation();
      operationCompleted = true;
      serviceManager.reloadRuntimePaths();
      return result;
    } catch (error) {
      if (switchingBackend && !operationCompleted) {
        try {
          await initManager.setQqBackend(currentInitState.qqBackend);
          serviceManager.reloadRuntimePaths();
        } catch (rollbackError) {
          logStore.append(
            "desktop",
            "stderr",
            `QQ 后端切换失败后回滚未完成: ${String(rollbackError)}`,
          );
        }
      }
      await broadcastSnapshot();
      throw error;
    }
  };

  const assertServicesStoppedForResourceMove = (): void => {
    const active = serviceManager
      .snapshot()
      .filter(
        (service) =>
          service.managed ||
          service.status === "starting" ||
          service.status === "running" ||
          service.status === "stopping",
      );
    if (active.length > 0) {
      throw new Error(
        `请先停止服务，再调整覆盖路径：${active.map((service) => service.name).join(", ")}`,
      );
    }
  };

  handle("data:inspectCoreArchive", () => resourceLocationManager.withDataOperation(assertServicesStoppedForResourceMove, async () => {
    const selected = await dialog.showOpenDialog({ title: "選擇官方 MaiBot 資料 ZIP", properties: ["openFile"], filters: [{ name: "Official Core archive", extensions: ["zip"] }] });
    return selected.canceled || !selected.filePaths[0] ? null : coreImport.inspect(selected.filePaths[0]);
  }));
  handle("data:importCoreArchiveToNewTest", (event, token: string) => resourceLocationManager.withDataOperation(assertServicesStoppedForResourceMove, () => {
    if (typeof token !== "string") throw new Error("無效的封存預檢身分");
    return coreImport.importNew(token, progress => { if (!event.sender.isDestroyed()) event.sender.send("data:core-import-progress", progress); });
  }));
  handle("data:cancelCoreImport", () => coreImport.cancel());

  resourceLocationManager.setApplyHandler(async () => {
    initManager.clearDependencyCache();
    serviceManager.reloadRuntimePaths();
  });
  const onResourceOperation = (): void => { void broadcastSnapshot().catch((error) => logStore.append("desktop", "system", `目录操作状态刷新失败: ${String(error)}`)); };
  const onResourceProgress = (progress: ResourcePathProgress): void => {
    const window = getMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send("resources:progress", progress);
  };
  resourceLocationManager.on("operation-change", onResourceOperation);
  resourceLocationManager.on("progress", onResourceProgress);

  const resetLauncherStores = async (): Promise<void> => {
    autoStart.cancel();
    saveOpenAtLogin(app, false);
    for (const service of serviceManager.snapshot()) {
      if (paths.protocolSettingsRoot && service.id === "napcat") continue;
      await serviceManager.resetCommandConfig(service.id);
    }
    await serviceManager.saveTerminalSettings({
      ...serviceManager.getTerminalSettings(),
      useEmbeddedTerminal: true,
    });
    await serviceManager.saveStartupSettings(defaultServiceStartupSettings());
    await networkProxyManager.resetSettings();
    await launcherUiSettingsManager.resetSettings();
    appIconManager.reset();
    applyAppIcon();

    for (const key of ["maibot", "napcat", "snowluma"] as const) {
      const config = resourceLocationManager
        .getPathConfigs()
        .find((item) => item.key === key);
      if (config?.customized && !paths.instanceRegistryRoot) {
        await resourceLocationManager.resetPath(key);
      }
    }

    initManager.clearDependencyCache();
    serviceManager.reloadRuntimePaths();
  };

  const resetLauncherSettings = async (): Promise<LauncherResetResult> => {
    assertServicesStoppedForResourceMove();
    await resetLauncherStores();

    const removedEntries: string[] = [];
    for (const fileName of LAUNCHER_SETTING_FILES) {
      if (paths.instanceRegistryRoot && ["resource-paths.json", "resource-location.json"].includes(fileName)) continue;
      removedEntries.push(
        ...(await removeExistingPath(join(paths.userDataRoot, fileName))),
      );
    }

    await mkdir(paths.userDataRoot, { recursive: true });
    await mkdir(paths.logsRoot, { recursive: true });
    logStore.append("desktop", "system", "Launcher settings reset.");
    await broadcastSnapshot();
    return {
      mode: "settings",
      root: paths.userDataRoot,
      removedEntries,
      resetAt: Date.now(),
    };
  };

  const resetLauncherAll = async (): Promise<LauncherResetResult> => {
    assertServicesStoppedForResourceMove();
    if (paths.instanceRegistryRoot) throw new Error("多实例模式不支持按公共资源根目录清空全部文件。请使用“重置 MaiBot 数据”；移除实例只删除登记并保留文件。");
    const root = paths.defaultResourceRoot;
    if (
      samePath(root, paths.installRoot) ||
      isPathInside(root, paths.installRoot)
    ) {
      throw new Error(
        "Refusing to reset all because the target path contains the install root.",
      );
    }
    if (
      !samePath(root, paths.userDataRoot) &&
      !isPathInside(paths.userDataRoot, root)
    ) {
      throw new Error(
        "Refusing to reset all because the target path is outside the user data root.",
      );
    }

    await resetLauncherStores();
    const resetEntries = samePath(root, paths.userDataRoot)
      ? [...LAUNCHER_RUNTIME_DIRECTORIES, ...LAUNCHER_SETTING_FILES]
      : undefined;
    const removedEntries = await clearDirectoryContents(root, resetEntries);
    await mkdir(paths.logsRoot, { recursive: true });
    initManager.clearDependencyCache();
    serviceManager.reloadRuntimePaths();
    logStore.append("desktop", "system", `运行时资源目录已清空: ${root}`);
    await broadcastSnapshot();
    return {
      mode: "all",
      root,
      removedEntries,
      resetAt: Date.now(),
    };
  };

  serviceManager.on("snapshot", (services: ServiceDescriptor[]) => {
    const window = getMainWindow();
    window?.webContents.send("services:snapshot", services);
    void broadcastSnapshot();
  });
  logStore.onEntry((entry) => {
    const window = getMainWindow();
    window?.webContents.send("logs:entry", entry);
  });

  handle("desktop:getSnapshot", async (): Promise<DesktopSnapshot> => {
    await serviceManager.refresh();
    const snapshot = await buildSnapshot();
    startup.consider(snapshot);
    scheduleInitDependencyRefresh();
    scheduleRemoteModuleVersionsRefresh();
    return snapshot;
  });

  handle(
    "desktop:getSystemPerformance",
    (): SystemPerformanceSnapshot => {
      return readSystemPerformance();
    },
  );

  handle(
    "desktop:openExternal",
    async (_event, url: string): Promise<void> => {
      await shell.openExternal(externalHttpUrl(url));
    },
  );

  handle(
    "desktop:openPath",
    async (_event, path: string): Promise<void> => {
      await shell.openPath(path);
    },
  );

  handle("desktop:clearWebviewCache", async (): Promise<void> => {
    const webviewSession = session.fromPartition(MAIBOT_WEBVIEW_PARTITION);
    await webviewSession.clearCache();
    await webviewSession.clearStorageData({
      storages: ["cachestorage", "serviceworkers"],
    });
  });

  handle("init:getState", async (): Promise<InitState> => {
    return initManager.getState({ refreshDependencies: true });
  });

  handle("init:getMaiBotSetupStatus", () => initManager.getMaiBotSetupStatus());

  handle("init:repairCorePorts", async () => {
    if (process.platform !== "darwin") throw new Error("此本机端口修复仅用于 macOS。");
    if (updateInFlight) throw new Error("Core 更新／启动验证仍在进行，请稍后操作。");
    autoStart.cancel();
    return resourceLocationManager.withPathOperation(async () => {
      assertServicesStoppedForResourceMove();
      const deployment = readMaiBotDeployment(paths.maibotRoot);
      if (!deployment) throw new Error("部署记录缺失，先恢复原环境；不会改为全新安装。");
      if (workspaceDeployment(deployment)) throw new Error("Host／Bot 工作区请在官方 Dashboard 管理 Host 监听设置；旧版单 Bot 端口修复不会修改工作区。");
      if (persistenceProblem(paths.maibotRoot)) throw new Error("实例仍需恢复，请先完成环境恢复，再修改端口。");
      let externalCoreRunning = false;
      try { await verifyLiveCore(paths, initManager.readMaiBotWebUiEndpointSync().url, deployment.packageVersion); externalCoreRunning = true; }
      catch { /* No verified live Core at this instance's WebUI endpoint. */ }
      if (externalCoreRunning) throw new Error("此实例的 Core 仍在外部运行，请正常退出它，再修复端口。");
      const result = await repairCorePortConflicts(paths.maibotRoot, async changes => {
        const options: Electron.MessageBoxOptions = { type: "question", title: "修复 Core 端口冲突", message: "是否为被占用的本机端口选择新端口？",
          detail: changes.map(c => `${c.label}：${c.before} → ${c.after}`).join("\n") + "\n\n先保存原始配置备份；只修改列出的端口，不改变监听地址。固定端口的外部客户端需同步新端口。", buttons: ["修复端口", "取消"], defaultId: 1, cancelId: 1 };
        const window = getMainWindow();
        return (await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))).response === 0;
      }, join(activePythonEnvironmentRoot(paths), "bin", "python3.13"));
      serviceManager.reloadRuntimePaths();
      logStore.append("desktop", "system", result.detail);
      await broadcastSnapshot();
      return result;
    });
  });

  handleRuntimeMutation("adapters:syncQqConnections", async (): Promise<InitRepairResult> => {
    await serviceManager.refresh();
    const result = await initManager.syncQqConnections();
    logStore.append("desktop", "system", "已通过 MaiBot API 同步适配器连接配置");
    await broadcastSnapshot();
    return result;
  });

  handleRuntimeMutation("init:repair", async (event): Promise<InitRepairResult> => {
    const result = await initManager.repair((progress) => {
      logStore.append("maibot", "system", `MaiBot preparation: ${progress.log ?? progress.label}`);
      if (!event.sender.isDestroyed()) event.sender.send("modules:maibot-update-progress", progress);
      if (progress.requiresNoticeReview || progress.phase === "failed") void broadcastSnapshot().catch(error => logStore.append("desktop", "system", `须知画面刷新失败：${String(error)}`));
    });
    logStore.append(
      "desktop",
      "system",
      `Initialization repair changed ${result.changedFiles.length} files.`,
    );
    await broadcastSnapshot();
    return result;
  });

  handleRuntimeMutation("adapters:setQqProtocol", async (_event, protocol: "napcat" | "snowluma" | "official", options?: import("../../shared/contracts").QqProtocolOptions): Promise<InitState> => {
    if (!["napcat", "snowluma", "official"].includes(protocol)) throw new Error("Unsupported QQ protocol.");
    await serviceManager.refresh();
    const backendService = serviceManager.snapshot().find((service) => service.id === "napcat");
    if (protocol !== "official" && protocol !== initManager.getQqProtocolSync() && backendService && isRuntimeBusy(backendService)) {
      throw new Error("请先停止当前 QQ 协议端，再切换。");
    }
    if (protocol === "official") {
      await initManager.setQqProtocol(protocol, options);
    } else {
      await mutateQqBackendSafely(protocol, () => initManager.setQqProtocol(protocol));
    }
    await broadcastSnapshot();
    return initManager.getState();
  });

  handleRuntimeMutation("adapters:setEnabled", async (_event, adapter: "onebot" | "official", enabled: boolean): Promise<void> => {
    await initManager.adapters.setEnabled(adapter, enabled);
    await broadcastSnapshot();
  });

  handle("protocols:getLoginInfo", async () => {
    const accounts = initManager.getQqBackendAccounts();
    const tokens = await serviceManager.readQqWebuiTokens();
    return {
      napcat: initManager.hasInstalledNapCat() ? { qqAccount: accounts.napcat, webuiToken: tokens.napcat } : {},
      snowluma: initManager.hasInstalledSnowLuma() ? { qqAccount: accounts.snowluma, webuiToken: tokens.snowluma } : {},
    };
  });

  handleRuntimeMutation("protocols:saveQqBackendAccount", async (_event, backend: QqBackend, account: string) => {
    await serviceManager.refresh();
    const service = serviceManager.snapshot().find((item) => item.id === "napcat");
    if (backend === initManager.getQqBackendSync() && service && isRuntimeBusy(service)) {
      throw new Error("请先停止当前 QQ 协议端，再修改 QQ 账号。");
    }
    await initManager.saveQqBackendAccount(backend, account);
    await broadcastSnapshot();
  });

  handleRuntimeMutation("protocols:saveSnowLumaWebuiPassword", async (_event, password: string) => {
    await serviceManager.saveSnowLumaWebuiPassword(password);
    await broadcastSnapshot();
  });

  handleRuntimeMutation(
    "protocols:setQqBackend",
    async (_event, backend: QqBackend): Promise<InitState> => {
      if (backend !== "napcat" && backend !== "snowluma") {
        throw new Error("Unsupported QQ backend.");
      }
      await mutateQqBackendSafely(
        backend,
        () => initManager.setQqBackend(backend),
      );
      const state = await initManager.getState();
      logStore.append(
        "desktop",
        "system",
        `QQ 后端已切换为: ${backend === "snowluma" ? "SnowLuma" : "NapCat"}`,
      );
      await broadcastSnapshot();
      return state;
    },
  );

  handleRuntimeMutation(
    "protocols:setQqAccount",
    async (_event, request: QqAccountSetupRequest): Promise<InitState> => {
      const currentInitState = await initManager.getState();
      const requestedBackend = request.qqBackend ?? currentInitState.qqBackend;
      const state = await mutateQqBackendSafely(
        requestedBackend,
        () => initManager.setQqAccount(
          request.qqAccount,
          request.websocketToken,
          request.qqBackend,
        ),
      );
      logStore.append(
        "desktop",
        "system",
        request.qqAccount ? `机器人 QQ 号已配置: ${request.qqAccount}` : "SnowLuma 消息平台已配置，QQ 号由客户端登录确定",
      );
      await broadcastSnapshot();
      return state;
    },
  );

  handle(
    "agreements:getState",
    async (): Promise<StartupAgreementState> => {
      return initManager.getAgreementState();
    },
  );

  handle(
    "agreements:dismiss",
    async (_event, digest?: string): Promise<StartupAgreementDismissResult> => {
      const result = await initManager.dismissAgreements(digest);
      logStore.append(
        "desktop",
        "system",
        `Startup notice dismissed, changed ${result.changedFiles.length} files.`,
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handle(
    "modules:checkMaibotUpdate",
    async (_event, target: ModuleUpdateTarget): Promise<MaiBotUpdateInfo> => {
      if (!target || typeof target.name !== "string" || !target.name.trim()) {
        throw new Error("没有可用的 MaiBot 目标版本");
      }
      if (target.type !== "package") {
        throw new Error("MaiBot 目标版本类型不正确");
      }

      const localVersions = await readLocalModuleVersions();
      return fetchMaiBotUpdateInfo(localVersions.maibotLocal, {
        type: target.type,
        name: target.name.trim(),
      });
    },
  );

  handle(
    "modules:updateMaibot",
    async (
      event,
      target?: ModuleUpdateTarget,
    ): Promise<ModuleUpdateResult> => {
      if (updateInFlight) throw new Error("另一个 Core 更新／启动验证仍在进行");
      updateInFlight = true;
      try {
      target ??= resolveMaiBotUpdateTarget("stable", remoteModuleVersionsCache.maibotLatestStableTag, undefined);
      if (!target || target.type !== "package" || typeof target.name !== "string" || !target.name.trim()) {
        throw new Error("没有可用的 MaiBot 更新目标，请先获取 PyPI 包版本；旧源码实例可迁移到 PyPI");
      }
      target = { type: target.type, name: target.name.trim() };
      const macBefore = process.platform === "darwin" ? readMaiBotDeployment(paths.maibotRoot) : undefined;
      const macTarget = process.platform === "darwin" ? assertMacUpdatePath((await new MacCompatibilityPolicy(paths).resolve(target.name,macBefore)).policy,target.name,macBefore,paths) : undefined;
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (process.platform !== "darwin" && (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      )) {
        throw new Error("Stop MaiBot Core before updating MaiBot.");
      }

      logStore.append("desktop", "system", "Updating MaiBot from PyPI.");
      const sendProgress = (progress: MaiBotModuleUpdateProgress, confirmed = false): void => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("modules:maibot-update-progress", process.platform === "darwin" ? macActivationProgress(progress,confirmed) : progress);
        }
        if (progress.requiresNoticeReview || progress.phase === "failed") void broadcastSnapshot().catch(error => logStore.append("desktop", "system", `须知画面刷新失败：${String(error)}`));
      };
      if (process.platform === "darwin") {
        if (macTarget?.approval === "isolated-test") {
          const approval = await dialog.showMessageBox({type:"warning",title:"仅限隔离 TEST 的更新",message:"此版本组合尚未通过一般用户发布验收",detail:`本次签署政策只允许指定 TEST 实例：${paths.activeInstanceId}\n${paths.maibotRoot}\n\n这是跨版本更新与故障恢复测试的临时核准，不代表正式支持所有使用者升级。后续仍须确认安全更新操作。`,buttons:["取消","继续 TEST 验证"],defaultId:0,cancelId:0});
          if (approval.response !== 1) throw new Error("已取消隔离 TEST 更新，原环境及资料未修改");
        }
        const confirm = await dialog.showMessageBox({type:"question",title:"确认安全更新",message:`更新 MaiBot ${target.name}？`,detail:`实例：${paths.activeInstanceId}\n资料位置：${paths.maibotRoot}\n目前 Core／Dashboard：${macBefore?.packageVersion ?? "未安装"}／${macBefore?.dashboardVersion ?? "未记录"}\n目标 Core／Dashboard：${target.name}／${macTarget?.patchedDashboard ?? macTarget?.dashboard}（${macTarget?.patchedDashboard ? "私人补丁" : "官方发行"}）\n\nOneKey 会停止 Core，在独立 Python 环境及资料副本中验证后切换，并恢复原本运行的服务。旧环境及资料快照保留。未经审查的 Core、Python 或 Dashboard 组合会明确阻止。\n私人 Dashboard 补丁具有独立版本与来源；仅启用已审查的组合。外部插件服务状态不包含在本机资料快照内。`,buttons:["取消","确认更新"],defaultId:0,cancelId:0});
        if (confirm.response!==1) throw new Error("已取消更新，原环境及资料未修改");
      }
      const resume = process.platform === "darwin" && Boolean(maibot?.managed || maibot?.status === "running");
      updateCancelRequested = false;
      let result: ModuleUpdateResult;
      let hostRunState: MaiBotHostRunState | undefined;
      let workspaceBefore: MacActivationWorkspace | undefined;
      let runtimeRecoveryNeeded = false;
      try {
        result = await resourceLocationManager.withDeploymentOperation(async () => {
          if (resume) {
            hostRunState = await serviceManager.captureMaiBotHostRunState();
            runtimeRecoveryNeeded = true;
            await serviceManager.stopAndWait("maibot");
          }
          if (updateShutdownRequested || updateCancelRequested) throw new Error("已取消更新，原环境及资料未修改");
          const current = serviceManager.snapshot().find(s => s.id === "maibot");
          if (current?.managed || (current && ["starting","running","stopping"].includes(current.status))) throw new Error("Core 尚未停止，已取消更新");
          if (macBefore?.workspace) {
            // Capture the official roster before activation or recovery. An
            // HTTP response must never define its own health expectation.
            workspaceBefore = {
              generation: macBefore.generation,
              bots: await readActiveWorkspaceBots(paths.maibotRoot, pythonDependencyManager.getPythonPath()),
            };
          }
          runtimeRecoveryNeeded = true;
          return moduleUpdater.updateMaiBot(target,sendProgress);
        });
      } catch (error) {
        // A rejected intent snapshot has not stopped or changed the runtime.
        if (!runtimeRecoveryNeeded) throw error;
        initManager.clearDependencyCache(); serviceManager.reloadRuntimePaths();
        if (resume && !updateShutdownRequested && !persistenceProblem(paths.maibotRoot)) { await serviceManager.stopAndWait("maibot"); await serviceManager.startMaiBotWithRunState(hostRunState).catch(restartError => logStore.append("desktop","system",`恢复旧版启动失败：${String(restartError)}`)); }
        throw error;
      }
      initManager.clearDependencyCache();
      serviceManager.reloadRuntimePaths();
      if ((resume || process.platform === "darwin") && !updateShutdownRequested) {
        const legacyCheck=createLiveCoreVerifier(paths,()=>initManager.readMaiBotWebUiEndpointSync().url);
        let hostCheck: {generation:string;verify:(version:string)=>Promise<void>}|undefined;
        const checkLiveCore=async(version:string)=>{
          const state=readMaiBotDeployment(paths.maibotRoot)!;
          await serviceManager.assertMaiBotListenerOwned();
          if(workspaceDeployment(state)) {
            if (hostCheck?.generation !== state.generation) {
              const bots = macActivationBots(paths.maibotRoot, state, workspaceBefore);
              hostCheck = { generation: state.generation, verify: createLiveWorkspaceVerifier(paths,
                () => initManager.readMaiBotWebUiEndpointSync().url, async () => bots, undefined, hostRunState?.runningBotIds) };
            }
            await hostCheck.verify(version);
          }else await legacyCheck(version);
        };
        await completeMacActivation({
          result,resume,closing:()=>updateShutdownRequested,cancelled:()=>updateCancelRequested,
          start:async()=>{await serviceManager.startMaiBotWithRunState(hostRunState);},stop:async()=>{await serviceManager.stopAndWait("maibot");},
          stopped:()=>{const s=serviceManager.snapshot().find(s=>s.id==="maibot");return s?.status==="error" || s?.status==="stopped";},
          stoppedReason:()=>serviceManager.snapshot().find(s=>s.id==="maibot")?.error,
          check:checkLiveCore,
          validateData: async () => {
            const state = readMaiBotDeployment(paths.maibotRoot)!;
            if (!state.workspace) {
              await pythonDependencyManager.execute(["-I", join(paths.runtimeRoot, "../macos-update/verify-instance.py"), "check", paths.maibotRoot, result.after!]);
              return;
            }
            const bots = macActivationBots(paths.maibotRoot, state, workspaceBefore).map(bot => ({
              id: bot.id, directory: relative(paths.maibotRoot, bot.root) || ".", desiredState: bot.desiredState,
            }));
            const snapshot = result.changed && result.before && state.updateTransaction
              ? join(paths.maibotRoot, ".onekey/transactions", state.updateTransaction, "snapshot") : undefined;
            await checkMacWorkspace(paths, pythonDependencyManager, { ...state, workspace: { ...state.workspace, bots } },
              state.workspace.sdkVersion, "check", snapshot);
          },
          confirm:()=>moduleUpdater.confirmActivation(),
          rollback:reason=>resourceLocationManager.withDeploymentOperation(()=>moduleUpdater.rollbackMaiBot(reason)),
          reload:()=>{initManager.clearDependencyCache();serviceManager.reloadRuntimePaths();},
          diagnostic:message=>logStore.append("desktop","system",message),
        });
      }
      if (process.platform === "darwin" && updateShutdownRequested) throw new Error("App 正在关闭；实际启动验证未完成，重开时将恢复未确认交易。");
      sendProgress({phase:"completed",percent:100,label:result.changed?"实际目录启动验证完成；旧环境及配对资料快照已保留":"版本与实际启动验证完成；现有 generation 未更动",updatedAt:Date.now()},true);
      // The deployment record is authoritative. Discard legacy tag/branch/dev selections.
      await rm(maibotUpdateSelectionPath, { force: true }).catch(() => undefined);
      logStore.append(
        "desktop",
        "system",
        `MaiBot update finished: ${result.before ?? "-"} -> ${result.after ?? "-"} (${result.changed ? "changed" : "unchanged"})`,
      );
      await broadcastSnapshot();
      return result;
      } finally { updateInFlight = false; }
    },
  );

  const manageCompatibilityPolicy = async (action: string) => {
    if (process.platform !== "darwin") throw new Error("此政策入口仅供 macOS 使用");
    const policy = new MacCompatibilityPolicy(paths);
    if (action === "status") return (await policy.load()).status;
    if (!["refresh","import"].includes(action)) throw new Error("政策操作无效");
    if (updateInFlight) throw new Error("Core 更新／启动验证仍在进行，不能替换政策");
    return resourceLocationManager.withDeploymentOperation(async () => {
      if (action === "refresh") return policy.refresh();
      const result = await dialog.showOpenDialog({title:"匯入已签署相容性政策",properties:["openFile"],filters:[{name:"Signed compatibility policy",extensions:["json"]}]});
      if (result.canceled || !result.filePaths[0]) return null;
      const {readFile,stat} = await import("node:fs/promises");
      if ((await stat(result.filePaths[0])).size > 1024*1024) throw new Error("政策文件超过 1 MiB");
      const accepted = await policy.accept(await readFile(result.filePaths[0]));
      logStore.append("desktop","system",`相容性政策已验证：${accepted.authority} / serial ${accepted.serial} / ${accepted.digest}`);
      return accepted;
    });
  };
  handle("modules:compatibilityPolicy", (_event, action: string) => manageCompatibilityPolicy(action));

  handle("modules:cancelMaibotUpdate", (): boolean => { updateCancelRequested = true; moduleUpdater.cancelMaiBotUpdate(); return true; });

  handleDeploymentMutation("modules:rollbackMaibot", async (): Promise<void> => {
    const maibot = serviceManager.snapshot().find((service) => service.id === "maibot");
    if (maibot?.managed || (maibot && ["starting", "running", "stopping"].includes(maibot.status))) throw new Error("请先停止 MaiBot，再恢复上一环境");
    await moduleUpdater.rollbackMaiBot();
    await rm(maibotUpdateSelectionPath, { force: true });
    initManager.clearDependencyCache();
    serviceManager.reloadRuntimePaths();
    await broadcastSnapshot();
  });

  handle(
    "modules:refreshVersions",
    async (): Promise<DesktopSnapshot> => {
      return refreshRemoteVersionsNow();
    },
  );

  handle(
    "modules:listMaibotTags",
    async (): Promise<ModuleTagOption[]> => {
      return moduleUpdater.listMaiBotTags();
    },
  );

  handle(
    "data:cancelMaibotBackupOperation",
    async (): Promise<boolean> => {
      if (!maiBotBackupAbortController) {
        return false;
      }
      maiBotBackupAbortController.abort();
      return true;
    },
  );

  handle(
    "data:exportMaibotBackup",
    async (event): Promise<MaiBotBackupExportResult | null> => {
      const sendProgress = (progress: MaiBotBackupProgress): void => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("data:maibot-backup-progress", progress);
        }
      };
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error("Stop MaiBot Core before exporting a backup.");
      }

      const createdAt = new Date().toISOString().replace(/[:.]/gu, "-");
      const mainWindow = getMainWindow();
      const dialogOptions: Electron.SaveDialogOptions = {
        title: "Export MaiBot backup",
        defaultPath: `MaiBot-backup-${createdAt}.maibot-backup.tar.gz`,
        filters: [
          { name: "MaiBot backup", extensions: ["tar.gz", "tgz"] },
          { name: "All files", extensions: ["*"] },
        ],
      };
      const result = mainWindow
        ? await dialog.showSaveDialog(mainWindow, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions);
      if (result.canceled || !result.filePath) {
        return null;
      }
      return withLongPathRepair(() => resourceLocationManager.withDataOperation(() => {
        if (isQuitting()) throw new Error("一键包正在退出，备份或还原未开始。");
        const core = serviceManager.snapshot().find(service => service.id === "maibot");
        if (core?.managed || core?.status === "starting" || core?.status === "running" || core?.status === "stopping") {
          throw new Error("请先停止 MaiBot Core，再执行备份或还原。");
        }
      }, async () => {
      if (maiBotBackupAbortController) {
        throw new Error("已有 MaiBot 迁移任务正在运行。");
      }

      const controller = new AbortController();
      maiBotBackupAbortController = controller;
      try {
        const exportResult = await initManager.exportMaiBotBackup(
          result.filePath,
          app.getVersion(),
          sendProgress,
          controller.signal,
        );
        logStore.append(
          "desktop",
          "system",
          `MaiBot backup exported: ${exportResult.filePath}`,
        );
        return exportResult;
      } catch (error) {
        const cancelled = error instanceof Error && error.name === "AbortError";
        sendProgress({
          operation: "export",
          phase: cancelled ? "cancelled" : "failed",
          percent: 100,
          detail: cancelled ? "已取消导出，正在清理未完成的迁移包" : error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        });
        throw error;
      } finally {
        if (maiBotBackupAbortController === controller) {
          maiBotBackupAbortController = null;
        }
      }
      }));
    },
  );

  handle(
    "data:importMaibotBackup",
    async (event): Promise<MaiBotBackupImportResult | null> => {
      const sendProgress = (progress: MaiBotBackupProgress): void => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("data:maibot-backup-progress", progress);
        }
      };
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error("Stop MaiBot Core before importing a backup.");
      }

      const mainWindow = getMainWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        title: "Import MaiBot backup",
        properties: ["openFile"],
        filters: [
          { name: "MaiBot backup", extensions: ["tar.gz", "tgz"] },
          { name: "All files", extensions: ["*"] },
        ],
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return withLongPathRepair(() => resourceLocationManager.withDataOperation(() => {
        if (isQuitting()) throw new Error("一键包正在退出，备份或还原未开始。");
        const core = serviceManager.snapshot().find(service => service.id === "maibot");
        if (core?.managed || core?.status === "starting" || core?.status === "running" || core?.status === "stopping") {
          throw new Error("请先停止 MaiBot Core，再执行备份或还原。");
        }
      }, async () => {
      if (maiBotBackupAbortController) {
        throw new Error("已有 MaiBot 迁移任务正在运行。");
      }

      const controller = new AbortController();
      maiBotBackupAbortController = controller;
      try {
        const importResult = await initManager.importMaiBotBackup(
          result.filePaths[0],
          sendProgress,
          controller.signal,
        );
        logStore.append(
          "desktop",
          "system",
          `MaiBot backup imported: ${importResult.sourcePath}`,
        );
        await broadcastSnapshot();
        return importResult;
      } catch (error) {
        const cancelled = error instanceof Error && error.name === "AbortError";
        sendProgress({
          operation: "import",
          phase: cancelled ? "cancelled" : "failed",
          percent: 100,
          detail: cancelled ? "已取消导入，必要时已回退原 data/config 目录" : error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        });
        throw error;
      } finally {
        if (maiBotBackupAbortController === controller) {
          maiBotBackupAbortController = null;
        }
      }
      }));
    },
  );

  handleRuntimeMutation(
    "data:importMaibotDb",
    async (): Promise<MaiBotDataImportResult | null> => {
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error("Stop MaiBot Core before importing the database.");
      }

      const mainWindow = getMainWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        title: "Import MaiBot database",
        properties: ["openFile"],
        filters: [
          { name: "MaiBot database", extensions: ["db"] },
          { name: "All files", extensions: ["*"] },
        ],
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      const importResult = await initManager.importMaiBotDatabase(
        result.filePaths[0],
      );
      logStore.append(
        "desktop",
        "system",
        `MaiBot.db imported: ${importResult.sourcePath} -> ${importResult.destPath}`,
      );
      await broadcastSnapshot();
      return importResult;
    },
  );

  handleRuntimeMutation(
    "data:importMaibotConfig",
    async (
      _event,
      fileName: MaiBotConfigFileName,
    ): Promise<MaiBotConfigImportResult | null> => {
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error("Stop MaiBot Core before importing config files.");
      }

      if (fileName !== "bot_config.toml" && fileName !== "model_config.toml") {
        throw new Error(`Unsupported config file: ${fileName}`);
      }

      const mainWindow = getMainWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        title: `Import ${fileName}`,
        properties: ["openFile"],
        filters: [
          { name: "TOML files", extensions: ["toml"] },
          { name: "All files", extensions: ["*"] },
        ],
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      const importResult = await initManager.importMaiBotConfig(
        fileName,
        result.filePaths[0],
      );
      logStore.append(
        "desktop",
        "system",
        `MaiBot ${fileName} imported: ${importResult.sourcePath} -> ${importResult.destPath}`,
      );
      await broadcastSnapshot();
      return importResult;
    },
  );

  handle(
    "data:getMaibotStorageStats",
    async (): Promise<MaiBotStorageStats> => {
      return initManager.getMaiBotStorageStats();
    },
  );

  handleRuntimeMutation(
    "data:cleanupMaibotStorage",
    async (
      _event,
      target: MaiBotStorageCleanupTarget,
    ): Promise<MaiBotStorageCleanupResult> => {
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error("Stop MaiBot Core before cleaning local data.");
      }

      const result = await initManager.cleanupMaiBotStorage(target);
      logStore.append(
        "desktop",
        "system",
        `MaiBot storage cleanup ${target}: ${result.removedEntries.length} entries, ${result.removedBytes} bytes`,
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handleRuntimeMutation(
    "data:resetMaibotData",
    async (): Promise<MaiBotDataResetResult> => {
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error("Stop MaiBot Core before resetting data.");
      }

      const resetResult = await initManager.resetMaiBotData();
      logStore.append(
        "desktop",
        "system",
        `MaiBot data reset (${resetResult.removedEntries.length} entries): ${resetResult.dataDir}`,
      );
      await broadcastSnapshot();
      return resetResult;
    },
  );

  handle(
    "launcher:resetSettings",
    async (): Promise<LauncherResetResult> => {
      return resourceLocationManager.withPathOperation(() => resetLauncherSettings());
    },
  );

  handle(
    "launcher:resetAll",
    async (): Promise<LauncherResetResult> => {
      return resourceLocationManager.withPathOperation(() => resetLauncherAll());
    },
  );

  handle(
    "launcher:saveNetworkProxySettings",
    async (
      _event,
      settings: NetworkProxySettings,
    ): Promise<NetworkProxySettings> => {
      const result = await networkProxyManager.saveSettings(settings);
      logStore.append(
        "desktop",
        "system",
        result.enabled
          ? `\u7f51\u7edc\u4ee3\u7406\u5df2\u542f\u7528: 127.0.0.1:${result.port}`
          : "\u7f51\u7edc\u4ee3\u7406\u5df2\u5173\u95ed",
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handle(
    "launcher:saveUiSettings",
    async (
      _event,
      settings: LauncherUiSettings,
    ): Promise<LauncherUiSettings> => {
      const result = await launcherUiSettingsManager.saveSettings(settings);
      logStore.append(
        "desktop",
        "system",
        "启动器界面设置已保存",
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handle("launcher:getSourceSettings", (): SourceSettings => {
    return sourceSettingsManager.getSettings();
  });

  handle(
    "launcher:saveSourceSettings",
    async (_event, settings: SourceSettingsUpdate): Promise<SourceSettings> => {
      const result = await sourceSettingsManager.saveSettings(settings);
      logStore.append(
        "desktop",
        "system",
        `Source settings saved: python=${result.python.length}`,
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handle(
    "launcher:resetSourceSettings",
    async (): Promise<SourceSettings> => {
      const result = await sourceSettingsManager.resetSettings();
      logStore.append(
        "desktop",
        "system",
        `Source settings reset to defaults: python=${result.python.length}`,
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handle(
    "launcher:selectAppIcon",
    async (_event, iconId: AppIconId): Promise<AppIconSettings> => {
      const result = await appIconManager.select(iconId);
      applyAppIcon();
      return result;
    },
  );

  handle(
    "launcher:checkUpdate",
    async (): Promise<LauncherUpdateInfo> => {
      return publicLauncherUpdateInfo(await checkLauncherUpdate());
    },
  );

  handle(
    "launcher:downloadAndInstallUpdate",
    async (event): Promise<LauncherUpdateApplyResult> => {
      const sendProgress = (progress: LauncherUpdateDownloadProgress): void => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("launcher:update-download-progress", progress);
        }
      };

      sendProgress({
        phase: "checking",
        receivedBytes: 0,
      });
      if (macLauncherUpdater) {
        await assertLauncherUpdateAllowed(serviceManager);
        return resourceLocationManager.withDataOperation(assertServicesStoppedForResourceMove, async () => {
          const update = await macLauncherUpdater.download(() => sendProgress({ phase: "downloading", receivedBytes: 0 }));
          // Close the common runtime gate synchronously before releasing the
          // exclusive lease, then let Squirrel install and relaunch after cleanup.
          requestQuitForLauncherUpdate();
          try { sendProgress({ phase: "completed", receivedBytes: update.assetSize ?? 0, totalBytes: update.assetSize, percent: 100 }); }
          catch { /* The closing window cannot invalidate a natively staged update. */ }
          return { update, started: true, willQuit: true };
        });
      }
      if (componentPolicy().coreOnly) throw new UnsupportedPlatformFeatureError("Alpha 启动器自动更新（尚未配置下游发行源，请手动替换 App）");
      await assertLauncherUpdateAllowed(serviceManager);
      const update = await checkLauncherUpdate();
      if (!update.available) {
        throw new Error(update.latestAssetUnavailable
          ? `最新版本 ${update.latestTag ?? ""} 暂无可用的${launcherUpdatePackageLabel()}`
          : "当前启动器已经是最新版本");
      }

      const download = await downloadLauncherUpdate(
        paths,
        update,
        sendProgress,
      );
      await assertLauncherUpdateAllowed(serviceManager);
      const installerPath = download.installerPath;
      let willQuit = false;
      if (process.platform === "win32") {
        const child = spawn(installerPath, [], {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        child.unref();
        willQuit = true;
      } else {
        const openError = await shell.openPath(installerPath);
        if (openError) {
          throw new Error(`安装包打开失败：${openError}`);
        }
      }
      sendProgress({
        phase: "completed",
        assetName: update.assetName,
        receivedBytes: download.receivedBytes,
        totalBytes: download.totalBytes,
        percent: 100,
      });
      logStore.append(
        "desktop",
        "system",
        `启动器更新安装包已打开: ${installerPath}`,
      );
      if (willQuit) {
        setTimeout(() => requestQuit(), 800);
      }
      return {
        update: publicLauncherUpdateInfo(update),
        installerPath,
        started: true,
        willQuit,
      };
    },
  );

  handle("launcher:quit", (): void => {
    requestQuit();
  });

  handle("pythonDeps:getState", (): PythonEnvironmentState => {
    return pythonDependencyManager.getState();
  });

  handle(
    "pythonDeps:saveSourcePreset",
    async (
      _event,
      preset: PythonPackageSourcePreset,
    ): Promise<PythonEnvironmentState> => {
      const state = await pythonDependencyManager.saveSourcePreset(preset);
      await broadcastSnapshot();
      return state;
    },
  );

  handle(
    "pythonDeps:listVersions",
    async (
      _event,
      packageName: ManagedPythonPackageName,
    ): Promise<PythonPackageVersionList> => {
      return pythonDependencyManager.listVersions(packageName);
    },
  );

  handleDeploymentMutation(
    "pythonDeps:installVersion",
    async (
      _event,
      request: PythonPackageInstallRequest,
    ): Promise<PythonPackageInstallResult> => {
      const maibot = serviceManager
        .snapshot()
        .find((service) => service.id === "maibot");
      if (
        maibot?.managed ||
        maibot?.status === "starting" ||
        maibot?.status === "running" ||
        maibot?.status === "stopping"
      ) {
        throw new Error(
          "Stop MaiBot Core before updating Python dependencies.",
        );
      }

      logStore.append(
        "desktop",
        "system",
        `Installing Python dependency: ${request.packageName}==${request.version}`,
      );
      const result = await pythonDependencyManager.installVersion(request);
      logStore.append(
        "desktop",
        "system",
        `Python dependency installed: ${result.packageName}==${result.version} -> ${result.targetDir}`,
      );
      await broadcastSnapshot();
      return result;
    },
  );

  handleRuntimeMutation(
    "services:start",
    async (_event, serviceId: ServiceId, expectedBotId?: string): Promise<ServiceDescriptor> => {
      cancelAutoStart();
      const descriptor = await serviceManager.runLauncherAction(serviceId, "start", expectedBotId);
      await broadcastSnapshot();
      return descriptor;
    },
  );

  handleRuntimeMutation(
    "services:stop",
    async (_event, serviceId: ServiceId, expectedBotId?: string): Promise<ServiceDescriptor> => {
      cancelAutoStart();
      const descriptor = await serviceManager.runLauncherAction(serviceId, "stop", expectedBotId);
      await broadcastSnapshot();
      return descriptor;
    },
  );

  handleRuntimeMutation(
    "services:restart",
    async (_event, serviceId: ServiceId): Promise<ServiceDescriptor> => {
      cancelAutoStart();
      const descriptor = await serviceManager.runLauncherAction(serviceId, "restart");
      await broadcastSnapshot();
      return descriptor;
    },
  );

  handleRuntimeMutation(
    "services:startAll",
    async (): Promise<ServiceDescriptor[]> => {
      cancelAutoStart();
      try {
        return await serviceManager.runLauncherGroupAction("start");
      } finally {
        await broadcastSnapshot();
      }
    },
  );

  handleRuntimeMutation("services:stopAll", async (): Promise<ServiceDescriptor[]> => {
    cancelAutoStart();
    const services = await serviceManager.runLauncherGroupAction("stop");
    await broadcastSnapshot();
    return services;
  });

  handle("services:selectMaiBotInstance", (_event, botId: unknown): void => {
    if (botId !== null && (typeof botId !== "string" || !/^[0-9a-f]{32}$/u.test(botId))) {
      throw new Error("无效的麦麦实例 ID");
    }
    serviceManager.selectMaiBotInstance(botId);
  });

  handleRuntimeMutation("services:startMaiBotHost", async (): Promise<ServiceDescriptor> => {
    cancelAutoStart();
    const service = await serviceManager.startMaiBotHost();
    await broadcastSnapshot();
    return service;
  });

  handleRuntimeMutation("services:prepareMaiBotWebui", async (): Promise<ServiceDescriptor> => {
    cancelAutoStart();
    const service = await serviceManager.prepareMaiBotWebui();
    await broadcastSnapshot();
    return service;
  });

  handleRuntimeMutation("services:stopMaiBotHost", async (): Promise<ServiceDescriptor> => {
    cancelAutoStart();
    if (await serviceManager.detectMaiBotLaunchMode() !== "host") throw new Error("当前 MaiBot 未提供独立宿主管理");
    const service = await serviceManager.stop("maibot");
    await broadcastSnapshot();
    return service;
  });

  handle("services:refresh", async (): Promise<ServiceDescriptor[]> => {
    const services = await serviceManager.refresh();
    await broadcastSnapshot();
    return services;
  });

  handleRuntimeMutation(
    "services:saveCommandConfig",
    async (
      _event,
      config: ServiceCommandUpdate,
    ): Promise<DesktopSnapshot["serviceCommands"]> => {
      const configs = await serviceManager.saveCommandConfig(config);
      await broadcastSnapshot();
      return configs;
    },
  );

  handleRuntimeMutation(
    "services:resetCommandConfig",
    async (
      _event,
      serviceId: ServiceId,
    ): Promise<DesktopSnapshot["serviceCommands"]> => {
      const configs = await serviceManager.resetCommandConfig(serviceId);
      await broadcastSnapshot();
      return configs;
    },
  );

  handleRuntimeMutation(
    "services:saveTerminalSettings",
    async (_event, settings: TerminalSettings): Promise<TerminalSettings> => {
      const config = await serviceManager.saveTerminalSettings(settings);
      await broadcastSnapshot();
      return config;
    },
  );

  handleRuntimeMutation(
    "services:saveStartupSettings",
    async (
      _event,
      settings: ServiceStartupSettings,
    ): Promise<ServiceStartupSettings> => {
      if (!settings || typeof settings.useLocalDashboard !== "boolean" ||
        (settings.autoStartServices !== undefined && typeof settings.autoStartServices !== "boolean") ||
        (settings.openAtLogin !== undefined && typeof settings.openAtLogin !== "boolean")) throw new Error("无效的启动设置");
      if (settings.openAtLogin !== undefined && settings.openAtLogin !== readOpenAtLogin(app)) saveOpenAtLogin(app, settings.openAtLogin);
      await serviceManager.saveStartupSettings(settings);
      const config = readStartupSettings();
      logStore.append(
        "desktop",
        "system",
        `启动设置：登录自启=${config.openAtLogin === true}，自动启动服务=${config.autoStartServices === true}，本地 Dashboard=${config.useLocalDashboard}`,
      );
      await broadcastSnapshot();
      return config;
    },
  );

  handle("resources:choosePath", async (_event, key: RuntimeResourcePathKey, mode: ResourcePathMode): Promise<string | null> => {
    if (!["maibot", "napcat", "snowluma"].includes(key) || !["copy", "existing"].includes(mode)) throw new Error("无效的目录操作");
    return resourceLocationManager.withPathOperation(async () => {
      assertServicesStoppedForResourceMove();
      const window = getMainWindow();
      const label = resourceLocationManager.getPathConfigs().find((config) => config.key === key)!.label;
      const options: Electron.OpenDialogOptions = {
        title: mode === "copy" ? `${label}：选择空目录作为复制目标（保留原目录）` : `${label}：选择已有组件目录`,
        properties: mode === "copy" ? ["openDirectory", "createDirectory"] : ["openDirectory"],
      };
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : result.filePaths[0] ?? null;
    });
  });
  const instanceRegistry = paths.instanceRegistryRoot ? new InstanceRegistry(paths.instanceRegistryRoot) : undefined;
  const requireRegistry = (): InstanceRegistry => {
    if (!instanceRegistry) throw new Error("实例索引尚未初始化，请完全退出并重新启动。");
    return instanceRegistry;
  };
  handle("instances:list", () => instanceRegistry?.snapshot() ?? null);
  handle("instances:create", (_event, request: InstanceCreateRequest) => resourceLocationManager.withPathOperation(async () => requireRegistry().create(request, [paths.installRoot, ...(paths.appBundleRoot ? [paths.appBundleRoot] : [])])));
  handle("instances:rename", (_event, id: string, name: string) => resourceLocationManager.withPathOperation(async () => {
    const state = requireRegistry().rename(id, name);
    if (id === paths.activeInstanceId) { paths.activeInstanceName = name.trim(); getMainWindow()?.setTitle(`MaiBot OneKey · ${paths.activeInstanceName}`); }
    await broadcastSnapshot();
    return state;
  }));
  handle("instances:remove", (_event, id: string) => resourceLocationManager.withPathOperation(async () => requireRegistry().remove(id)));
  handle("instances:select", (_event, id: string) => resourceLocationManager.withPathOperation(async () => {
    assertServicesStoppedForResourceMove();
    const registry = requireRegistry();
    if (id === paths.activeInstanceId) return;
    const target = registry.snapshot().instances.find(item => item.id === id);
    if (!target) throw new Error("实例不存在。");
    const window = getMainWindow();
    const options: Electron.MessageBoxOptions = { type: "question", title: "切换实例", message: `切换到“${target.name}”并重启启动器？`, detail: "当前服务必须已停止。重启后将加载目标实例自己的配置。", buttons: ["切换并重启", "取消"], defaultId: 1, cancelId: 1 };
    const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (answer.response !== 0) return;
    autoStart.cancel();
    const restartFile = !app.isPackaged && process.env.ELECTRON_RENDERER_URL ? process.env[DEV_RESTART_FILE_ENV] : undefined;
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL && !restartFile) throw new Error("当前开发进程不支持完整重启，请退出后使用 bun run dev 重新启动，再切换实例。");
    registry.select(id);
    try {
      if (restartFile) writeFileSync(restartFile, "restart", { flag: "wx" });
      else app.relaunch(instanceRelaunchOptions({ platform: process.platform, packaged: app.isPackaged,
        bundleRoot: paths.appBundleRoot, execPath: process.execPath, argv: process.argv }));
    } catch (error) {
      if (paths.activeInstanceId) registry.select(paths.activeInstanceId);
      throw error;
    }
    app.quit();
  }));
  handle("resources:inspectPath", (_event, key: RuntimeResourcePathKey, path: string, mode: ResourcePathMode): Promise<ResourcePathPlan> => resourceLocationManager.inspectPath(key, path, mode));
  handle("resources:applyPath", async (_event, plan: ResourcePathPlan): Promise<RuntimeResourcePathChangeResult> => {
    const result = await resourceLocationManager.applyPlan(plan);
    logStore.append("desktop", "system", `组件目录已${plan.mode === "copy" ? "复制并切换" : "切换"}: ${result.previousPath} -> ${result.path}`);
    await broadcastSnapshot().catch((error) => logStore.append("desktop", "system", `目录已切换，界面刷新失败: ${String(error)}`));
    return result;
  });
  handle("resources:cancelOperation", (_event, operationId: string): boolean => resourceLocationManager.cancelOperation(operationId));
  handle("resources:getProgress", (): ResourcePathProgress | null => resourceLocationManager.getProgress());

  handle("logs:list", (): LogEntry[] => logStore.list());

  handle("logs:clear", (): void => {
    logStore.clear();
    void broadcastSnapshot();
  });

  handle("desktop:openLogsDirectory", async (): Promise<void> => {
    await mkdir(paths.logsRoot, { recursive: true });
    await shell.openPath(paths.logsRoot);
  });

  handle(
    "desktop:chooseCloseAction",
    async (_event, action: CloseAction): Promise<void> => {
      const mainWindow = getMainWindow();

      if (action === "minimize") {
        mainWindow?.hide();
        return;
      }

      requestQuit();
    },
  );

  handle("desktop:show", (): void => showMainWindow());

  handle("desktop:window:minimize", (): void => {
    getMainWindow()?.minimize();
  });

  handle("desktop:window:toggleMaximize", toggleMaximize);
  handle("desktop:window:toggleFullscreen", toggleFullscreen);

  handle("desktop:window:close", (): void => {
    getMainWindow()?.close();
  });

  handle(
    "desktop:window:setMiniMode",
    (_event, enabled: boolean): Promise<WindowState> => windowOperations.run(() => applyMiniMode(enabled === true)),
  );

  handle(
    "desktop:window:startResize",
    (
      _event,
      edge: WindowResizeEdge,
      screenX: number,
      screenY: number,
    ): WindowState => startWindowResize(edge, screenX, screenY),
  );

  handle(
    "desktop:window:resizeTo",
    (_event, screenX: number, screenY: number): WindowState =>
      resizeWindowTo(screenX, screenY),
  );

  handle(
    "desktop:window:finishResize",
    (): WindowState => finishWindowResize(),
  );

  handle(
    "desktop:window:getState",
    (): WindowState => readManagedWindowState(getMainWindow()),
  );

  void broadcastSnapshot().catch((error) => logStore.append("desktop", "system", `启动状态检查失败: ${String(error)}`));

  return {
    toggleFullscreen,
    leaveFullscreen,
    toggleMaximize,
    cancelBackupOperation: () => { maiBotBackupAbortController?.abort(); coreImport.cancel(); },
    cancelUpdateForQuit: () => { updateShutdownRequested = true; moduleUpdater.cancelMaiBotUpdate(); macLauncherUpdater?.cancelForQuit(); },
    importCompatibilityPolicy: async () => {
      try {
        const status = await manageCompatibilityPolicy("import");
        if (status) await dialog.showMessageBox({type:"info",message:"相容性政策签名已验证",detail:`${status.authority}\nserial ${status.serial}\n可用 Core：${status.versions.join("、")}\n回到 GUI 重新检查或重试安装。现有资料未修改。`});
      } catch(error) { dialog.showErrorBox("政策未匯入，现有资料保留",String(error)); }
    },
    normalWindowBounds: () => {
      const window = getMainWindow();
      if (!window || window.isDestroyed()) return undefined;
      return miniMode ? miniRestoreBounds ?? undefined : isShellWindowMaximized(window) ? getShellRestoreBounds(window) : window.getNormalBounds();
    },
    dispose: () => {
      autoStart.cancel();
      app.off("before-quit", cancelAutoStart);
      resourceLocationManager.off("operation-change", onResourceOperation);
      resourceLocationManager.off("progress", onResourceProgress);
    },
  };
}
