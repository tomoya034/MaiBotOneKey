import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { macBootSession, macProcessStartedAfter } from "./macos-process-identity";
import { cp, lstat, mkdir, open, readFile, readdir, rename, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertMacUpdatePath, macDashboardVersion, MacCompatibilityPolicy, sanitizedDashboard } from "./macos-compatibility-policy";
import { writeUpdateJson as atomic } from "./update-json";
import type { MaiBotModuleUpdateProgress, ModuleUpdateResult, RuntimePaths, SourceSettingsUpdate } from "../../shared/contracts";
import { PythonDependencyManager } from "./python-dependency-manager";
import { SourceSettingsManager } from "./source-settings-manager";
import { deploymentFile, maiBotEnvironmentRoot, readMaiBotDeployment, validGeneration, type MaiBotDeployment } from "./maibot-deployment-state";
import { recordDeploymentEvent } from "./launch-diagnostics";
import { explainMaiBotUpdateError } from "../../shared/maibot-update-error";
import { assertMacSingleBotLayout } from "./macos-data-layout";
import { SINGLE_BOT_STATE, WORKSPACE_STATE, type MacSnapshotName } from "./macos-workspace-layout";
import { assertMacTransactionDirectory, inventoryMacState, restoreMacSnapshot, restoreStoppedMacWorkspace, validateMacSnapshot } from "./macos-update-snapshot";
import { parseMacUpdateJournal, type MacUpdateJournal as Journal } from "./macos-update-journal";
import { macManagedLayoutProblem, readMacDataPairing, workspaceDeployment } from "./macos-runtime-layout";
import { verifyMacWorkspaceCandidate, checkMacWorkspace } from "./macos-workspace-update";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";
import { assertNoPendingWorkspaceConfig } from "./macos-workspace-migration";
import { officialWheel, downloadOfficialWheel } from "./official-pypi-artifact";
import { preflightCoreNotices } from "./core-notice-review";

const STATE = SINGLE_BOT_STATE;
export type MacStartupRecovery = { transaction: string; interruptedPhase: Journal["phase"]; outcome: "restored-pair" | "kept-current"; restoredCore?: string };
export type MacUpdateHooks = { checkpoint?: (name: string) => void | Promise<void>; freeBytes?: () => Promise<number>; fetch?: typeof fetch; python?: (paths: RuntimePaths) => PythonDependencyManager; verifyWorkspace?: typeof verifyMacWorkspaceCandidate; checkWorkspace?: typeof checkMacWorkspace };

export { atomic as writeUpdateJson };
async function inventory(path: string, names: readonly MacSnapshotName[] = STATE): Promise<{ bytes: number; hash: string }> {
  if (names === STATE) assertMacSingleBotLayout(path);
  return inventoryMacState(path, names);
}
export class MacOfficialSources extends SourceSettingsManager {
  override get officialPythonOnly() { return true; }
  override getPythonSources() { return [{ id: "pypi", label: "官方 PyPI", url: "https://pypi.org/simple", builtIn: true }]; }
  override getSettings() { return {python:this.getPythonSources()}; }
  override getDefaultSettings() { return this.getSettings(); }
  override async saveSettings(update: SourceSettingsUpdate) {
    if (update.python && (update.python.length !== 1 || update.python[0].id !== "pypi" || update.python[0].url !== "https://pypi.org/simple" || update.python[0].trustedHost)) throw new Error("macOS 安全更新仅使用官方 PyPI；不能以镜像或 trusted-host 绕过来源政策");
    return this.getSettings();
  }
}

