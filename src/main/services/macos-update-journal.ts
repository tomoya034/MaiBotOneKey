import { parseMaiBotDeployment, validGeneration, type MaiBotDeployment } from "./maibot-deployment-state";
import { SINGLE_BOT_STATE, WORKSPACE_STATE, macSnapshotNames, type MacSnapshotName } from "./macos-workspace-layout";

type Phase = "preparing" | "verified" | "switching" | "committed" | "active" | "activating" | "recovering" | "recovered" | "failed";
interface JournalBase {
  id: string;
  instanceId?: string;
  root: string;
  phase: Phase;
  before?: MaiBotDeployment;
  present: string[];
  error?: string;
}
export interface MacSingleBotUpdateJournal extends JournalBase { schema: 2 }
export interface MacWorkspaceUpdateJournal extends JournalBase {
  schema: 3;
  dataFormat: "host-bots-v1";
  target: { coreVersion: string; dashboardVersion: string };
  /** Relative owned paths, captured from the validated candidate registry.
   * Absolute candidate paths must never survive a directory switch.
   */
  workspaceBots?: Array<{ id: string; directory: string; desiredState: "running" | "stopped" }>;
}
export type MacUpdateJournal = MacSingleBotUpdateJournal | MacWorkspaceUpdateJournal;

export function macJournalSnapshotNames(journal: MacUpdateJournal): readonly MacSnapshotName[] {
  return journal.schema === 3 ? WORKSPACE_STATE : SINGLE_BOT_STATE;
}

/** A durable format identifies the whole restore range even when SIGKILL left
 * only some of its live directories switched. Never infer it from current files
 * or a partially written deployment record. Default API1 explicitly refuses
 * schema3; signatures cannot enable an unfinished workspace transaction engine.
 */
export function parseMacUpdateJournal(input: unknown, id: string, root: string, instanceId?: string, supportedManagerApi?: 1): MacSingleBotUpdateJournal;
export function parseMacUpdateJournal(input: unknown, id: string, root: string, instanceId: string | undefined, supportedManagerApi: 2): MacUpdateJournal;
export function parseMacUpdateJournal(input: unknown, id: string, root: string, instanceId?: string, supportedManagerApi: 1 | 2 = 1): MacUpdateJournal {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("更新事务身分无效");
  const j = input as MacUpdateJournal;
  if (!validGeneration(id) || (j.schema !== 2 && !(j.schema === 3 && supportedManagerApi === 2)) || j.id !== id || j.root !== root || j.instanceId !== instanceId
    || !["preparing", "verified", "switching", "committed", "active", "activating", "recovering", "recovered", "failed"].includes(j.phase)
    || !Array.isArray(j.present) || new Set(j.present).size !== j.present.length || j.present.some(name => !macJournalSnapshotNames(j).includes(name as MacSnapshotName))) throw new Error("更新事务身分或资料格式无效");
  if (j.before !== undefined) {
    parseMaiBotDeployment(j.before, supportedManagerApi);
    if (j.before.generation === id || !/^1\.(3|4)\.\d+$/u.test(j.before.packageVersion)) throw new Error("更新前环境的身分或资料格式无效");
    const names = macSnapshotNames(j.before.packageVersion);
    if (j.present.some(name => !names.includes(name as MacSnapshotName))) throw new Error("配对快照范围与更新前的资料格式不符");
    if (j.schema === 3 && /^1\.3\./u.test(j.before.packageVersion) && SINGLE_BOT_STATE.some(name => !j.present.includes(name))) throw new Error("原单Bot环境的配对快照不完整");
    if (/^1\.4\./u.test(j.before.packageVersion) && (j.schema !== 3 || j.before.managerApi !== 2 || !j.present.includes("host"))) throw new Error("宿主环境没有完整的配对快照范围");
    if (/^1\.3\./u.test(j.before.packageVersion) && j.before.managerApi === 2) throw new Error("单Bot环境的管理器身分不符");
  } else if (j.schema === 3 && j.present.length) throw new Error("没有原部署的工作区交易不能覆写既有资料");
  if (j.schema === 3) {
    if (j.dataFormat !== "host-bots-v1" || !j.target || !/^1\.4\.\d+$/u.test(j.target.coreVersion) || !/^\d+\.\d+\.\d+(?:\+onekey\.clean1)?$/u.test(j.target.dashboardVersion)) throw new Error("工作区更新事务身分、目标或资料格式尚未受支持");
    if (j.workspaceBots !== undefined) {
      if (!Array.isArray(j.workspaceBots) || !j.workspaceBots.length || j.workspaceBots.length > 1000) throw new Error("工作区交易缺少有效Bot清单");
      const ids = new Set<string>(), paths = new Set<string>();
      for (const bot of j.workspaceBots) {
        if (!bot || typeof bot !== "object" || typeof bot.id !== "string" || !/^[a-f0-9]{32}$/u.test(bot.id) || ![".", `bots/${bot.id}`].includes(bot.directory) || !["running", "stopped"].includes(bot.desiredState) || ids.has(bot.id) || paths.has(bot.directory)) throw new Error("工作区交易Bot身分、状态或目录无效");
        ids.add(bot.id); paths.add(bot.directory);
      }
    } else if (!["preparing", "failed", "recovered"].includes(j.phase)) throw new Error("已验证的工作区交易缺少Bot清单");
  }
  return j;
}
