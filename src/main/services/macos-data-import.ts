import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import type { CoreImportPreview, CoreImportProgress, CoreImportResult, RuntimePaths } from "../../shared/contracts";
import { InstanceRegistry } from "./instance-registry";
import { readMaiBotDeployment, maiBotEnvironmentRoot, type MaiBotDeployment } from "./maibot-deployment-state";
import { inventoryMacState } from "./macos-update-snapshot";
import { WORKSPACE_STATE } from "./macos-workspace-layout";
import { assertNoPendingWorkspaceConfig } from "./macos-workspace-migration";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";
import { writeUpdateJson as atomic } from "./update-json";
import { macPythonParentPipeArgs } from "./macos-python-parent-pipe";
import { ServiceManager } from "./service-manager";
import { InitManager } from "./init-manager";
import { MaiBotDeploymentManager } from "./maibot-deployment-manager";
import { PythonDependencyManager } from "./python-dependency-manager";
import { PtySessionManager } from "../pty/pty-session-manager";
import { LogStore } from "./log-store";
import { createLiveWorkspaceVerifier } from "./macos-live-workspace-health";
import { importReferenceWheel } from "./official-pypi-artifact";
import { MacCompatibilityPolicy, assertMacUpdatePath, macDashboardVersion, sanitizedDashboard, type CompatibilityTarget } from "./macos-compatibility-policy";

type Phase = "preparing" | "snapshot" | "importing" | "verifying" | "committing" | "committed" | "recovering" | "recovered" | "failed";
interface Journal {
  schema: 1; kind: "data-import"; id: string; sourceRoot: string; targetRoot: string; instanceId: string;
  phase: Phase; sourceHash: string; beforeHash?: string; recoveryHash?: string; botId?: string; error?: string;
  verification?: Record<string, unknown>;
}
export type ImportHooks = { checkpoint?: (name: string, journal: Readonly<Journal>) => Promise<void>; freeBytes?: () => Promise<number> };
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function copyArchive(source: string, target: string): Promise<string> {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  const digest = createHash("sha256"); let size = 0;
  try {
    const info = await input.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.size > 256 * 1024 ** 2) throw new Error("封存身分或大小已改變");
    const output = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      for await (const bytes of input.createReadStream({ autoClose: false })) {
        size += bytes.length;
        if (size > 256 * 1024 ** 2) throw new Error("封存在複製期間超過大小限制");
        digest.update(bytes); await output.writeFile(bytes);
      }
      if (size !== info.size) throw new Error("封存在複製期間改變");
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
  return digest.digest("hex");
}

async function privateDirectory(path: string): Promise<void> {
  // Check every existing ancestor before any mutation. Do not accept a user
  // supplied symlink/junction, group-writable directory, or another owner's tree.
  for (let current = resolve(path); dirname(current) !== current; current = dirname(current)) {
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink() || (info.uid !== process.getuid?.() && info.uid !== 0) || (info.mode & 0o022)) throw new Error("匯入目錄的擁有者、權限或連結不安全");
    } catch (error) { if (!missing(error)) throw error; }
  }
}

/** A relocatable, native program copy, never another Bot's user data. */
async function programInventory(root: string): Promise<string> {
  const digest = createHash("sha256"), canonical = await realpath(root);
  let entries = 0, bytes = 0;
  const walk = async (path: string, name: string): Promise<void> => {
    if (++entries > 100000) throw new Error("原生程式環境超過 TEST 複製數量限制");
    const info = await lstat(path);
    if (info.uid !== process.getuid?.()) throw new Error("Python 環境不歸目前使用者持有");
    if (info.isSymbolicLink()) {
      const target = await realpath(path);
      if (!target.startsWith(canonical + sep)) throw new Error("Python 環境包含外部連結");
      digest.update(JSON.stringify([name, "link", await readlink(path)]) + "\n");
    } else if (info.isDirectory()) {
      digest.update(JSON.stringify([name, "directory"]) + "\n");
      for (const entry of (await readdir(path)).sort()) await walk(join(path, entry), `${name}/${entry}`);
    } else if (info.isFile() && info.nlink === 1) {
      bytes += info.size;
      if (bytes > 2 * 1024 ** 3) throw new Error("原生程式環境超過 TEST 的2GiB複製限制");
      digest.update(JSON.stringify([name, info.size, info.mode & 0o777]) + "\n");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { for await (const bytes of file.createReadStream({ autoClose: false })) digest.update(bytes); } finally { await file.close(); }
    } else throw new Error("Python 環境包含不支援的檔案");
  };
  await walk(root, ""); return digest.digest("hex");
}