/** macOS transaction: candidate code AND data boot successfully before any live directory changes. */
export class MacSafeUpdate {
  private readonly parent: string;
  private readonly assets: string;
  constructor(private readonly paths: RuntimePaths, private readonly hooks: MacUpdateHooks = {}) {
    this.parent = join(paths.maibotRoot, ".onekey", "transactions");
    this.assets = join(paths.runtimeRoot, "../macos-update");
  }
  async policy(version?: string, before?: MaiBotDeployment) {
    const provider = new MacCompatibilityPolicy(this.paths, { fetch: this.hooks.fetch });
    return version ? provider.resolve(version, before) : provider.load();
  }
  private python(paths: RuntimePaths) { return this.hooks.python?.(paths) ?? new PythonDependencyManager(paths, new MacOfficialSources(paths), true); }
  private async checkpoint(name: string) { await this.hooks.checkpoint?.(name); }
  private async readJournal(id: string): Promise<Journal> {
    await assertMacTransactionDirectory(this.paths.maibotRoot, id);
    const path = join(this.parent, id, "journal.json"), info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("更新事务记录不是独立档案，未访问外部资料");
    return parseMacUpdateJournal(JSON.parse(await readFile(path, "utf8")), id, this.paths.maibotRoot, this.paths.activeInstanceId, 2);
  }
  private async lock(): Promise<() => Promise<void>> {
    // Check before creating a lease or replaying an API1 recovery journal.
    await assertMacTransactionDirectory(this.paths.maibotRoot);
    try { await lstat(join(this.paths.maibotRoot,"MOVED_TO_WORKSPACE.txt")); throw new Error("此实例已移动到其他工作区，禁止在旧目录更新或恢复"); }
    catch(error) {if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
    const path = join(this.paths.maibotRoot, ".onekey", "update.lock");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const bootSessionId = await macBootSession();
    if (existsSync(path)) {
      if ((await lstat(path)).isSymbolicLink()) throw new Error("更新锁包含符号链接，未访问外部资料");
      const lease = JSON.parse(await readFile(path, "utf8")) as { pid: number; bootSessionId?: string; createdAt?: number };
      if (!Number.isInteger(lease.pid) || lease.pid < 1) throw new Error("更新锁损坏，请保留诊断资料后恢复");
      let stale = Boolean(bootSessionId && lease.bootSessionId && bootSessionId !== lease.bootSessionId);
      if (!stale) {
        try { process.kill(lease.pid,0); }
        catch(error) { if((error as NodeJS.ErrnoException).code === "ESRCH") stale=true; else throw error; }
      }
      if (!stale && Number.isFinite(lease.createdAt)) stale = await macProcessStartedAfter(lease.pid,lease.createdAt!);
      if (!stale) throw new Error(`另一个更新或恢复仍在运行（PID ${lease.pid}）`);
      await rename(path, `${path}.stale-${randomUUID()}`);
    }
    const lease = await open(path, "wx", 0o600); await lease.writeFile(JSON.stringify({ pid: process.pid, bootSessionId, createdAt: Date.now() })); await lease.sync();
    return async () => { await lease.close(); await rm(path, { force: true }); };
  }
  async recover(): Promise<MacStartupRecovery[]> {
    const release = await this.lock(); try {
      const result=await this.recoverUnlocked(),problem=macManagedLayoutProblem(this.paths.maibotRoot);
      if(problem&&!readMacDataPairing(this.paths.maibotRoot)?.workspace)throw new Error(problem);
      return result;
    } finally { await release(); }
  }
  private async recoverUnlocked(activatingGeneration?: string): Promise<MacStartupRecovery[]> {
    const recovered: MacStartupRecovery[] = [];
    if (!existsSync(this.parent)) return recovered;
    for (const entry of (await readdir(this.parent,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
      if (entry.name === ".DS_Store" && entry.isFile()) continue;
      const id=entry.name;
      if (!entry.isDirectory()) throw new Error("更新事务目录包含未经识别的项目，请保留诊断后修复");
      if (!validGeneration(id)) throw new Error("更新事务目录名称无效");
      const dir = join(this.parent, id); const path = join(dir, "journal.json");
      try { await lstat(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const j = await this.readJournal(id);
      if (j.phase === "activating" && j.id === activatingGeneration) continue;
      if (["committed", "active", "recovered", "failed"].includes(j.phase)) continue;
      const interruptedPhase = j.phase;
      if (["switching", "recovering", "activating"].includes(j.phase)) {
        await this.restore(j);
        recovered.push({ transaction: id, interruptedPhase, outcome: "restored-pair", restoredCore: j.before?.packageVersion });
      } else {
        j.phase = "failed"; j.error = "更新中断于切换之前；原环境与资料未修改。"; await atomic(path, j);
        recovered.push({ transaction: id, interruptedPhase, outcome: "kept-current" });
      }
    }
    return recovered;
  }
  private async restore(j: Journal): Promise<void> {
    if(j.before)for(const path of [join(this.paths.maibotRoot,".onekey/environments"),maiBotEnvironmentRoot(this.paths.maibotRoot,j.before.generation)]) {
      const info=await lstat(path);if(info.isSymbolicLink()||!info.isDirectory())throw new Error("原Python环境缺失或指向外部位置；未修改现有资料");
    }
    const dir = join(this.parent, j.id);
    const hooks = {
      validated: async () => { j.phase = "recovering"; await atomic(join(dir,"journal.json"),j); },
      restored: async (name:MacSnapshotName) => {await this.checkpoint(`restored-${name}`);},
      complete: async () => {
        if (j.before) await atomic(deploymentFile(this.paths.maibotRoot),j.before);
        else await rm(deploymentFile(this.paths.maibotRoot),{force:true});
        j.phase="recovered"; await atomic(join(dir,"journal.json"),j);
      },
    };
    if (j.schema === 3) await restoreStoppedMacWorkspace(this.paths.maibotRoot,j.id,j.present,this.seedPython(),hooks);
    else {assertMacSingleBotLayout(this.paths.maibotRoot);await restoreMacSnapshot(this.paths.maibotRoot,j.id,j.present,STATE,hooks);}
    recordDeploymentEvent(this.paths, "update-recovered", { generation: j.id });
  }
  private seedPython() { return this.python({...this.paths,pythonEnvRoot:join(this.paths.runtimeRoot,"python")}).getPythonPath(); }
  async install(version: string, signal: AbortSignal, onProgress?: (p: MaiBotModuleUpdateProgress) => void, deferActivation = false): Promise<ModuleUpdateResult> {
    const release = await this.lock();
    const hadDeployment = existsSync(deploymentFile(this.paths.maibotRoot));
    let journal: Journal | undefined;
    const output: string[] = [];
    const emit = (phase: MaiBotModuleUpdateProgress["phase"], percent: number, label: string, log?: string) => {
      if (log) output.push(log);
      try { onProgress?.({ phase, percent, label, detail: log, log, updatedAt: Date.now() }); } catch { /* UI has no transaction authority */ }
    };
    try {
      await this.recoverUnlocked(); signal.throwIfAborted();
      const before = readMaiBotDeployment(this.paths.maibotRoot);
      const paired=readMacDataPairing(this.paths.maibotRoot);
      if(paired&&before&&(paired.generation!==before.generation||paired.coreVersion!==before.packageVersion||(paired.instanceId!==undefined&&paired.instanceId!==this.paths.activeInstanceId)))throw new Error("原资料与实例／generation身分不符，尚未开始更新");
      const problem = macManagedLayoutProblem(this.paths.maibotRoot,before); if(problem)throw new Error(problem);
      // A lost record is never treated as a new installation.
      if (!before && (await Promise.all(STATE.map(async name => existsSync(join(this.paths.maibotRoot,name)) && (await readdir(join(this.paths.maibotRoot,name))).length > 0))).some(Boolean)) throw new Error("部署记录缺失，已阻止更新。请从 GUI 恢复现有实例；不会改为全新安装。");
      if (existsSync(join(this.paths.maibotRoot, ".onekey", "pending.json"))) throw new Error("旧版安装事务未完成，请先在 GUI 恢复");
      const { policy, status: policyStatus } = await this.policy(version, before);
      const target = assertMacUpdatePath(policy,version,before,this.paths);
      const dashboardVersion = macDashboardVersion(target);
      const dashboardWheel = sanitizedDashboard(target);
      const patchCommit = target.patchedDashboard ? policy.patch.commit : "official";
      const workspace = target.runtimeLayout === "host-bots-v1";
      const oldNames = workspaceDeployment(before) ? WORKSPACE_STATE : STATE;
      const names = workspace ? WORKSPACE_STATE : STATE;
      if (workspaceDeployment(before) && !workspace) throw new Error("宿主资料不能直接降级；请恢复配对快照");
      if(before&&/^1\.4\./u.test(before.packageVersion)&&!before.workspace)throw new Error("原宿主缺少已验证的工作区能力记录，禁止猜测迁移");
      await assertNoPendingWorkspaceConfig(this.paths.maibotRoot);
      if(before) {
        const oldEnvironment=maiBotEnvironmentRoot(this.paths.maibotRoot,before.generation);
        for(const path of [join(this.paths.maibotRoot,".onekey/environments"),oldEnvironment]){const info=await lstat(path);if(info.isSymbolicLink()||!info.isDirectory())throw new Error("原Python环境不归此实例独立持有");}
        const oldPython=this.python({...this.paths,pythonEnvRoot:oldEnvironment});
        await oldPython.execute(["-I","-c","from importlib.metadata import version;import sys;assert version('maibot')==sys.argv[1], 'Old program version mismatches deployment';import src.cli.tool",before.packageVersion],()=>{},signal);
        await oldPython.execute(["-I","-m","pip","check"],()=>{},signal);
        if(before.workspace)await (this.hooks.checkWorkspace??checkMacWorkspace)(this.paths,oldPython,before,before.workspace.sdkVersion,"check",undefined,signal);
        else await oldPython.execute(["-I",join(this.assets,"verify-instance.py"),"check-paired",this.paths.maibotRoot,before.packageVersion,before.dashboardVersion??(policy.targets[before.packageVersion]?.patchedDashboard??policy.targets[before.packageVersion]?.dashboard)??"",...(paired?.dashboardPatchCommit ? [paired.dashboardPatchCommit] : [])],()=>{},signal);
      }
      const initial = workspace ? await withMacWorkspaceStopped([this.paths.maibotRoot],this.seedPython(),()=>inventory(this.paths.maibotRoot,oldNames),{signal}) : await inventory(this.paths.maibotRoot);
      const disk = await statfs(this.paths.maibotRoot);
      const free = this.hooks.freeBytes ? await this.hooks.freeBytes() : disk.bavail * disk.bsize;
      if (free < initial.bytes * 3 + 2 * 1024 ** 3) throw new Error("磁盘可用空间不足，需保留三份实例资料与至少 2 GiB 环境空间");
      emit("preparing", 3, "检查官方来源、实例身分与版本相容性");
      const network = this.hooks.fetch ?? fetch;
      const wheel = await officialWheel("maibot", version, target.coreSha256, network, signal);
      if (before?.packageVersion === version && workspace && (before.workspace?.dataSchema ?? 48) !== (target.dataSchema ?? 48)) {
        throw new Error("所选相容组合与现有宿主资料版本不符；未改写配对记录");
      }
      if (before?.packageVersion === version && before.dashboardVersion === dashboardVersion) {
        const currentPython=this.python({...this.paths,pythonEnvRoot:maiBotEnvironmentRoot(this.paths.maibotRoot,before.generation)});
        await currentPython.execute(["-I","-m","pip","check"],()=>{},signal);
        if (workspace) await (this.hooks.checkWorkspace??checkMacWorkspace)(this.paths,currentPython,before,target.sdkVersion!,"check",undefined,signal);
        else await currentPython.execute(["-I",join(this.assets,"verify-instance.py"),"check",this.paths.maibotRoot,version,dashboardVersion,patchCommit],()=>{},signal);
        await atomic(join(this.paths.maibotRoot,workspace?"host":"data",".onekey-runtime.json"), {schema:1,generation:before.generation,coreVersion:version,dashboardVersion:before.dashboardVersion,dashboardPatchCommit:target.patchedDashboard ? policy.patch.commit : undefined,managerApi:workspace?2:1,workspace:before.workspace,instanceId:this.paths.activeInstanceId});
        emit("completed",100,"已是所选版本，保留现有环境");
        return { moduleId: "maibot", moduleName: "MaiBot", cwd: this.paths.maibotRoot, before: version, after: version, changed: false, output, updatedAt: Date.now(), source: "remote", remote: "https://pypi.org/simple" };
      }
      const id = randomUUID(); const dir = join(this.parent, id); const stage = join(dir, "candidate");
      const environment = maiBotEnvironmentRoot(this.paths.maibotRoot, id);
      await mkdir(stage, { recursive: true, mode: 0o700 });
      const base = {id,instanceId:this.paths.activeInstanceId,root:this.paths.maibotRoot,phase:"preparing" as const,before,present:oldNames.filter(n=>existsSync(join(this.paths.maibotRoot,n)))};
      journal = workspace ? {...base,schema:3,dataFormat:"host-bots-v1",target:{coreVersion:version,dashboardVersion}} : {...base,schema:2};
      await atomic(join(dir, "journal.json"), journal);
      recordDeploymentEvent(this.paths, "install-start", { generation: id, version });
      const snapshot = async () => {
        // An empty first install still needs a real, validated snapshot root.
        await mkdir(join(dir,"snapshot"), { mode: 0o700 });
        for (const name of journal!.present) {signal.throwIfAborted();await cp(join(this.paths.maibotRoot,name),join(dir,"snapshot",name),{recursive:true});await cp(join(dir,"snapshot",name),join(stage,name),{recursive:true});}
        if ((await inventory(this.paths.maibotRoot,oldNames)).hash !== initial.hash) throw new Error("实例资料在备份期间发生变化，已停止更新");
        if((await inventoryMacState(join(dir,"snapshot"),oldNames)).hash!==initial.hash||(await inventoryMacState(stage,oldNames)).hash!==initial.hash)throw new Error("快照或候选副本校验不符，尚未执行任何迁移");
        await validateMacSnapshot(this.paths.maibotRoot,id,journal!.present,names);
      };
      if(workspace)await withMacWorkspaceStopped([this.paths.maibotRoot],this.seedPython(),snapshot,{signal});else await snapshot();
      await this.checkpoint("snapshot"); signal.throwIfAborted();
      const python = this.python({ ...this.paths, maibotRoot: stage, pythonEnvRoot: environment });
      emit("preparing",10,"准备独立 Python 环境与资料快照");
      await python.ensurePythonEnvironment(); signal.throwIfAborted();
      if ((await lstat(environment)).isSymbolicLink()) throw new Error("候选 Python 环境是符号链接，已阻止写入和切换");
      const data = await downloadOfficialWheel(wheel, network, signal);
      const coreWheel = join(dir, wheel.filename); await writeFile(coreWheel, data, { mode: 0o600 });
      const log = (line: string) => emit("installing-dependencies",40,"安装独立环境依赖",line);
      emit("installing",20,"安装已校验的官方 Core");
      await python.execute(["-I","-m","pip","install","--no-deps",coreWheel],log,signal);
      if (workspace) {
        await preflightCoreNotices(this.paths.userDataRoot, environment, version,
          { transactionId: id, instanceId: this.paths.activeInstanceId, coreSha256: wheel.sha256 }, signal, () => {
            try { onProgress?.({phase:"preparing",percent:22,label:"等待阅读候选官方须知；尚未安装依赖或修改原资料",requiresNoticeReview:true,updatedAt:Date.now()}); } catch { /* Progress delivery never records consent. */ }
          });
      }
      const requirements: string[] = [];
      if (workspace) {const constraint=join(dir,"workspace-sdk.txt");await writeFile(constraint,`maibot-plugin-sdk==${target.sdkVersion}\n`,{mode:0o600});requirements.push(constraint);}
      if (existsSync(join(stage,"plugins"))) for (const entry of await readdir(join(stage,"plugins"),{withFileTypes:true})) {
        if (entry.isDirectory() && existsSync(join(stage,"plugins",entry.name,"requirements.txt"))) requirements.push(join(stage,"plugins",entry.name,"requirements.txt"));
      }
      if (dashboardWheel) {
        const patch = join(this.assets, "dashboard", dashboardWheel.filename);
        if (createHash("sha256").update(await readFile(patch)).digest("hex") !== dashboardWheel.sha256 ||
            (target.patchedDashboard && (policy.patch.filename !== dashboardWheel.filename || policy.patch.sha256 !== dashboardWheel.sha256))) {
          throw new Error("Dashboard 修复套件与已审查来源不符");
        }
        // Install first so Core's public-version dependency uses this PEP 440
        // local version without downloading the original affected Dashboard.
        await python.execute(["-I", "-m", "pip", "install", "--no-deps", patch], log, signal);
      } else if (target.dashboardSha256) {
        const artifact = await officialWheel("maibot-dashboard", target.dashboard, target.dashboardSha256, network, signal);
        const bytes = await downloadOfficialWheel(artifact, network, signal);
        const file = join(dir, artifact.filename); await writeFile(file, bytes, { mode: 0o600 });
        await python.execute(["-I", join(this.assets, "scan-dashboard-wheel.py"), file], () => {}, signal);
        await python.execute(["-I", "-m", "pip", "install", "--no-deps", file], log, signal);
      } else {
        throw new Error("缺少可验证的 Dashboard 来源；未安装候选依赖");
      }
      const dashboardConstraint = join(dir, "dashboard-version.txt");
      await writeFile(dashboardConstraint, `maibot-dashboard==${dashboardVersion}\n`, { mode: 0o600 });
      await python.installMaiBot(version, requirements, log, signal, dashboardConstraint);
      await python.execute(["-I","-m","pip","check"],log,signal);
      const versionProbe = await python.execute(["-I","-c","from importlib.metadata import version; print(version('maibot-dashboard'))"],undefined,signal);
      if (versionProbe.join("\n").trim() !== dashboardVersion) throw new Error("Dashboard 新版与审查版本不相容，保留原环境");
      emit("validating",65,"在资料副本初始化并检查数据库与插件");
      let workspaceState: MaiBotDeployment["workspace"];
      if (workspace) workspaceState = await (this.hooks.verifyWorkspace??verifyMacWorkspaceCandidate)({...this.paths,maibotRoot:stage,pythonEnvRoot:environment},python,before,target,version,signal);
      else await python.execute(["-I","-m","src.cli.tool","init","--directory",stage],()=>{},signal);
      for (const name of names) await mkdir(join(stage,name),{recursive:true});
      const verifier = join(this.assets,"verify-instance.py");
      if (!before && !workspace) await python.execute(["-I",verifier,"prepare-first",stage,version],log,signal);
      await atomic(join(stage,workspace?"host":"data",".onekey-runtime.json"), {schema:1,generation:id,coreVersion:version,dashboardVersion,dashboardPatchCommit:target.patchedDashboard ? patchCommit : undefined,managerApi:workspace?2:1,workspace:workspaceState,instanceId:this.paths.activeInstanceId});
      const verification = [stage, version, dashboardVersion, patchCommit];
      if (!workspace) await python.execute(["-I",verifier,"check",...verification],()=>{},signal);
      emit("validating",78,"验证 Core 启动、Dashboard、登入及插件");
      if (!workspace) {await python.execute(["-I",verifier,"boot",...verification],()=>{},signal);await python.execute(["-I",verifier,"check",...verification],()=>{},signal);}
      const oldAuth = join(dir,"snapshot","data","webui.json");
      if (!workspace && existsSync(oldAuth)) {
        const original = JSON.parse(await readFile(oldAuth,"utf8")) as Record<string,unknown>;
        const migrated = JSON.parse(await readFile(join(stage,"data","webui.json"),"utf8")) as Record<string,unknown>;
        if (original.first_setup_completed !== migrated.first_setup_completed || (original.token_source === "configured" && original.access_token !== migrated.access_token)) throw new Error("候选版本改变了既有登入或首次设置状态，已阻止切换");
      }
      const frozen = await python.execute(["-I","-m","pip","freeze","--all"],undefined,signal);
      await writeFile(join(environment,"onekey-requirements.txt"),frozen.join("\n")+"\n");
      if(journal.schema===3)journal.workspaceBots=workspaceState!.bots;
      journal.phase="verified"; await atomic(join(dir,"journal.json"),journal);
      await this.checkpoint("verified"); signal.throwIfAborted();
      const switchDeployment = async (guard:()=>void=()=>{}) => {
      guard(); if ((await inventory(this.paths.maibotRoot,oldNames)).hash !== initial.hash) throw new Error("实例资料在验证期间发生变化，已停止切换");
      await validateMacSnapshot(this.paths.maibotRoot,id,journal!.present,names);
      emit("switching",95,"切换已验证的环境与资料副本");
      journal!.phase="switching"; await atomic(join(dir,"journal.json"),journal);
      for (const name of names) {
        guard();
        if (existsSync(join(this.paths.maibotRoot,name))) await rename(join(this.paths.maibotRoot,name),join(dir,`retired-${name}`));
        await rename(join(stage,name),join(this.paths.maibotRoot,name));
        await this.checkpoint(`swapped-${name}`);
      }
      guard(); const state: MaiBotDeployment = { schema:1,mode:"pypi",managerApi:workspace?2:1,workspace:workspaceState,generation:id,packageVersion:version,installedAt:Date.now(),sourceUrl:"https://pypi.org/simple",dashboardVersion,updateTransaction:id,compatibilityPolicy:{serial:policyStatus.serial,digest:policyStatus.digest},previous:before && {mode:"pypi",generation:before.generation,packageVersion:before.packageVersion} };
      await atomic(deploymentFile(this.paths.maibotRoot),state);
      await this.checkpoint("record-saved");
      journal!.phase=(workspace && before) || (deferActivation && before) ? "activating" : "active"; await atomic(join(dir,"journal.json"),journal);
      recordDeploymentEvent(this.paths,"install-committed",{generation:id,version,dashboard:state.dashboardVersion});
      };
      if(workspace)await withMacWorkspaceStopped([this.paths.maibotRoot,stage],this.seedPython(),lease=>switchDeployment(()=>lease.assertHeld()),{signal});else await switchDeployment();
      emit("completed",100,"更新验证完成；旧环境与资料快照已保留");
      return {moduleId:"maibot",moduleName:"MaiBot",cwd:this.paths.maibotRoot,before:before?.packageVersion,after:version,remote:"https://pypi.org/simple",changed:true,output,updatedAt:Date.now(),source:"remote"};
    } catch (error) {
      if (journal) {
        journal.error=error instanceof Error ? error.message : String(error);
        if (["switching","recovering","activating","active"].includes(journal.phase)) await this.restore(journal);
        else { journal.phase="failed";await atomic(join(this.parent,journal.id,"journal.json"),journal); }
      }
      const summary = `${hadDeployment ? "更新未完成，原环境与资料已保留。" : "安装未完成，尚未建立可用部署。"}\n${explainMaiBotUpdateError(String(error), hadDeployment ? "更新 MaiBot" : "准备运行环境")}\n诊断目录：${this.parent}`;
      const message = `${summary}\n\n技术详情：${String(error)}`;
      try { onProgress?.({phase:"failed",percent:0,label:"更新已停止",detail:summary,errorDetails:message,updatedAt:Date.now()}); } catch { /* UI listener */ }
      throw new Error(message,{cause:error});
    } finally { await release(); }
  }
  async confirmActivation(): Promise<void> {
    const release = await this.lock();
    try {
      const state = readMaiBotDeployment(this.paths.maibotRoot);
      if (!state?.updateTransaction) return;
      const path = join(this.parent, state.updateTransaction, "journal.json");
      const journal = await this.readJournal(state.updateTransaction);
      if (journal.root !== this.paths.maibotRoot || journal.instanceId !== this.paths.activeInstanceId || journal.id !== state.generation) throw new Error("启动验收事务身分不符");
      if (journal.phase === "activating") { journal.phase = "active"; await atomic(path, journal); recordDeploymentEvent(this.paths,"activation-passed",{generation:state.generation}); }
      else if (!["committed","active"].includes(journal.phase)) throw new Error("启动验收事务状态不符");
    } finally { await release(); }
  }
  async rollback(reason?: string): Promise<void> {
    const release=await this.lock();try {
      await this.recoverUnlocked(readMaiBotDeployment(this.paths.maibotRoot)?.generation);const current=readMaiBotDeployment(this.paths.maibotRoot);
      if (!current?.updateTransaction) throw new Error("没有可用的事务快照；不会让旧版直接读取已迁移资料");
      const j=await this.readJournal(current.updateTransaction);
      if (j.id!==current.generation || !["committed","active","activating"].includes(j.phase) || !j.before) throw new Error("恢复快照身分不符");
      if (!existsSync(maiBotEnvironmentRoot(this.paths.maibotRoot,j.before.generation))) throw new Error("旧 Python 环境缺失，已阻止恢复");
      if (reason) j.error = reason.slice(0,2000);
      await this.restore(j);
    } finally { await release(); }
  }
}
