import type { MaiBotModuleUpdateProgress } from "../../shared/contracts";
import { join } from "node:path";
import type { MaiBotDeployment } from "./maibot-deployment-state";
import type { ManagedWorkspaceBot } from "./macos-workspace-layout";

export interface MacActivationWorkspace {
  generation: string;
  bots: readonly ManagedWorkspaceBot[];
}

export function macActivationBots(root: string, state: Pick<MaiBotDeployment, "generation" | "workspace">,
  before?: MacActivationWorkspace): readonly ManagedWorkspaceBot[] {
  // The deployment roster attests what was installed. The stopped registry
  // captures subsequent Bot changes for verification or recovery of that generation.
  if (before?.generation === state.generation) return before.bots;
  if (!state.workspace) throw new Error("缺少已验证的宿主 Bot 清单");
  return state.workspace.bots.map(bot => ({ id: bot.id, root: join(root, bot.directory), desiredState: bot.desiredState }));
}

/** The installer finishing is provisional until live activation is confirmed. */
export function macActivationProgress(progress: MaiBotModuleUpdateProgress, confirmed = false): MaiBotModuleUpdateProgress {
  return progress.phase === "completed" && !confirmed
    ? {...progress,phase:"validating",percent:96,label:"部署副本验证完成，正在实际目录验证 Core"}
    : progress;
}

/** Finalize the existing generation/snapshot transaction only after the real service is healthy. */
export interface MacActivation {
  result: { changed: boolean; before?: string; after?: string };
  resume: boolean;
  closing(): boolean;
  cancelled(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  check(version: string): Promise<void>;
  stopped(): boolean;
  stoppedReason?(): string | undefined;
  validateData(): Promise<void>;
  confirm(): Promise<void>;
  rollback(reason: string): Promise<void>;
  reload(): void;
  diagnostic(message: string): void;
}
export async function completeMacActivation(a: MacActivation): Promise<void> {
  async function wait(version: string, timeout: number, allowCancel: boolean) {
    const deadline=Date.now()+timeout;
    let lastHealthError = "";
    while(Date.now()<deadline) {
      if(a.closing())throw new Error("App 正在关闭，重开时将恢复未完成启动验证的交易");
      if(allowCancel && a.cancelled())throw new Error("已取消实际目录启动验证");
      if(a.stopped()) {
        const detail = a.stoppedReason?.();
        throw new Error(`Core 在实际目录启动后退出${detail ? `（${detail}）` : ""}`);
      }
      try { await a.check(version);return; }
      catch(error) { lastHealthError = error instanceof Error ? error.message : String(error); }
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    throw new Error(`Core 未通过实际目录启动健康检查${lastHealthError ? `：${lastHealthError}` : ""}`);
  }
  try {
    await a.start();
    await wait(a.result.after!,120000,true);
    await a.validateData();
    await a.confirm();
    if(!a.resume)await a.stop();
  } catch(error) {
    if(a.closing())throw error; // Durable 'activating' journal is recovered by the next App launch.
    a.diagnostic(`实际目录启动验证失败：${String(error)}`);
    await a.stop();
    const restored=Boolean(a.result.changed && a.result.before);
    if(restored) {
      try { await a.rollback(`实际启动验证失败或取消：${String(error)}`); }
      catch(recoveryError) { throw new Error(`实际启动失败，快照恢复尚未完成；禁止启动未配对环境，请从 GUI 修复。${String(recoveryError)} / ${String(error)}`); }
    }
    a.reload();
    let recoveryError:string|undefined;
    if(a.resume) {
      try { await a.start();await wait(a.result.before!,60000,false); }
      catch(restartError) { recoveryError=String(restartError);a.diagnostic(`受控恢复后仍需修复：${recoveryError}`); }
    }
    const reason = error instanceof Error ? error.message : String(error);
    const action = recoveryError
      ? "旧版服务仍不可用，请停止重试，在设置的运行日志中保存诊断并修复。"
      : "保持现有环境，先在设置的运行日志中检查本次错误；修正问题后再重试更新。";
    throw new Error(`${restored?"新版实际启动验证失败，已恢复旧环境与配对资料快照。":"当前版本实际启动验证失败；未切换 generation。"}\n失败原因：${reason}${recoveryError?`\n恢复后检查：${recoveryError}`:""}\n处理方法：${action}`);
  }
}