/** Import-only transaction. Core update journals and deployment rollback chains
 * remain owned by MacSafeUpdate. Only NEW isolated TEST targets are supported.
 * The source is an already reviewed native deployment; only its program is
 * copied. Existing healthy instances are never import destinations.
 */
export class MacDataImport {
  private controller?: AbortController;
  private preview?: { token: string; path: string; value: CoreImportPreview };
  private readonly base: string;
  constructor(private readonly paths: RuntimePaths, private readonly hooks: ImportHooks = {}) {
    this.base = join(paths.maibotRoot, ".onekey/data-imports");
  }
  cancel(): boolean { if (!this.controller) return false; this.controller.abort(); return true; }
  private get script() { return join(this.paths.runtimeRoot, "../macos-update/import-data.py"); }
  private get seedPython() { return join(this.paths.runtimeRoot, "python/bin/python3.13"); }
  private target(id: string) { return join(dirname(this.paths.maibotRoot), `TEST-import-${id}`); }
  private async save(j: Journal) { await atomic(join(this.base, j.id, "journal.json"), j); }
  private async point(name: string, j: Journal) { await this.hooks.checkpoint?.(name, { ...j }); }

  private async template(state: MaiBotDeployment | undefined): Promise<CompatibilityTarget | undefined> {
    if (!state?.workspace) return;
    const { policy } = await new MacCompatibilityPolicy(this.paths).resolve(state.packageVersion, state);
    const target = assertMacUpdatePath(policy, state.packageVersion, state, this.paths);
    if (!/^[a-f0-9]{64}$/u.test(target.coreSha256 ?? "") || !/^[a-f0-9]{64}$/u.test(target.dashboardSha256 ?? "") ||
        target.runtimeLayout !== "host-bots-v1" || ![target.dashboard, macDashboardVersion(target)].includes(state.dashboardVersion ?? "") ||
        state.workspace.sdkVersion !== target.sdkVersion || (state.workspace.dataSchema ?? 48) !== (target.dataSchema ?? 48)) return;
    return target;
  }

