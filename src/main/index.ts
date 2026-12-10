import { componentPolicy } from "./services/component-policy";
import { RuntimeOperationLock } from "./services/runtime-operation-lock";
import { GracefulQuit } from "./graceful-quit";
import { prepareDevPythonEnvironment } from "../../scripts/dev/prepare-python-environment";
import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  nativeImage,
  net,
  protocol,
  screen,
  shell,
  Tray,
} from "electron";
import { readFile, stat } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { externalDataRoot } from "./platform/data-root";
import { pathToFileURL } from "node:url";
import type { AppIconId } from "../shared/contracts";
import { registerAppIpc } from "./ipc/app";
import { registerPtyIpc } from "./ipc/pty";
import { PtySessionManager } from "./pty/pty-session-manager";
import { InitManager } from "./services/init-manager";
import { acquireInstallInstanceLock } from "./services/instance-lock";
import { AppIconManager } from "./services/app-icon-manager";
import {
  cleanupLauncherUpdateDownloads,
  type LauncherUpdateCleanupResult,
} from "./services/launcher-update-cleanup";
import { cleanupMaiBotPrivacyLeakOnce } from "./services/maibot-privacy-cleanup";
import { MaiBotDeploymentManager } from "./services/maibot-deployment-manager";
import { LogStore } from "./services/log-store";
import { LauncherUiSettingsManager } from "./services/launcher-ui-settings-manager";
import { ModuleUpdater } from "./services/module-updater";
import { NetworkProxyManager } from "./services/network-proxy-manager";
import { configureRuntimePaths } from "./services/paths";
import { prepareMacRuntime } from "./services/macos-bootstrap-order";
import { instanceRelaunchOptions } from "./services/instance-relaunch";
import type { LegacyChooser } from "./services/macos-instance-bootstrap";
import { PythonDependencyManager } from "./services/python-dependency-manager";
import { ResourceLocationManager } from "./services/resource-location-manager";
import { ServiceManager } from "./services/service-manager";
import { SourceSettingsManager } from "./services/source-settings-manager";
import { MacOfficialSources } from "./services/macos-safe-update";
import { MacDataImport } from "./services/macos-data-import";
import { isWindowVisuallyMaximized } from "./window-state";
import { externalHttpUrl, isAllowedGuestUrl, sameRendererDocument, allowedGuestPermission, installCoreArchiveGuard, hasManagedArchiveBoundary } from "./security-policy";
import { clampWindowBounds, readWindowBounds, saveWindowBounds } from "./window-bounds-store";
import { installWindowAudit } from "./window-audit";
import { presentPrimaryWindow, preserveInstanceWindowTitle } from "./window-presentation";
import { recordLaunch } from "./services/launch-diagnostics";
import { backupPersistence, persistenceProblem, recoverExistingEnvironment, recoveryGenerations, importExistingDeployment } from "./services/deployment-recovery";
import { MacCompatibilityPolicy } from "./services/macos-compatibility-policy";
import { readMaiBotDeployment } from "./services/maibot-deployment-state";
import { describeStartupFailure, presentFatalStartupError, writeStartupFailureLog } from "./services/startup-failure";

let startupLogRoot: string | undefined;
let fatalErrorReported = false;
const rendererUrl = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href;

// Explicit opt-in for isolated QA; normal launches retain upstream registry paths.
const isolatedDataRoot = process.env.MAIBOT_ONEKEY_DATA_ROOT;
if (isolatedDataRoot) {
  const bundleRoot = app.isPackaged && process.platform === "darwin" ? resolve(process.resourcesPath, "../..") : resolve(process.resourcesPath);
  const root = externalDataRoot(isolatedDataRoot, bundleRoot);
  mkdirSync(root, { recursive: true });
  app.setPath("appData", root);
}

function reportStartupFailure(error: unknown): void {
  const { title, message } = describeStartupFailure(error);
  const details = error instanceof Error ? error.stack ?? message : message;
  const roots: string[] = [];
  // Even resolving the normal log location may fail during early startup.
  try { roots.push(startupLogRoot ?? join(app.getPath("appData"), "MaiBotOneKeyDesktop", "logs")); }
  catch { /* Use the independent temporary directory below. */ }
  roots.push(join(tmpdir(), "MaiBotOneKeyDesktop", "startup-logs"));
  const logResult = writeStartupFailureLog(error, roots);
  console.error("MaiBot OneKey 启动失败", details);
  dialog.showErrorBox(title, `${message}\n\n${logResult}`);
}

// Install before constructing managers so early synchronous failures are visible too.
function handleFatalError(error: unknown): void {
  if (fatalErrorReported) return;
  fatalErrorReported = true;
  void presentFatalStartupError(error, {
    platform: process.platform, ready: app.isReady(), whenReady: () => app.whenReady(),
    report: reportStartupFailure, exit: code => app.exit(code),
  }).catch(reportError => console.error("Fatal startup reporting failed", reportError));
}
process.on("uncaughtException", handleFatalError);
process.on("unhandledRejection", handleFatalError);

