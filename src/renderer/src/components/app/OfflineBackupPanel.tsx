import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { MaiBotBackupProgress, ServiceDescriptor } from "@shared/contracts";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/ui/surface";

/** Thin UI for the upstream OneKey archive transaction; no Core ZIP conversion. */
export function OfflineBackupPanel({ core, blocked }: { core?: ServiceDescriptor; blocked: boolean }): React.JSX.Element {
  const [operation, setOperation] = useState<"export" | "import" | null>(null);
  const [progress, setProgress] = useState<MaiBotBackupProgress | null>(null);
  const [result, setResult] = useState("");
  const [confirmRestore, setConfirmRestore] = useState(false);
  useEffect(() => window.maibotDesktop?.data.onMaiBotBackupProgress(setProgress), []);
  const stopped = !core?.managed && !["running", "starting", "stopping"].includes(core?.status ?? "stopped");
  const layoutProblem = core?.legacyDataToolsProblem;
  const unavailable = !stopped || blocked || operation !== null || Boolean(layoutProblem);
  const run = async (kind: "export" | "import"): Promise<void> => {
    if (unavailable) return;
    setConfirmRestore(false); setOperation(kind); setProgress(null); setResult("");
    try {
      const api = window.maibotDesktop?.data;
      const completed = kind === "export" ? await api?.exportMaiBotBackup() : await api?.importMaiBotBackup();
      if (completed) {
        const message = kind === "export" ? "OneKey 备份已完成" : "OneKey 还原已完成，原目录备份仍保留";
        setResult(message); toast.success(message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setResult(message); toast.error(message);
    } finally { setOperation(null); }
  };
  return <SettingsSection className="grid gap-3" aria-label="OneKey 离线备份与还原">
    <div>
      <p className="text-sm font-medium">OneKey 离线备份与还原</p>
      <p className="mt-1 text-xs text-muted-foreground">适用于旧版单Bot实例；操作前先停止 MaiBot Core。保存本实例 data/config，包含模型设置与聊天资料；不包含插件目录与 Python 环境。</p>
      <p className="mt-1 text-xs text-muted-foreground">此处支持 OneKey .tar.gz 格式。官方 ZIP 请在已验证的同版本 Core／Dashboard 资料管理页导入或导出；导入会替换所选内容，请先保留完整备份。下方 TEST 流程可另建独立实例。</p>
    </div>
    {layoutProblem ? <p className="text-xs text-muted-foreground" role="status">{layoutProblem}</p>
      : !stopped ? <p className="text-xs text-warning" role="status">MaiBot Core 正在运行，请先停止服务。</p> : null}
    <div className="flex flex-wrap gap-2">
      <Button disabled={unavailable} onClick={() => void run("export")} size="sm" variant="secondary">导出 OneKey 备份</Button>
      <Button disabled={unavailable} onClick={() => setConfirmRestore(true)} size="sm" variant="outline">还原 OneKey 备份</Button>
      {operation ? <Button onClick={() => void window.maibotDesktop?.data.cancelMaiBotBackupOperation()} size="sm" variant="outline">取消备份任务</Button> : null}
    </div>
    {confirmRestore ? <div className="grid gap-2 rounded border border-border p-3" role="alertdialog" aria-label="确认还原当前实例">
      <p className="text-xs">还原会替换当前实例的 data/config，原目录会保留为备份。请选择正确的 OneKey 备份包。</p>
      <div className="flex gap-2">
        <Button disabled={unavailable} onClick={() => void run("import")} size="sm">选择备份并还原</Button>
        <Button onClick={() => setConfirmRestore(false)} size="sm" variant="outline">返回</Button>
      </div>
    </div> : null}
    {operation && progress ? <p className="break-words text-xs" role="status">{Math.round(progress.percent)}% · {progress.detail}</p> : null}
    {result ? <p className="break-words text-xs" role="status">{result}</p> : null}
  </SettingsSection>;
}