  private async run(python: string, args: string[], cwd: string, signal?: AbortSignal, progress?: (p: Record<string, any>) => void): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      let output = "", last: Record<string, any> | undefined, errorText = "", finished = false;
      const child = spawn(python, macPythonParentPipeArgs(["-B", "-I", this.script, ...args]), {
        cwd, detached: true, stdio: ["pipe", "pipe", "pipe"],
        env: { HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", MAIBOT_INSTANCE_DIR: cwd, MAIBOT_ONEKEY: "1" },
      });
      const abort = () => { if (!finished && child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {} };
      const timer = setTimeout(abort, 180000);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdin.on("error", () => {});
      child.stdout.on("data", bytes => {
        output += bytes.toString();
        if (output.length > 2 * 1024 ** 2) { abort(); return; }
        let index: number;
        while ((index = output.indexOf("\n")) >= 0) {
          const line = output.slice(0, index); output = output.slice(index + 1);
          if (line.startsWith("ONEKEY_IMPORT ")) {
            try { last = JSON.parse(line.slice(14)); progress?.(last!); } catch { abort(); }
          }
        }
      });
      child.stderr.on("data", bytes => { errorText = (errorText + bytes.toString()).slice(-16000); });
      child.on("error", error => reject(error));
      child.on("close", async code => {
        finished = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); child.stdin.destroy();
        if (code === 0 && last) resolve(last);
        else {
          // Retain details privately, never publish model credentials or Python
          // reprs from third-party plugins into renderer progress/errors.
          try { await mkdir(this.paths.logsRoot, { recursive: true }); await writeFile(join(this.paths.logsRoot, "data-import.private.log"), errorText, { mode: 0o600 }); } catch { /* Permission failure must still settle the transaction. */ }
          reject(new Error(signal?.aborted ? "已取消匯入；正在驗證回復" : `官方資料預檢／匯入未通過（exit ${code}）；詳見本實例私人記錄`));
        }
      });
      if (signal?.aborted) abort();
    });
  }

  async inspect(path: string): Promise<CoreImportPreview> {
    if (process.platform !== "darwin") throw new Error("此 TEST 匯入流程僅支援 macOS");
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.size > 256 * 1024 ** 2) throw new Error("封存不是受支援且歸使用者持有的獨立檔案");
    const checked = await this.run(this.seedPython, ["inspect", resolve(path)], this.paths.userDataRoot);
    const token = randomUUID();
    const state = readMaiBotDeployment(this.paths.maibotRoot);
    const template = await this.template(state).catch(() => undefined);
    const compatible = Boolean(template && state?.packageVersion === checked.sourceCore && checked.database.schema === (template.dataSchema ?? 48));
    const value = { ...checked, token, targetCore: state?.packageVersion ?? "未安裝", compatible } as CoreImportPreview;
    this.preview = { token, path: resolve(path), value }; return value;
  }

  private async source(): Promise<MaiBotDeployment> {
    const state = readMaiBotDeployment(this.paths.maibotRoot);
    if (!state || !await this.template(state)) throw new Error("請先準備與封存同版本、已審查的原生 Core／Dashboard 配對，再匯入新的 TEST");
    if (!this.paths.instanceRegistryRoot || !this.paths.activeInstanceId) throw new Error("缺少實例登記");
    const registry = new InstanceRegistry(this.paths.instanceRegistryRoot);
    const active = registry.snapshot().instances.find(item => item.id === this.paths.activeInstanceId);
    if (!active || resolve(active.paths.maibot) !== resolve(this.paths.maibotRoot)) throw new Error("實例登記與目前工作區不符");
    await privateDirectory(this.paths.maibotRoot); await privateDirectory(this.base);
    await assertNoPendingWorkspaceConfig(this.paths.maibotRoot);
    for (const name of ["update.lock", "pending.json"]) {
      try { await lstat(join(this.paths.maibotRoot, ".onekey", name)); throw new Error("仍有更新或恢復交易，請先完成恢復"); } catch (error) { if (!missing(error)) throw error; }
    }
    const transactions = join(this.paths.maibotRoot, ".onekey/transactions");
    for (const name of await readdir(transactions).catch(error => { if (missing(error)) return []; throw error; })) {
      const j = JSON.parse(await readFile(join(transactions, name, "journal.json"), "utf8"));
      if (!["active", "committed", "failed", "recovered"].includes(j.phase)) throw new Error("仍有未完成的 Core 更新交易");
    }
    return state;
  }

  async importNew(token: string, report: (p: CoreImportProgress) => void): Promise<CoreImportResult> {
    if (this.controller) throw new Error("已有資料匯入正在進行");
    const preview = this.preview;
    if (!preview || token !== preview.token) throw new Error("請重新選擇並預檢封存");
    this.preview = undefined;
    const controller = new AbortController(); this.controller = controller;
    const signal = controller.signal;
    const emit = (phase: string, percent: number, detail: string) => { try { report({ phase, percent, detail }); } catch {} };
    let j: Journal | undefined, targetPaths: RuntimePaths | undefined;
    try {
      const source = await this.source();
      if (!preview.value.compatible || preview.value.sourceCore !== source.packageVersion || preview.value.database.schema !== (source.workspace!.dataSchema ?? 48)) throw new Error("封存與目前原生環境不是同一個已審查 Core／資料版本，未建立匯入目標");
      await this.recover();
      const id = randomUUID(), root = this.target(id), dir = join(this.base, id);
      await privateDirectory(dirname(root));
      const registry = new InstanceRegistry(this.paths.instanceRegistryRoot!);
      registry.validatePaths({ maibot: root, napcat: join(root, "../napcat-unused"), snowluma: join(root, "../snowluma-unused") }, registry.snapshot().instances, [this.paths.installRoot]);
      const disk = await statfs(dirname(root)), free = this.hooks.freeBytes ? await this.hooks.freeBytes() : disk.bavail * disk.bsize;
      if (free < preview.value.expandedBytes * 5 + 2 * 1024 ** 3) throw new Error("磁碟空間不足：需五份解壓資料與至少2GiB原生環境空間");
      signal.throwIfAborted();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      j = { schema: 1, kind: "data-import", id, sourceRoot: this.paths.maibotRoot, targetRoot: root, instanceId: randomUUID(), phase: "preparing", sourceHash: preview.value.sha256 };
      await this.save(j); await this.point("preparing", j);
      // Exclusive mkdir is our only authority to initialize this target.
      await mkdir(root, { mode: 0o700 });
      const ownedArchive = join(dir, "source.zip");
      if (await copyArchive(preview.path, ownedArchive) !== j.sourceHash) throw new Error("封存自預覽後已改變，未執行匯入");
      await this.run(this.seedPython, ["inspect", ownedArchive], dir, signal);
      emit("preparing", 5, "建立新的隔離 TEST 與獨立原生 Python 環境");
      const environment = maiBotEnvironmentRoot(root, id), original = maiBotEnvironmentRoot(this.paths.maibotRoot, source.generation);
      const { policy } = await new MacCompatibilityPolicy(this.paths).resolve(source.packageVersion, source);
      const approved = assertMacUpdatePath(policy, source.packageVersion, source, this.paths);
      assertMacUpdatePath(policy, source.packageVersion, undefined, { ...this.paths, activeInstanceId: j.instanceId, maibotRoot: root });
      const artifacts = join(this.paths.maibotRoot, ".onekey/transactions", source.generation);
      // Imported generations have no SafeUpdate wheel directory. Obtain the same
      // pinned official reference in this transaction, without touching the source.
      const coreReference = await importReferenceWheel("maibot", source.packageVersion, approved.coreSha256, artifacts, dir, signal);
      const cleanDashboard = sanitizedDashboard(approved);
      const cleanReference = cleanDashboard && join(this.paths.runtimeRoot, "../macos-update/dashboard", cleanDashboard.filename);
      const dashboardVersion = macDashboardVersion(approved);
      const sourceUsesCleanDashboard = Boolean(cleanDashboard && source.dashboardVersion === dashboardVersion);
      const dashboardReference = sourceUsesCleanDashboard ? cleanReference! :
        await importReferenceWheel("maibot-dashboard", approved.dashboard, approved.dashboardSha256!, artifacts, dir, signal);
      const originalDashboardHash = sourceUsesCleanDashboard ? cleanDashboard!.sha256 : approved.dashboardSha256!;
      await withMacWorkspaceStopped([this.paths.maibotRoot], this.seedPython, async lease => {
        lease.assertHeld();
        const before = await programInventory(original);
        await mkdir(dirname(environment), { recursive: true, mode: 0o700 });
        await cp(original, environment, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
        if (await programInventory(environment) !== before || await programInventory(original) !== before) throw new Error("原生環境副本完整性不符");
      }, { signal });
      // Verify the exact copied environment before its interpreter can execute.
      const python = join(environment, "bin/python3.13");
      let provenance = await this.run(this.seedPython, ["verify-program", environment,
        coreReference, approved.coreSha256, dashboardReference, originalDashboardHash], dir, signal);
      if (cleanDashboard && cleanReference && !sourceUsesCleanDashboard) {
        // Only the disposable copy is upgraded. The original installation and
        // its paired restore environment remain intact.
        if (createHash("sha256").update(await readFile(cleanReference)).digest("hex") !== cleanDashboard.sha256) throw new Error("Dashboard 修復套件雜湊不符");
        const isolated = new PythonDependencyManager({ ...this.paths, maibotRoot: root, pythonEnvRoot: environment });
        await isolated.execute(["-I", "-m", "pip", "install", "--no-index", "--no-deps", cleanReference], () => {}, signal);
        provenance = await this.run(this.seedPython, ["verify-program", environment,
          coreReference, approved.coreSha256, cleanReference, cleanDashboard.sha256], dir, signal);
      }
      const initialized = await this.run(python, ["init", root], root, signal);
      if (initialized.coreVersion !== source.packageVersion || initialized.dashboardVersion !== dashboardVersion || initialized.sdkVersion !== approved.sdkVersion || initialized.dataSchema !== (approved.dataSchema ?? 48)) throw new Error("新 TEST 的官方初始化配對與已審查組合不符");
      j.botId = initialized.botId;
      const workspace = { schema: 1 as const, kind: "host-bots-v1" as const, hostApi: 1 as const, sdkVersion: approved.sdkVersion!, dataSchema: approved.dataSchema ?? 48, bots: [{ id: initialized.botId, directory: initialized.directory, desiredState: "running" as const }] };
      const state: MaiBotDeployment = { schema: 1, mode: "pypi", generation: id, managerApi: 2, workspace, packageVersion: source.packageVersion, dashboardVersion, installedAt: Date.now(), sourceUrl: "https://pypi.org/simple" };
      await atomic(join(root, ".onekey-deployment.json"), state);
      await atomic(join(root, "host/.onekey-runtime.json"), { schema: 1, generation: id, coreVersion: source.packageVersion, dashboardVersion, managerApi: 2, workspace, instanceId: j.instanceId });
      const name = `TEST Core${source.packageVersion} 匯入`;
      targetPaths = { ...this.paths, activeInstanceId: j.instanceId, activeInstanceName: name, maibotRoot: root, defaultMaibotRoot: root, resourceRoot: root, defaultResourceRoot: root, pythonEnvRoot: environment, userDataRoot: join(dir, "profile"), logsRoot: join(root, "onekey-logs") };
      await mkdir(targetPaths.userDataRoot, { recursive: true, mode: 0o700 });
      // New TEST uses existing user's accepted launcher terms, never imported credentials.
      await cp(join(this.paths.userDataRoot, "agreement.json"), join(targetPaths.userDataRoot, "agreement.json"), { errorOnExist: true, force: false });
      await atomic(join(targetPaths.userDataRoot, "service-startup-settings.json"), { version: 1, autoStartServices: false, useLocalDashboard: false });
      emit("snapshot", 18, "驗證完整空白 TEST 快照與官方工作區身分");
      await withMacWorkspaceStopped([root], this.seedPython, async lease => {
        lease.assertHeld();
        const before = await inventoryMacState(root, WORKSPACE_STATE);
        const snapshot = join(dir, "snapshot"); await mkdir(snapshot, { mode: 0o700 });
        for (const name of before.present) await cp(join(root, name), join(snapshot, name), { recursive: true, force: false, errorOnExist: true });
        if ((await inventoryMacState(snapshot, WORKSPACE_STATE)).hash !== before.hash || (await inventoryMacState(root, WORKSPACE_STATE)).hash !== before.hash) throw new Error("匯入快照驗證失敗");
        j!.beforeHash = before.hash; j!.phase = "snapshot"; await this.save(j!);
      }, { signal });
      await this.point("snapshot", j); signal.throwIfAborted();
      j.phase = "importing"; await this.save(j); await this.point("importing", j);
      const applied = await this.run(python, ["apply", root, ownedArchive, j.sourceHash], root, signal, p => {
        if (typeof p.progress === "number") emit("importing", 20 + Math.round(p.progress * .4), `官方 Host Transfer：${p.processedFiles}/${p.totalFiles} 檔案`);
      });
      if (JSON.stringify(applied.database.tables) !== JSON.stringify(preview.value.database.tables)) throw new Error("匯入後資料庫完整欄位與來源不符");
      await this.point("applied", j); signal.throwIfAborted();
      j.phase = "verifying"; await this.save(j); emit("verifying", 65, "啟動隔離 Host／Bot，驗證登入、HTTP、WebSocket 與插件");
      await this.health(targetPaths, signal);
      const db = await this.run(python, ["database", join(root, initialized.directory, "data/MaiBot.db")], root, signal);
      if (db.schema !== workspace.dataSchema) throw new Error("啟停後資料版本與已審查配對不符");
      for (const table of ["mai_messages", "chat_sessions"]) if (JSON.stringify(db.tables[table]) !== JSON.stringify(preview.value.database.tables[table])) throw new Error("啟停後聊天或 Session 欄位改變");
      j.verification = { provenance, consistency: applied.consistency, importedDatabase: applied.database, stoppedDatabase: db, hostLoginHttpWebSocketPlugins: true };
      await this.save(j);
      await this.point("verified", j); signal.throwIfAborted();
      j.phase = "committing"; await this.save(j); await this.point("committing", j); signal.throwIfAborted();
      emit("committing", 95, "提交已驗證的 TEST 實例登記");
      const registration = registry.create({ mode: "existing", name, paths: { maibot: root } }, [this.paths.installRoot], j.instanceId);
      const profile = registration.instances.find(item => item.id === j!.instanceId)!.settingsRoot;
      await mkdir(profile, { recursive: true, mode: 0o700 });
      await cp(targetPaths.userDataRoot, profile, { recursive: true, force: false, errorOnExist: false });
      signal.throwIfAborted();
      j.phase = "committed"; await this.save(j); emit("completed", 100, "匯入與服務驗證完成；請於實例管理切換 TEST，檢查 Dashboard 歷史資料");
      return { instanceId: j.instanceId, root, botId: initialized.botId, sourceSha256: j.sourceHash, messages: db.messages, sessions: db.sessions, schema: db.schema, integrity: db.integrity, transaction: join(dir, "journal.json"), guiHistory: "需在官方 Dashboard 另行驗收" };
    } catch (error) {
      if (j) {
        j.error = controller.signal.aborted ? "使用者取消" : "匯入未通過；私人記錄保留";
        emit("recovering", 0, "匯入未完成，正在以完整快照驗證回復");
        try { await this.restore(j); emit("recovered", 0, j.beforeHash ? "已完整回復並核對資料雜湊；TEST 未登記為成功" : "未寫入匯入資料；隔離目標保留供診斷"); }
        catch { j.phase = "recovering"; await this.save(j); throw new Error("回復未完成；已封鎖提交，請重新開啟 App 重試回復並保留交易記錄"); }
      }
      throw error;
    } finally { this.controller = undefined; }
  }

  private async health(paths: RuntimePaths, signal: AbortSignal): Promise<void> {
    const init = new InitManager(paths), deployment = new MaiBotDeploymentManager(paths), pty = new PtySessionManager();
    init.setDeploymentManager(deployment);
    const logs = new LogStore(paths);
    const service = new ServiceManager(paths, init, logs, pty, new PythonDependencyManager(paths));
    const state = readMaiBotDeployment(paths.maibotRoot)!;
    const verify = createLiveWorkspaceVerifier(paths, () => init.readMaiBotWebUiEndpointSync().url, async () => state.workspace!.bots.map(b => ({ id: b.id, root: join(paths.maibotRoot, b.directory), desiredState: b.desiredState })));
    try {
      signal.throwIfAborted(); await service.start("maibot");
      const deadline = Date.now() + 120000; let healthy = false, last = "尚未就緒";
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        try { await service.assertMaiBotListenerOwned(); await verify(state.packageVersion); healthy = true; break; } catch (error) {
          const message = error instanceof Error ? error.message : "健康驗證未完成";
          if (message !== last) logs.append("desktop", "system", `隔離匯入驗證等待：${message}`);
          last = message;
        }
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      if (!healthy) throw new Error(`匯入 TEST 的 Host／Bot 未通過服務驗證：${last}`);
    } finally { try { await service.stopAndWait("maibot"); } finally { service.dispose(); pty.dispose(); } }
  }

  private async restore(j: Journal): Promise<void> {
    const registry = new InstanceRegistry(this.paths.instanceRegistryRoot!);
    const registered = registry.snapshot().instances.find(i => i.id === j.instanceId);
    if (registered) {
      if (registered.paths.maibot !== j.targetRoot) throw new Error("恢復登記的目標身分不符");
      registry.remove(j.instanceId);
    }
    if (!j.beforeHash) { j.phase = "failed"; await this.save(j); return; }
    const dir = join(this.base, j.id), snapshot = join(dir, "snapshot");
    await privateDirectory(j.targetRoot);
    if ((await inventoryMacState(snapshot, WORKSPACE_STATE)).hash !== j.beforeHash) throw new Error("匯入快照不完整，禁止回復");
    const prepared = join(dir, `restore-${randomUUID()}`); await mkdir(prepared, { mode: 0o700 });
    const saved = await inventoryMacState(snapshot, WORKSPACE_STATE);
    for (const name of saved.present) await cp(join(snapshot, name), join(prepared, name), { recursive: true, errorOnExist: true, force: false });
    if ((await inventoryMacState(prepared, WORKSPACE_STATE)).hash !== j.beforeHash) throw new Error("回復副本不完整");
    await withMacWorkspaceStopped([j.targetRoot, prepared], this.seedPython, async lease => {
      j.phase = "recovering"; await this.save(j); await this.point("recovering", j);
      for (const name of WORKSPACE_STATE) {
        lease.assertHeld();
        try { await rename(join(j.targetRoot, name), join(dir, `interrupted-${name}-${randomUUID()}`)); } catch (error) { if (!missing(error)) throw error; }
        if (saved.present.includes(name)) await rename(join(prepared, name), join(j.targetRoot, name));
        await this.point(`restored-${name}`, j);
      }
      const actual = await inventoryMacState(j.targetRoot, WORKSPACE_STATE);
      if (actual.hash !== j.beforeHash) throw new Error("回復後資料與匯入前不符");
      j.recoveryHash = actual.hash; j.phase = "recovered"; await this.save(j);
    }, { waitMs: 95000 });
    await rm(prepared, { recursive: true, force: true });
  }

  async recover(): Promise<string[]> {
    await privateDirectory(this.base);
    const recovered: string[] = [];
    for (const id of await readdir(this.base).catch(error => { if (missing(error)) return []; throw error; })) {
      if (!/^[a-f0-9-]{36}$/u.test(id)) throw new Error("匯入交易目錄名稱無效");
      await privateDirectory(join(this.base, id));
      const file = join(this.base, id, "journal.json"), info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("匯入 journal 非獨立檔案");
      const j = JSON.parse(await readFile(file, "utf8")) as Journal;
      if (j.schema !== 1 || j.kind !== "data-import" || j.id !== id || j.sourceRoot !== this.paths.maibotRoot || j.targetRoot !== this.target(id) || !/^[a-f0-9-]{36}$/u.test(j.instanceId) || !["preparing", "snapshot", "importing", "verifying", "committing", "committed", "recovering", "recovered", "failed"].includes(j.phase)) throw new Error("匯入恢復身分或路徑無效");
      if (!["committed", "recovered", "failed"].includes(j.phase)) { await this.restore(j); recovered.push(join(this.base, id, "journal.json")); }
    }
    return recovered;
  }
}