const APP_ICON_ASSET_SCHEME = "maibot-app-icon";

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_ICON_ASSET_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

// Chromium storage paths must be configured before ready on every platform.
// macOS native migration/recovery dialogs wait separately for native readiness.
void bootstrap().catch(handleFatalError);
async function bootstrap(): Promise<void> {
let mainWindow: BrowserWindow | null = null;
const chooseLegacy: LegacyChooser = (roots) => {
      const response = dialog.showMessageBoxSync({ type: "question", title: "发现旧版 OneKey 数据", message: "请选择本次使用的实例",
        detail: `以下目录只来自 OneKey 旧格式数据区，不包含 QA 或 uv。\n${roots.join("\n")}\n\n接入前会备份目录配置与盘点记录；只登记所选目录，不搬移或合并聊天资料。选择全新实例会保留所有旧目录。`,
        buttons: ["退出", "建立全新实例", ...roots.map(root => `接入 ${root.split("/").pop()}`)], defaultId: 0, cancelId: 0 });
      if (response === 0) throw new Error("已取消旧实例接入，未建立新部署。");
      return response === 1 ? undefined : roots[response - 2];
};
const preparedPaths = app.isPackaged && process.platform === "darwin"
  ? await prepareMacRuntime({
      configure: (choose, configureBrowserPaths) => configureRuntimePaths(choose, { configureBrowserPaths }),
      whenReady: () => app.whenReady(),
      chooseLegacy,
      relaunch: () => app.relaunch(instanceRelaunchOptions({ platform: process.platform, packaged: app.isPackaged,
        bundleRoot: resolve(process.resourcesPath, "../.."), execPath: process.execPath, argv: process.argv })),
      exit: () => app.exit(0),
    })
  : configureRuntimePaths(chooseLegacy);
if (!preparedPaths) return;
const runtimePaths = preparedPaths;
startupLogRoot = runtimePaths.logsRoot;
// Electron's OS-managed lock is released on crashes and can notify the running window.
if (!app.requestSingleInstanceLock()) {
  // A repeated icon/launch request is a normal activation. The lock API has
  // already notified the first process. Never block this duplicate process in
  // a native error dialog, especially before Electron's ready event.
  appendFileSync(join(runtimePaths.logsRoot, "desktop.log"), `[${new Date().toISOString()}] [system] existing instance notified; duplicate launch exiting\n`);
  app.exit(0);
  return;
}
app.on("second-instance", () => {
  if (app.isReady() && mainWindow) showMainWindow();
});

const instanceLock = acquireInstallInstanceLock(runtimePaths);
const runtimeOperationLock = new RuntimeOperationLock();
const resourceLocationManager = new ResourceLocationManager(
  runtimePaths,
  app.isPackaged || Boolean(runtimePaths.instanceRegistryRoot),
  runtimeOperationLock,
  () => {
    const active = serviceManager.snapshot().filter((service) => service.managed || ["starting", "running", "stopping"].includes(service.status));
    if (active.length) throw new Error(`请先停止所有服务，再操作组件目录：${active.map((service) => service.name).join("、")}`);
  },
);
const resourceLock = (() => {
  try {
    return instanceLock.acquired ? resourceLocationManager.acquireInitialLock() : { acquired: true };
  } catch (error) {
    resourceLocationManager.release();
    instanceLock.release();
    throw error;
  }
})();
const logStore = new LogStore(runtimePaths);
logStore.append("desktop", "system", `startup: browser paths configured before ready=${!app.isReady()}`);
const initManager = new InitManager(runtimePaths);
const networkProxyManager = new NetworkProxyManager(runtimePaths);
const launcherUiSettingsManager = new LauncherUiSettingsManager(runtimePaths);
const sourceSettingsManager = process.platform === "darwin" ? new MacOfficialSources(runtimePaths) : new SourceSettingsManager(runtimePaths);
const moduleUpdater = new ModuleUpdater(runtimePaths);
const pythonDependencyManager = new PythonDependencyManager(
  runtimePaths,
  sourceSettingsManager,
);
const maiBotDeploymentManager = new MaiBotDeploymentManager(runtimePaths, sourceSettingsManager);
initManager.setDeploymentManager(maiBotDeploymentManager);
moduleUpdater.setDeploymentManager(maiBotDeploymentManager);
    recordLaunch(runtimePaths, { version: app.getVersion(), name: app.getName(), appPath: app.getAppPath() });
    if (app.isPackaged && process.platform === "darwin") {
      await app.whenReady();
      let preflightQuitRequested = false;
      const cancelPreflightQuit = (event: Electron.Event): void => {
        event.preventDefault();
        preflightQuitRequested = true;
        maiBotDeploymentManager.cancel();
      };
      app.on("before-quit", cancelPreflightQuit);
      try {
      const importRecoveries = await new MacDataImport(runtimePaths).recover();
      if (importRecoveries.length) {
        const notice = await dialog.showMessageBox({ type: "warning", title: "已處理中斷的資料匯入", message: "中斷的 TEST 匯入已回復並完成資料雜湊核對", detail: `未完成的 TEST 沒有登記為成功。快照與中斷資料仍保留；可重新選擇原始封存再試。\n\n匯入交易（與 Core 更新分開）：\n${importRecoveries.join("\n")}`, buttons: ["繼續啟動", "退出"], defaultId: 0, cancelId: 1 });
        if (notice.response === 1) preflightQuitRequested = true;
      }
      const startupRecoveries = await maiBotDeploymentManager.recoverSafeUpdate();
      if (startupRecoveries.length) {
        const restoredPair = startupRecoveries.some(recovery => recovery.outcome === "restored-pair");
        const hasCurrentDeployment = Boolean(readMaiBotDeployment(runtimePaths.maibotRoot));
        const diagnostic = JSON.stringify({ kind: "OneKey startup update recovery", instanceId: runtimePaths.activeInstanceId,
          root: runtimePaths.maibotRoot, recoveries: startupRecoveries,
          scope: "Local paired config/data/plugins and, when present, host/bots; external plugin service state is not covered. Service health is checked after continuing." }, null, 2);
        let copied = false;
        while (!preflightQuitRequested) {
          const response = await dialog.showMessageBox({ type: "warning", title: "已处理上次中断的更新",
            message: copied ? "诊断信息已复制，可继续" : restoredPair ? "已恢复更新前的配对环境与资料" : hasCurrentDeployment ? "上次更新在切换前中断，原环境与资料保留" : "上次首次安装已中断，尚未建立 Core 部署",
            detail: (hasCurrentDeployment ? "中断后的资料与诊断仍保留。继续后会检查并启动现有 Core；若无法启动，会显示错误。" : "未完成的安装与诊断保留，尚未报告安装成功。继续后可重新准备 Core。") + "插件的远端或资料目录外部状态不在快照内。\n\n" + diagnostic,
            buttons: ["继续启动", "复制诊断信息", "退出"], defaultId: 0, cancelId: 2 });
          if (response.response === 1) { clipboard.writeText(diagnostic); copied = true; continue; }
          if (response.response === 2) preflightQuitRequested = true;
          break;
        }
      }
      let problem = persistenceProblem(runtimePaths.maibotRoot);
      while (problem && !preflightQuitRequested) {
        const generations = recoveryGenerations(runtimePaths.maibotRoot);
        const response = await dialog.showMessageBox({ type: "warning", title: "MaiBot 实例需要修复", message: "保留现有数据，选择修复方式",
          detail: `${problem}\n\n实例：${runtimePaths.activeInstanceId}\nCore：${runtimePaths.maibotRoot}\n受影响资料：config（含模型设置）、data（含聊天数据库）、plugins、host／bots（若存在）、部署记录。\n修复会先在 .onekey/recovery-backups 保存以上资料与恢复说明；旧 Python generation 不删除。可先在 Finder 备份或恢复离线备份。`,
          buttons: ["退出", "在 Finder 查看", "选择已完成的 OneKey 实例并复制恢复", "备份并重新验证现有部署", ...generations.map(generation => `备份后接回配对环境 ${generation}`), "匯入已簽署相容性政策"], defaultId: 0, cancelId: 0 });
        if (response.response === 0 || preflightQuitRequested) {
          resourceLocationManager.release(); instanceLock.release(); app.exit(0); return;
        }
        if (response.response === 1) { await shell.openPath(runtimePaths.maibotRoot); continue; }
        try {
          if (response.response === 4 + generations.length) {
            const selected=await dialog.showOpenDialog({title:"匯入已簽署相容性政策",properties:["openFile"],filters:[{name:"Signed policy",extensions:["json"]}]});
            if(!selected.canceled && selected.filePaths[0]) {
              if((await stat(selected.filePaths[0])).size > 1024*1024)throw new Error("政策檔案超過 1 MiB");
              await new MacCompatibilityPolicy(runtimePaths).accept(await readFile(selected.filePaths[0]));
            }
          } else if (response.response === 2) {
            const selected = await dialog.showOpenDialog({title:"选择既有 OneKey 的 MaiBot 目录（来源只读，复制到正式资料区）",properties:["openDirectory"]});
            if (!selected.canceled && selected.filePaths[0]) {
              const confirm=await dialog.showMessageBox({type:"warning",message:"複製完整配對實例進行復原？",detail:`來源：${selected.filePaths[0]}\n目標：${runtimePaths.maibotRoot}\n現有設定、聊天與插件將先備份並另存；來源不修改。只在複製環境驗證完成後切換，不混用舊資料庫。`,buttons:["取消","備份後複製復原"],defaultId:0,cancelId:0});
              if(confirm.response===1)await importExistingDeployment(runtimePaths,selected.filePaths[0],true);
            }
          } else if (response.response >= 4) {
            await recoverExistingEnvironment(runtimePaths, generations[response.response - 4]);
          } else {
            let version: string | undefined;
            try { version = readMaiBotDeployment(runtimePaths.maibotRoot)?.packageVersion; } catch { /* Damaged metadata is backed up below. */ }
            const backup = await backupPersistence(runtimePaths.maibotRoot,join(runtimePaths.runtimeRoot,"python/bin/python3.13"));
            if (preflightQuitRequested) break;
            if (existsSync(join(runtimePaths.maibotRoot,".onekey","pending.json"))) throw new Error("舊版交易未完成，請以完整配對實例或離線備份復原；原資料已保留。");
            if (!version) throw new Error("部署记录缺失或损坏，不能猜测版本重新安装。备份已保留；请接回已验证的配对环境，或选择完整配对实例复制恢复。");
            if (preflightQuitRequested) throw new Error("已取消修復，原資料保留");
            if (!version) throw new Error("沒有相容的正式版，請檢查網路與政策後重試");
            await maiBotDeploymentManager.install(version, progress => { if (progress.log) logStore.append("maibot", "system", progress.log); });
            logStore.append("desktop","system",`修復備份保留於 ${backup}`);
          }
          initManager.clearDependencyCache();
        } catch (error) { if (!preflightQuitRequested) dialog.showErrorBox("修复未完成，原资料已保留", String(error)); }
        problem = persistenceProblem(runtimePaths.maibotRoot);
      }
      } finally { app.removeListener("before-quit", cancelPreflightQuit); }
      if (preflightQuitRequested) {
        resourceLocationManager.release(); instanceLock.release(); setImmediate(() => app.quit()); return;
      }
    }
    recordLaunch(runtimePaths, { version: app.getVersion(), name: app.getName(), appPath: app.getAppPath() });
const ptySessionManager = new PtySessionManager();
const serviceManager = new ServiceManager(
  runtimePaths,
  initManager,
  logStore,
  ptySessionManager,
  pythonDependencyManager,
  runtimeOperationLock,
);
const appIconManager = new AppIconManager(runtimePaths, app.isPackaged);

let tray: Tray | null = null;
let appIpcDisposables: ReturnType<typeof registerAppIpc> | null = null;
let allowQuit = false;
const quitLifecycle = new GracefulQuit(prepareQuit, finishQuit, (error) => {
  logStore.append("desktop", "system", `quit cleanup failed: ${String(error)}`);
});

function resolveAppIconAssetPath(url: string): string | null {
  const parsed = new URL(url);
  if (parsed.protocol !== `${APP_ICON_ASSET_SCHEME}:`) {
    return null;
  }
  return appIconManager.getIconPath(parsed.hostname as AppIconId);
}

function registerAppIconResourceProtocol(): void {
  protocol.handle(
    APP_ICON_ASSET_SCHEME,
    async (request: Request): Promise<Response> => {
      const target = resolveAppIconAssetPath(request.url);
      if (!target) {
        return new Response("Forbidden", { status: 403 });
      }

      try {
        const fileStat = await stat(target);
        if (!fileStat.isFile()) {
          return new Response("Not found", { status: 404 });
        }
        return net.fetch(pathToFileURL(target).toString());
      } catch {
        return new Response("Not found", { status: 404 });
      }
    },
  );
}

function createFallbackIcon(): Electron.NativeImage {
  return nativeImage.createFromDataURL(
    "data:image/svg+xml;utf8," +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
          <rect width="32" height="32" rx="7" fill="#245B3A"/>
          <path d="M9 20.5V11l7 6 7-6v9.5" fill="none" stroke="#F4FFF6" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="11" cy="22" r="1.6" fill="#B7F0C4"/>
          <circle cx="21" cy="22" r="1.6" fill="#B7F0C4"/>
        </svg>`,
      ),
  );
}

function createAppIcon(): Electron.NativeImage {
  const icon = appIconManager.createIcon();
  return icon.isEmpty() ? createFallbackIcon() : icon;
}

function createTrayIcon(): Electron.NativeImage {
  const trayIconPath = app.isPackaged
    ? join(process.resourcesPath, "tray-icon.png")
    : join(runtimePaths.installRoot, "resources", "tray-icon.png");
  const icon = nativeImage.createFromPath(trayIconPath);
  const resized = (icon.isEmpty() ? createAppIcon() : icon).resize({
    width: process.platform === "darwin" ? 18 : 32,
    height: process.platform === "darwin" ? 18 : 32,
    quality: "best",
  });
  if (process.platform === "darwin") {
    resized.setTemplateImage(true);
  }
  return resized;
}

function applyAppIcon(): void {
  const icon = createAppIcon();
  mainWindow?.setIcon(icon);
  tray?.setImage(createTrayIcon());
}

function cleanupLauncherUpdateDownloadsOnStartup(): Promise<void> {
  return cleanupLauncherUpdateDownloads(runtimePaths)
    .then((result) => {
      if (result.removed.length > 0) {
        logStore.append(
          "desktop",
          "system",
          `已清理启动器更新安装包缓存: ${result.removed.length} 项`,
        );
      }
      if (result.failed.length > 0) {
        logStore.append(
          "desktop",
          "system",
          `启动器更新安装包缓存有 ${result.failed.length} 项暂时无法清理: ${formatCleanupFailures(result.failed)}`,
        );
      }
    })
    .catch((error: unknown) => {
      logStore.append(
        "desktop",
        "system",
        `启动器更新安装包缓存清理失败: ${String(error)}`,
      );
    });
}

async function cleanupMaiBotPrivacyLeakOnStartup(): Promise<void> {
  try {
    const result = await cleanupMaiBotPrivacyLeakOnce(runtimePaths);
    if (result.skipped) {
      return;
    }
    const removedCount =
      result.removedPromptDirs.length +
      result.removedLlmRequestEntries.length +
      result.removedAppLogFiles.length +
      result.removedExtraLogDirs.length;
    logStore.append(
      "desktop",
      "system",
      `已执行冗余日志清理: ${removedCount} 项`,
    );
  } catch (error: unknown) {
    logStore.append("desktop", "system", `清理失败: ${String(error)}`);
  }
}

function formatCleanupFailures(
  failed: LauncherUpdateCleanupResult["failed"],
): string {
  const preview = failed
    .slice(0, 3)
    .map((item) => `${item.name} (${item.message})`)
    .join("; ");
  return failed.length > 3 ? `${preview}; ...` : preview;
}

function broadcastWindowState(window: BrowserWindow): void {
  if (window.isDestroyed()) {
    return;
  }

  window.webContents.send("desktop:window-state", {
    isMaximized: isWindowVisuallyMaximized(window),
    isFullScreen: window.isFullScreen(),
    isFocused: window.isFocused(),
  });
}

function createMainWindow(): BrowserWindow {
  logStore.append("desktop", "system", "startup: creating main window");
  const savedBounds = process.platform === "darwin" ? readWindowBounds(join(runtimePaths.userDataRoot, "window-bounds.json")) : undefined;
  const initialBounds = savedBounds ? clampWindowBounds(savedBounds, screen.getDisplayMatching(savedBounds).workArea) : undefined;
  const window = new BrowserWindow({
    title: runtimePaths.activeInstanceName ? `MaiBot OneKey · ${runtimePaths.activeInstanceName}` : "MaiBot OneKey",
    width: 1280,
    height: 800,
    ...initialBounds,
    minWidth: process.platform === "darwin" ? Math.min(1000, screen.getPrimaryDisplay().workArea.width) : 1000,
    minHeight: process.platform === "darwin" ? Math.min(680, screen.getPrimaryDisplay().workArea.height) : 680,
    resizable: process.platform === "darwin",
    fullscreenable: true,
    show: false,
    backgroundColor: process.platform === "darwin" ? "#151a18" : "#00000000",
    transparent: process.platform !== "darwin",
    frame: false,
    icon: createAppIcon(),
    titleBarStyle: process.platform === "darwin" ? "hidden" : "default",
    trafficLightPosition:
      process.platform === "darwin" ? { x: -100, y: -100 } : undefined,
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });
  if (process.platform === "darwin") preserveInstanceWindowTitle(window);
  installWindowAudit(window, runtimePaths.logsRoot);
  logStore.append("desktop", "system", `startup: main window created (id ${window.id})`);
  window.webContents.once("dom-ready", () => logStore.append("desktop", "system", "startup: renderer DOM ready"));
  window.webContents.once("did-finish-load", () => logStore.append("desktop", "system", "startup: renderer document loaded"));

  window.once("ready-to-show", () => {
    if (quitLifecycle.requested || window.isDestroyed()) return;
    logStore.append("desktop", "system", "startup: main window ready to show");
    traceWindowPresentation(window, "before initial presentation");
    if (process.platform === "darwin") presentPrimaryWindow(window, app);
    else window.show();
    traceWindowPresentation(window, "after initial presentation");
    logStore.append("desktop", "system", `startup: main window visible=${window.isVisible()}, minimized=${window.isMinimized()}`);
    broadcastWindowState(window);
  });

  window.on("close", (event) => {
    if (allowQuit) {
      return;
    }

    event.preventDefault();
    window.webContents.send("desktop:close-request");
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  window.on("maximize", () => broadcastWindowState(window));
  window.on("unmaximize", () => broadcastWindowState(window));
  window.on("enter-full-screen", () => broadcastWindowState(window));
  window.on("leave-full-screen", () => broadcastWindowState(window));
  window.on("focus", () => { traceWindowPresentation(window, "focus"); broadcastWindowState(window); });
  window.on("blur", () => { traceWindowPresentation(window, "blur"); broadcastWindowState(window); });
  window.on("restore", () => broadcastWindowState(window));

  window.webContents.setWindowOpenHandler(({ url }) => {
    try { void shell.openExternal(externalHttpUrl(url)).catch(() => undefined); } catch { /* Reject unsupported OS handlers. */ }
    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (!sameRendererDocument(url, rendererUrl)) event.preventDefault();
  });
  const exitFullscreenOnEscape = (event: Electron.Event, input: Electron.Input): void => {
    if (process.platform === "darwin" && input.type === "keyDown" && input.key === "Escape" && window.isFullScreen()) {
      event.preventDefault();
      void appIpcDisposables?.leaveFullscreen().catch(error => logStore.append("desktop", "system", String(error)));
    }
  };
  window.webContents.on("before-input-event", exitFullscreenOnEscape);
  const approvedGuestUrls = (): string[] => serviceManager.snapshot()
    .filter(service => !componentPolicy().coreOnly || service.id === "maibot")
    .map(service => service.url).filter((url): url is string => typeof url === "string");
  window.webContents.session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(permission === "clipboard-sanitized-write" && sameRendererDocument(details.requestingUrl, rendererUrl));
  });
  window.webContents.on("will-attach-webview", (event, preferences, params) => {
    const preload = join(__dirname, "../preload/webui.cjs");
    if (!isAllowedGuestUrl(params.src, approvedGuestUrls()) ||
        (preferences.preload && ![preload, pathToFileURL(preload).href].includes(preferences.preload))) {
      event.preventDefault();
      return;
    }
    // The only guest preload is the shipped navigation-only bridge. The full
    // desktop bridge is never inherited, even if renderer attributes are changed.
    preferences.preload = preload;
    preferences.nodeIntegration = false;
    preferences.nodeIntegrationInSubFrames = false;
    preferences.contextIsolation = true;
    preferences.sandbox = true;
    preferences.webSecurity = true;
    preferences.allowRunningInsecureContent = false;
    delete preferences.additionalArguments;
  });

  window.webContents.on("did-attach-webview", (_event, contents) => {
    contents.on("before-input-event", exitFullscreenOnEscape);
    const allow = (url: string): boolean => isAllowedGuestUrl(url, approvedGuestUrls());
    contents.on("will-navigate", (event, url) => { if (!allow(url)) event.preventDefault(); });
    contents.on("will-redirect", (event, url) => { if (!allow(url)) event.preventDefault(); });
    contents.session.setPermissionRequestHandler((_guest, permission, callback, details) => {
      callback(allowedGuestPermission(permission, details.requestingUrl, approvedGuestUrls()));
    });
    contents.session.setPermissionCheckHandler((_guest, permission, requestingOrigin) =>
      allowedGuestPermission(permission, requestingOrigin, approvedGuestUrls()));
    if (componentPolicy().coreOnly) {
      // Legacy Core retains its guard. Managed Host requests reach the owned
      // server boundary, including external browsers, and show useful errors.
      installCoreArchiveGuard(contents.session, () => initManager.readMaiBotWebUiEndpointSync().url,
        () => Boolean(readMaiBotDeployment(runtimePaths.maibotRoot)?.workspace) &&
          hasManagedArchiveBoundary(serviceManager.snapshot().find(service => service.id === "maibot"), join(runtimePaths.runtimeRoot, "../macos-update/host-entry.py")));
    }
    contents.setWindowOpenHandler(({ url }) => {
      // WebUI documentation and other new-tab links use the default browser.
      try { void shell.openExternal(externalHttpUrl(url)).catch(() => undefined); } catch { /* Reject unsupported OS handlers. */ }
      return { action: "deny" };
    });
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    if (quitLifecycle.requested) return;
    reportStartupFailure(`启动器界面进程已退出：${details.reason}（退出码 ${details.exitCode}）。请重新启动启动器。`);
    process.exitCode = 1;
    requestQuit();
  });
  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    reportStartupFailure(new Error(`无法加载窗口预加载脚本 ${preloadPath}：${error.message}`));
    process.exitCode = 1;
    requestQuit();
  });

  const onLoadFailure = (error: unknown): void => {
    if (quitLifecycle.requested) return;
    reportStartupFailure(error);
    process.exitCode = 1;
    requestQuit();
  };
  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL).catch(onLoadFailure);
  } else {
    window
      .loadFile(join(__dirname, "../renderer/index.html"))
      .catch(onLoadFailure);
  }

  return window;
}

function traceWindowPresentation(window: BrowserWindow, event: string): void {
  if (process.platform !== "darwin" || window.isDestroyed()) return;
  try {
    const bounds = window.getBounds();
    logStore.append("desktop", "system", `window presentation: ${event} ${JSON.stringify({
      visible: window.isVisible(), focused: window.isFocused(), minimized: window.isMinimized(),
      appHidden: app.isHidden(), bounds, workArea: screen.getDisplayMatching(bounds).workArea,
    })}`);
  } catch { /* Native presentation diagnostics must never prevent startup/quit. */ }
}

function showMainWindow(activateApplication = true): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }

  traceWindowPresentation(mainWindow, "before requested presentation");
  presentPrimaryWindow(mainWindow, process.platform === "darwin" && activateApplication ? app : undefined);
  traceWindowPresentation(mainWindow, "after requested presentation");
}

function traceQuit(message: string): void {
  logStore.append("desktop", "system", message);
  // Synchronous teardown evidence survives Electron suspending async file writes.
  try {
    mkdirSync(runtimePaths.logsRoot, { recursive: true });
    appendFileSync(join(runtimePaths.logsRoot, "quit-trace.log"), `[${new Date().toISOString()}] [pid ${process.pid}] ${message}\n`);
  } catch { /* Keep the normal logger as the fallback; diagnostics must not block quit. */ }
}

function requestQuit(): void {
  quitLifecycle.request();
}

function requestQuitForLauncherUpdate(): void {
  quitLifecycle.request(() => setImmediate(() => {
    const updateFailed = (error: unknown): void => {
      autoUpdater.off("error", updateFailed);
      traceQuit(`quit: native launcher update relaunch failed: ${String(error)}`);
      finishQuit();
    };
    autoUpdater.once("error", updateFailed);
    try {
      traceQuit("quit: requesting native update install and relaunch");
      autoUpdater.quitAndInstall();
    } catch (error) {
      updateFailed(error);
    }
  }));
}

async function prepareQuit(): Promise<void> {
  runtimeOperationLock.beginShutdown();
  allowQuit = true;
  if (process.platform === "darwin") {
    const bounds = appIpcDisposables?.normalWindowBounds();
    if (bounds) {
      try { saveWindowBounds(join(runtimePaths.userDataRoot, "window-bounds.json"), bounds); }
      catch (error) { logStore.append("desktop", "system", `窗口位置保存失败: ${String(error)}`); }
    }
  }
  logStore.append(
    "desktop",
    "system",
    "quit requested, shutting down managed services",
  );
  try {
    if (process.platform === "darwin") await appIpcDisposables?.leaveFullscreen();
    appIpcDisposables?.cancelBackupOperation();
    appIpcDisposables?.cancelUpdateForQuit();
    maiBotDeploymentManager.cancel();
    // Publish the user's stopped intent before cancelled installers reject.
    // Wait for their journal/lock cleanup before letting Electron exit.
    await serviceManager.stopAll();
    await resourceLocationManager.finishBeforeQuit();
    traceQuit("quit: runtime operations settled");
    await serviceManager.shutdownAll();
    traceQuit("quit: managed services stopped");
  } catch (error: unknown) {
    logStore.append(
      "desktop",
      "system",
      `service shutdown failed: ${String(error)}`,
    );
    throw error;
  } finally {
    try {
      const result = componentPolicy().coreOnly ? undefined : await initManager.cleanupMacNapCatQqIntegration();
      if (result?.restoredPackage) {
        logStore.append("napcat", "system", "restored QQ package.json during app quit");
      }
      if (result?.cleanedRuntime) {
        logStore.append("napcat", "system", "cleaned QQ NapCat runtime files during app quit");
      }
    } catch (error: unknown) {
      logStore.append("napcat", "system", `failed to restore QQ package.json during app quit: ${String(error)}`);
    }
  }
}

function finishQuit(): void {
  traceQuit("quit: requesting native app quit");
  // Cocoa must finish unwinding the cancelled before-quit event first.
  if (process.platform === "darwin") setImmediate(() => app.quit());
  else app.quit();
}

serviceManager.on("qq-account-setup-required", (backend) => {
  showMainWindow();
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const send = (): void => { if (!window.isDestroyed()) window.webContents.send("desktop:qq-account-setup-required", backend); };
  if (window.webContents.isLoading()) window.webContents.once("did-finish-load", send);
  else send();
});

function createTray(): Tray {
  const nextTray = new Tray(createTrayIcon());

  const withLog = (action: () => Promise<unknown>) => (): void => {
    void action().catch((error: unknown) => {
      logStore.append("desktop", "system", String(error));
    });
  };

  nextTray.setToolTip("MaiBot OneKey");
  let hostMode: boolean | undefined;
  const updateMenu = () => {
    const nextHostMode = serviceManager.snapshot().some((service) => service.maibotHost);
    if (nextTray.isDestroyed() || hostMode === nextHostMode) return;
    hostMode = nextHostMode;
    nextTray.setContextMenu(Menu.buildFromTemplate([
      { label: "\u663e\u793a MaiBot OneKey", click: () => showMainWindow() },
      { type: "separator" },
      {
        label: hostMode ? "启动当前麦麦实例" : "启动全部服务",
        click: withLog(() => serviceManager.runLauncherGroupAction("start")),
      },
      {
        label: hostMode ? "停止当前麦麦实例" : "停止全部服务",
        click: withLog(() => serviceManager.runLauncherGroupAction("stop")),
      },
      {
        label: "\u6253\u5f00\u65e5\u5fd7\u76ee\u5f55",
        click: withLog(() => shell.openPath(runtimePaths.logsRoot)),
      },
      { type: "separator" },
      { label: "\u5173\u95ed\u5e94\u7528", click: requestQuit },
    ]));
  };
  updateMenu();
  serviceManager.on("snapshot", updateMenu);
  nextTray.on("double-click", () => showMainWindow());
  return nextTray;
}

if (!instanceLock.acquired || !resourceLock.acquired) {
  const owner = !instanceLock.acquired ? instanceLock.existing : resourceLock.existing;
  const location = !instanceLock.acquired ? instanceLock.lockPath : resourceLock.existing?.path;
  const failure = `启动目录被占用或无法清理残留锁文件。\n进程 PID：${owner?.pid ?? "未知"}\n路径：${location ?? runtimePaths.userDataRoot}\n请检查已有启动器进程及目录写入权限。`;
  resourceLocationManager.release();
  instanceLock.release();
  serviceManager.dispose();
  ptySessionManager.dispose();
  handleFatalError(failure);
} else {
  app.whenReady().then(async () => {
    if (!app.isPackaged && runtimePaths.maibotDevMode === "source") {
      await prepareDevPythonEnvironment(join(runtimePaths.runtimeRoot, "python"), runtimePaths.pythonEnvRoot);
    }
    logStore.append("desktop", "system", `启动 MaiBot OneKey，PID ${process.pid}`);
    // Retire old caches before IPC can create another installer or pinned feed.
    await cleanupLauncherUpdateDownloadsOnStartup();
    await cleanupMaiBotPrivacyLeakOnStartup();
    await (componentPolicy().coreOnly ? Promise.resolve(undefined) : initManager.cleanupMacNapCatQqIntegration())
      .then((result) => {
        if (result?.restoredPackage) {
          logStore.append("napcat", "system", "restored stale QQ package.json patch on startup");
        }
        if (result?.cleanedRuntime) {
          logStore.append("napcat", "system", "cleaned stale QQ NapCat runtime files on startup");
        }
      })
      .catch((error: unknown) => {
        logStore.append("napcat", "system", `failed to restore stale QQ package.json patch on startup: ${String(error)}`);
      });
    registerAppIconResourceProtocol();
    logStore.append("desktop", "system", "startup: applying network proxy");
    await networkProxyManager.applyStoredSettings().catch((error: unknown) => {
      logStore.append(
        "desktop",
        "system",
        `network proxy apply failed: ${String(error)}`,
      );
    });
    logStore.append("desktop", "system", "startup: network proxy applied");
    mainWindow = createMainWindow();
    tray = createTray();

    appIpcDisposables = registerAppIpc({
      paths: runtimePaths,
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
      getMainWindow: () => mainWindow,
      rendererUrl,
      isQuitting: () => quitLifecycle.requested,
      requestQuit,
      requestQuitForLauncherUpdate,
      showMainWindow,
    });
    registerPtyIpc({
      manager: ptySessionManager,
      getMainWindow: () => mainWindow,
      rendererUrl,
    });
    if (process.platform === "darwin") {
      const windowAction = (action: () => Promise<unknown> | undefined): void => {
        void action()?.catch(error => logStore.append("desktop", "system", String(error)));
      };
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: "MaiBot OneKey", submenu: [
          { role: "about" }, { type: "separator" }, { role: "services" }, { type: "separator" },
          { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" },
          { label: "匯入已簽署相容性政策…", click: () => windowAction(() => appIpcDisposables?.importCompatibilityPolicy()) },
          { label: "退出 MaiBot OneKey", accelerator: "Command+Q", click: requestQuit },
        ] },
        { role: "editMenu" },
        { label: "显示", submenu: [
          { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" },
          { label: "切换原生全屏", accelerator: "Control+Command+F", click: () => windowAction(() => appIpcDisposables?.toggleFullscreen()) },
        ] },
        { label: "窗口", submenu: [
          { role: "minimize" },
          { label: "最大化／还原", accelerator: "Command+Shift+M", click: () => windowAction(() => appIpcDisposables?.toggleMaximize()) },
          { label: "关闭窗口", accelerator: "Command+W", click: () => mainWindow?.close() },
          { type: "separator" }, { role: "front" },
        ] },
      ]));
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      } else {
        // Native activation already selected this app. Do not activate it again
        // from the activation callback (which could recursively notify Cocoa).
        showMainWindow(false);
      }
    });
    logStore.append("desktop", "system", "startup: native handlers registered");
  }).catch((error: unknown) => {
    reportStartupFailure(error);
    process.exitCode = 1;
    requestQuit();
  });

  app.on("window-all-closed", () => {
    requestQuit();
  });

  app.on("before-quit", (event) => {
    if (!quitLifecycle.beforeQuit(event)) return;

    traceQuit("quit: native before-quit accepted");
    allowQuit = true;
    tray?.destroy();
    traceQuit("quit: tray disposed");
    appIpcDisposables?.dispose();
    traceQuit("quit: IPC disposed");
    serviceManager.dispose();
    traceQuit("quit: services disposed");
    ptySessionManager.dispose();
    traceQuit("quit: PTYs disposed");
  });

  app.on("will-quit", () => {
    traceQuit("quit: native will-quit");
    resourceLocationManager.release();
    instanceLock.release();
  });
}
}
