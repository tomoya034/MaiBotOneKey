import { useEffect, useState } from "react";
import type { CoreImportPreview, CoreImportProgress, CoreImportResult, ServiceDescriptor } from "@shared/contracts";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/ui/surface";

export function CoreArchiveImportPanel({ core, blocked }: { core?: ServiceDescriptor; blocked: boolean }) {
  const [preview, setPreview] = useState<CoreImportPreview | null>(null);
  const [progress, setProgress] = useState<CoreImportProgress | null>(null);
  const [result, setResult] = useState<CoreImportResult | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const api = window.maibotDesktop?.data;
  useEffect(() => api?.onCoreImportProgress(setProgress), [api]);
  const stopped = !core?.managed && !["running", "starting", "stopping"].includes(core?.status ?? "stopped");
  const select = async () => {
    setBusy(true); setError(""); setResult(null); setProgress(null);
    try { setPreview(await api!.inspectCoreArchive()); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const run = async () => {
    if (!preview) return;
    setBusy(true); setError(""); setResult(null);
    try { setResult(await api!.importCoreArchiveToNewTest(preview.token)); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); setPreview(null); }
  };
  return <SettingsSection className="grid gap-3" aria-label="官方 ZIP 匯入新的 TEST">
    <div><p className="text-sm font-medium">官方 ZIP 匯入新的 TEST · 實驗性驗收</p>
      <p className="mt-1 text-xs text-muted-foreground">先停止全部服務。從與封存同版本、已審查的原生 Core／Dashboard 環境建立獨立 TEST，使用官方 Host Transfer 匯入資料。完成前不登記成功實例。</p>
    </div>
    {!stopped && <p role="status" className="text-xs">請先停止 Core／Host／Bot。</p>}
    <div><Button size="sm" variant="outline" disabled={!api || !stopped || blocked || busy} onClick={() => void select()}>選擇官方 ZIP 並預檢</Button></div>
    {preview && <div className="grid gap-2 rounded border border-border p-3 text-xs" role="region" aria-label="封存預檢摘要">
      <p>來源：Core {preview.sourceCore} · Bot {preview.botName} · 官方格式 v{preview.formatVersion}</p>
      <p>{preview.files} 檔案 · {preview.bytes} bytes · SHA-256：<span className="break-all">{preview.sha256}</span></p>
      <p>訊息 {preview.database.messages} · Session {preview.database.sessions} · Schema {preview.database.schema} · integrity {preview.database.integrity}</p>
      <p>供應商：{preview.providers.join("、")}；插件：{preview.plugins.join("、")}</p>
      <p>目前原生 Core：{preview.targetCore}；{preview.compatible ? "版本組合相容" : "請先準備與封存同版本的已審查 Core／Dashboard 組合"}</p>
      {preview.warnings.map(w => <p key={w}>{w}</p>)}
      <p>確認後執行可信來源的插件，並在新 TEST 啟停 Host／Bot。聊天歷史的 Dashboard 顯示須另行驗收。</p>
      <Button size="sm" disabled={busy || blocked || !stopped || !preview.compatible} onClick={() => void run()}>確認建立新的 TEST 並匯入</Button>
    </div>}
    {busy && <Button size="sm" variant="outline" onClick={() => void api?.cancelCoreImport()}>取消並回復匯入</Button>}
    {progress && <p role="status" className="text-xs">{progress.percent}% · {progress.detail}（{progress.phase}）</p>}
    {error && <p role="alert" className="break-words text-xs">{error}</p>}
    {result && <div role="status" className="grid gap-1 break-words text-xs"><p>TEST 已建立，資料與服務驗證完成：{result.messages} 則訊息、{result.sessions} 個 Session，schema {result.schema}／integrity {result.integrity}。</p><p>{result.root}</p><p>Bot：{result.botId}。在實例管理切換 TEST 後檢查歷史資料。{result.guiHistory}。</p><p>快照與交易：{result.transaction}</p></div>}
  </SettingsSection>;
}
