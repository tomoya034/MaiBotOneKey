import { existsSync, readFileSync, readdirSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import type { RuntimePaths } from "../../shared/contracts";
import { deploymentFile, maiBotEnvironmentRoot, parseMaiBotDeployment, readMaiBotDeployment, type MaiBotDeployment } from "./maibot-deployment-state";
import { PythonDependencyManager } from "./python-dependency-manager";
import { writeUpdateJson } from "./update-json";
import { assertMacSingleBotLayout, macSingleBotLayoutProblem } from "./macos-data-layout";
import { macManagedLayoutProblem, readMacDataPairing, type MacDataPairing } from "./macos-runtime-layout";
import { parseMacUpdateJournal, macJournalSnapshotNames } from "./macos-update-journal";
import { validateMacSnapshot, inventoryMacState } from "./macos-update-snapshot";
import { WORKSPACE_STATE } from "./macos-workspace-layout";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";
import { checkMacWorkspace } from "./macos-workspace-update";

const nonempty = (path: string) => existsSync(path) && readdirSync(path).length > 0;

export function persistenceProblem(root: string, activatingGeneration?: string): string | undefined {
  if (process.platform === "darwin") {
    const layoutProblem = macManagedLayoutProblem(root);
    if (layoutProblem) return layoutProblem;
  }
  const transactions=join(root,".onekey","transactions");
  let retryableFirstAttempt = false;
  let priorDeploymentJournal = false;
  if (existsSync(transactions)) for (const id of readdirSync(transactions)) {
    const file=join(transactions,id,"journal.json");
    if (!existsSync(file)) continue;
    try {
      const journal=JSON.parse(readFileSync(file,"utf8"));
      if ([2, 3].includes(journal.schema) && journal.id === id && journal.root === root && !journal.before && Array.isArray(journal.present) && journal.present.length === 0 && ["failed","recovered"].includes(journal.phase)) {
        if (journal.schema === 3) parseMacUpdateJournal(journal, id, root, journal.instanceId, 2);
        retryableFirstAttempt = true;
      }
      if (journal.before || ["committed","active"].includes(journal.phase)) priorDeploymentJournal = true;
      if (!(journal.phase === "activating" && id === activatingGeneration) && !["committed","active","recovered","failed"].includes(journal.phase)) return `更新或资料恢复尚未完成，禁止启动 Core：${file}`;
    } catch { return `更新事务记录损坏，禁止启动 Core：${file}`; }
  }
  if (existsSync(join(root, ".onekey", "pending.json"))) return `上次安装未完成：${join(root, ".onekey", "pending.json")}`;
  let state;
  try { state = readMaiBotDeployment(root); } catch (error) { return String(error); }
  if (state) {
    let paired: DataPairing | undefined;
    try { paired = readDataPairing(root); } catch(error) { return String(error); }
    if (paired && (paired.generation !== state.generation || paired.coreVersion !== state.packageVersion)) return "资料与部署 generation 不符，已阻止启动；请受控恢复配对快照。";
    const environment = maiBotEnvironmentRoot(root, state.generation);
    if (!existsSync(join(environment, "maibot-python-env.json"))) return `Python 环境或清单缺失：${environment}`;
    try {
      if (JSON.parse(readFileSync(join(environment, "maibot-python-env.json"), "utf8")).version !== 1) throw new Error("不支持的清单版本");
      const bin = join(environment, "bin");
      const versioned = existsSync(bin) ? readdirSync(bin).filter(name => /^python\d+\.\d+$/u.test(name)).map(name => `bin/${name}`) : [];
      if (!["python.exe", "Scripts/python.exe", "bin/python3", "bin/python", "python", ...versioned].some(name => existsSync(join(environment, name)))) return `Python 可执行文件缺失：${environment}`;
    } catch (error) { return `Python 环境无法读取：${environment}：${String(error)}`; }
    for (const bot of state.workspace?.bots ?? [{directory:"."}]) for (const name of ["bot_config.toml", "model_config.toml"]) {
      if (!existsSync(join(root,bot.directory,"config",name))) return `实例配置缺失：${join(root,bot.directory,"config",name)}`;
    }
  } else if (!existsSync(join(root, "bot.py")) && (
    ["config", "data", "plugins"].some(name => nonempty(join(root, name))) ||
    (nonempty(join(root,".onekey")) && (!retryableFirstAttempt || priorDeploymentJournal))
  )) {
    return `存在旧数据或未完成的安装，但部署记录缺失：${deploymentFile(root)}`;
  }
  return undefined;
}

/** Explicit recovery only. Probe in place, back up state, then atomically restore metadata. */
export async function recoverExistingEnvironment(paths: RuntimePaths, generation: string): Promise<string> {
  const paired = readDataPairing(paths.maibotRoot);
  if(paired?.instanceId!==undefined&&paired.instanceId!==paths.activeInstanceId)throw new Error("资料配对的实例身分不符，未修改部署记录");
  if(process.platform==="darwin") {
    const attested:MaiBotDeployment|undefined=paired?{schema:1,mode:"pypi",generation:paired.generation,packageVersion:paired.coreVersion,dashboardVersion:paired.dashboardVersion,managerApi:paired.managerApi,workspace:paired.workspace,sourceUrl:"paired-recovery",installedAt:0}:undefined;
    const problem=macManagedLayoutProblem(paths.maibotRoot,attested);if(problem)throw new Error(problem);
  }
  if (existsSync(join(paths.maibotRoot, ".onekey", "pending.json"))) throw new Error("存在未完成的初始化事务，请选择备份后重装或从离线备份恢复。");
  if (process.platform === "darwin" && !recoveryGenerations(paths.maibotRoot).includes(generation)) throw new Error("无法证明此环境与目前资料配对，禁止让旧版读取可能已迁移的资料。请从配对离线备份恢复。");
  const environment = maiBotEnvironmentRoot(paths.maibotRoot, generation);
  for (const bot of paired?.workspace?.bots ?? [{directory:"."}]) for (const name of ["bot_config.toml", "model_config.toml"]) {
    if (!existsSync(join(paths.maibotRoot,bot.directory,"config",name))) throw new Error("配置不完整，无法接回现有环境。请从离线备份恢复，或使用备份后重装选项。");
  }
  const python = new PythonDependencyManager({ ...paths, pythonEnvRoot: environment }, undefined, true);
  const output = await python.execute(["-I", "-c", "from importlib.metadata import version; import src.cli.tool; print(version('maibot'))"]);
  const version = output.join("\n").trim();
  if (!/^\d+(?:\.\d+)+(?:[a-zA-Z0-9.+-]*)$/u.test(version)) throw new Error("现有环境未能通过 MaiBot 版本检查");
  await python.execute(["-I", "-m", "pip", "check"]);
  let rollback: Pick<MaiBotDeployment, "previous" | "updateTransaction"> = {};
  if (process.platform === "darwin") {
    if (!paired || version !== paired.coreVersion) throw new Error("資料配對紀錄與既有 Core 不符");
    // Reattaching the identical existing program/data pair is not a new update and remains available offline.
    if(paired.workspace)await checkMacWorkspace(paths,python,{packageVersion:version,dashboardVersion:paired.dashboardVersion,workspace:paired.workspace},paired.workspace.sdkVersion);
    else await python.execute(["-I",join(paths.runtimeRoot,"../macos-update/verify-instance.py"),"check",paths.maibotRoot,version,paired.dashboardVersion,...(paired.dashboardPatchCommit ? [paired.dashboardPatchCommit] : [])]);
    rollback = await readPairedRollbackMetadata(paths, paired);
  }
  const backup = await backupPersistence(paths.maibotRoot,python.getPythonPath());
  const manifest = JSON.parse(await readFile(join(environment, "maibot-python-env.json"), "utf8")) as { createdAt?: number };
  const temporary = `${deploymentFile(paths.maibotRoot)}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ schema: 1, mode: "pypi", generation, packageVersion: version,
    installedAt: manifest.createdAt ?? Date.now(), sourceUrl: "manual-recovery:paired-data-environment", managerApi: paired?.managerApi, workspace:paired?.workspace, dashboardVersion: paired?.dashboardVersion, ...rollback }, null, 2), { mode: 0o600, flag: "wx" });
  await rename(temporary, deploymentFile(paths.maibotRoot));
  return backup;
}

type DataPairing = MacDataPairing;

/** Reuse only the exact active journal named by the verified live data. Never
 * guess a previous environment by directory age or let old Core read new data.
 */
async function readPairedRollbackMetadata(paths: RuntimePaths, paired: DataPairing): Promise<Pick<MaiBotDeployment, "previous" | "updateTransaction">> {
  if (paired.instanceId !== undefined && paired.instanceId !== paths.activeInstanceId) throw new Error("资料配对的实例身分不符，未修改部署记录");
  const directory = join(paths.maibotRoot, ".onekey", "transactions", paired.generation);
  const file = join(directory, "journal.json");
  try {
    // A legacy/imported deployment may have no transaction at all.
    await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const canonicalRoot = await realpath(paths.maibotRoot);
  if (await realpath(directory) !== join(canonicalRoot, ".onekey", "transactions", paired.generation)) throw new Error("配对回退事务位于外部目录，未修改部署记录");
  if ((await lstat(directory)).isSymbolicLink() || (await lstat(file)).isSymbolicLink()) throw new Error("配对回退事务包含符号链接，未修改部署记录");
  const journal = parseMacUpdateJournal(JSON.parse(await readFile(file,"utf8")),paired.generation,paths.maibotRoot,paths.activeInstanceId,2);
  if(!["active","committed"].includes(journal.phase)||(paired.managerApi===2&&journal.schema!==3))throw new Error("配对回退事务身分或状态无效，未修改部署记录");
  if (!journal.before) return { updateTransaction: paired.generation };
  const before = parseMaiBotDeployment(journal.before,2);
  if (before.generation === paired.generation || !/^1\.(3|4)\.\d+$/u.test(before.packageVersion)) throw new Error("配对回退环境无效，未修改部署记录");
  const environment = maiBotEnvironmentRoot(paths.maibotRoot, before.generation);
  const environmentInfo = await lstat(environment);
  if (!environmentInfo.isDirectory() || environmentInfo.isSymbolicLink() || await realpath(environment) !== maiBotEnvironmentRoot(canonicalRoot, before.generation)) throw new Error("配对回退环境缺失或未隔离，未修改部署记录");
  const snapshotInfo = await lstat(join(directory, "snapshot"));
  if (!snapshotInfo.isDirectory() || snapshotInfo.isSymbolicLink()) throw new Error("配对回退快照未隔离，未修改部署记录");
  async function checkSnapshot(path: string): Promise<void> {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error("配对快照包含不支持的资料类型，未修改部署记录");
    if (info.isDirectory()) for (const name of await readdir(path)) await checkSnapshot(join(path, name));
  }
  await validateMacSnapshot(paths.maibotRoot,paired.generation,journal.present,macJournalSnapshotNames(journal));
  for (const name of journal.present) {
    const path = join(directory, "snapshot", name);
    if (!journal.present.includes(name) || !(await lstat(path)).isDirectory()) throw new Error("配对回退快照不完整，未修改部署记录");
    await checkSnapshot(path);
  }
  return { previous: { mode: "pypi", generation: before.generation, packageVersion: before.packageVersion }, updateTransaction: paired.generation };
}
function readDataPairing(root:string):DataPairing|undefined {
  return readMacDataPairing(root);
}
export function recoveryGenerations(root: string): string[] {
  let paired: DataPairing | undefined;
  try { paired=readDataPairing(root); } catch { return []; }
  if(!paired) return []; // Legacy data has no trustworthy generation pairing; require a paired backup instead.
  if(process.platform==="darwin") {
    const state:MaiBotDeployment={schema:1,mode:"pypi",generation:paired.generation,packageVersion:paired.coreVersion,dashboardVersion:paired.dashboardVersion,managerApi:paired.managerApi,workspace:paired.workspace,sourceUrl:"paired-recovery",installedAt:0};
    if(macManagedLayoutProblem(root,state))return [];
  }
  if(!(paired.workspace?.bots??[{directory:"."}]).every(bot=>["bot_config.toml","model_config.toml"].every(name=>existsSync(join(root,bot.directory,"config",name)))))return [];
  const environment=maiBotEnvironmentRoot(root,paired.generation);
  return existsSync(join(environment,"maibot-python-env.json")) ? [paired.generation] : [];
}

/** Copy an explicitly selected complete OneKey deployment. Source is strictly read-only. */
export async function importExistingDeployment(paths: RuntimePaths, source: string, retireExisting = false): Promise<string> {
  source = await realpath(source);
  const target = await realpath(paths.maibotRoot);
  if (process.platform === "darwin") assertMacSingleBotLayout(target);
  if (!relative(source, target).startsWith("..") || !relative(target, source).startsWith("..")) throw new Error("来源与目标不能相同或互相包含");
  let oldState;
  try { oldState = readMaiBotDeployment(target); } catch(error) { if(!retireExisting)throw error; }
  if (oldState && !retireExisting) throw new Error("目标已有部署，不能用资料导入覆写；请使用离线恢复流程");
  const state = readMaiBotDeployment(source);
  if (!state || persistenceProblem(source)) throw new Error("来源不是完整、可接回的 OneKey 部署；未改动任何来源资料");
  if (!['1.3.18','1.3.19'].includes(state.packageVersion)) throw new Error("来源 Core 尚未通过本版相容性审查");
  for (const name of ["config", "data", "plugins"]) if (!retireExisting && existsSync(join(target,name)) && readdirSync(join(target,name)).length) throw new Error("目标仍有资料，必须先备份并选择受控恢复，不能覆盖");
  const generation = randomUUID();
  const transaction = join(target,".onekey","transactions",generation);
  const staging = join(transaction,"candidate");
  await mkdir(staging,{recursive:true,mode:0o700});
  const present: string[]=[];
  for (const name of ["config","data","plugins"]) if (existsSync(join(source,name))) {
    await cp(join(source,name),join(staging,name),{recursive:true,errorOnExist:true,force:false});present.push(name);
  }
  const environment=maiBotEnvironmentRoot(target,generation);
  await cp(await realpath(maiBotEnvironmentRoot(source,state.generation)),environment,{recursive:true,errorOnExist:true,force:false,verbatimSymlinks:true});
  if ((await lstat(environment)).isSymbolicLink()) throw new Error("恢复环境未与来源隔离，已阻止启用");
  const python=new PythonDependencyManager({...paths,maibotRoot:staging,pythonEnvRoot:environment},undefined,true);
  await python.execute(["-I","-m","pip","check"]);
  const actual=await python.execute(["-I","-c","from importlib.metadata import version; print(version('maibot'))"]);
  if (actual.join("\n").trim()!==state.packageVersion) throw new Error("来源 Core 与部署记录不符，未启用导入环境");
  const dashboard = (await python.execute(["-I","-c","from importlib.metadata import version; print(version('maibot-dashboard'))"])).join("\n").trim();
  const dashboardPatchCommit = dashboard.includes("+onekey.") ? (await python.execute(["-I","-c","import json; from importlib.metadata import distribution; print(json.loads(distribution('maibot-dashboard').read_text('onekey-provenance.json'))['patchCommit'])"])).join("\n").trim() : undefined;
  await mkdir(join(staging,"plugins"),{recursive:true});
  await python.execute(["-I",join(paths.runtimeRoot,"../macos-update/verify-instance.py"),"check",staging,state.packageVersion],()=>{});
  const backup=await backupPersistence(target);
  await writeFile(join(staging,"import.json"),JSON.stringify({source,target,generation,present,backup,operation:"copy only; original source retained"},null,2),{mode:0o600});
  const oldPresent = ["config","data","plugins"].filter(name => existsSync(join(target,name)));
  for (const name of oldPresent) await cp(join(target,name),join(transaction,"snapshot",name),{recursive:true});
  const journal={schema:2,id:generation,root:target,instanceId:paths.activeInstanceId,phase:"switching",present:oldPresent,before:oldState};
  await writeUpdateJson(join(transaction,"journal.json"),journal);
  for (const name of ["config","data","plugins"]) {
    await mkdir(join(staging,name),{recursive:true});
    if (existsSync(join(target,name))) await rename(join(target,name),join(staging,`old-${name}`));
    await rename(join(staging,name),join(target,name));
  }
  await writeUpdateJson(join(target,"data",".onekey-runtime.json"),{schema:1,generation,coreVersion:state.packageVersion,dashboardVersion:dashboard,dashboardPatchCommit,managerApi:1,instanceId:paths.activeInstanceId});
  const record={...state,generation,managerApi:1,dashboardVersion:dashboard,previous:undefined,snapshot:undefined,updateTransaction:undefined,sourceUrl:`recovered-copy:${source}`};
  await writeUpdateJson(deploymentFile(target),record);
  await writeUpdateJson(join(transaction,"journal.json"),{...journal,phase:"active"});
  return backup;
}

export async function backupPersistence(root: string, workspacePython?:string): Promise<string> {
  const hasWorkspace=process.platform==="darwin"&&Boolean(macSingleBotLayoutProblem(root));
  if(hasWorkspace&&!workspacePython)throw new Error("宿主工作区备份需要先验证全部Host／Bot停止；未复制不完整资料");
  const backup = join(root, ".onekey", "recovery-backups", randomUUID());
  await mkdir(backup, { recursive: true, mode: 0o700 });
  const present: string[] = [];
  const copy=async()=>{
  if(hasWorkspace)await inventoryMacState(root,WORKSPACE_STATE);
  for (const name of [...(hasWorkspace?WORKSPACE_STATE:["config","data","plugins"]), ".onekey-deployment.json", ".onekey/pending.json"]) {
    if (!existsSync(join(root, name))) continue;
    await cp(join(root, name), join(backup, name), { recursive: true, errorOnExist: true, force: false });
    present.push(name);
  }
  };
  if(hasWorkspace)await withMacWorkspaceStopped([root],workspacePython!,async lease=>{lease.assertHeld();await copy();});else await copy();
  await writeFile(join(backup, "recovery.json"), JSON.stringify({ root, present,
    recovery: "Quit OneKey. Preserve current files separately; copy each listed backup entry to its original relative path. Environments are retained in place." }, null, 2), { mode: 0o600 });
  return backup;
}
