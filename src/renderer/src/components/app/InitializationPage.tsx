import type { ReactNode } from "react";
import { Copy, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { maiBotUpdateErrorSummary } from "@shared/maibot-update-error";
import { Button } from "@/components/ui/button";
import { LogPanel } from "@/components/ui/log-panel";
import { Progress } from "@/components/ui/progress";
import { StatusLight } from "@/components/ui/status-light";
import type { StartupDownloadProgress } from "@/lib/initialization-status";
import { MillenniumComputer } from "./MillenniumStatusPanel";
import "@/styles/initialization-page.css";
import "@/styles/startup-transition.css";

export interface InitializationPageProps {
  status: string;
  progress: number;
  download?: StartupDownloadProgress;
  active: boolean;
  error?: string | null;
  sourceSelector: ReactNode;
  logs: readonly { id: string; message: string }[];
  actions?: ReactNode;
}

/** A full startup page: the shell owns its titlebar; this owns preparation only. */
export function InitializationPage({ status, progress, download, active, error, sourceSelector, logs, actions }: InitializationPageProps): React.JSX.Element {
  // pip reports individual files, not total installation progress.
  const barValue = download ? null : Math.round(progress);
  const summary = error && maiBotUpdateErrorSummary(error);
  const details = error?.match(/\n\n技术详情：([\s\S]*)/u)?.[1].trim();
  return (
    <main className="initialization-page flex min-h-0 flex-1 overflow-y-auto p-5" aria-labelledby="initialization-title">
      <div className="m-auto grid w-full max-w-xl gap-5 py-5">
        <div className="initialization-computer mil-launch mx-auto w-full">
          <MillenniumComputer phase={error ? "error" : progress >= 90 ? "linking" : "booting"} />
        </div>
        <div className="flex items-center justify-between gap-4">
          <h1 id="initialization-title" className="text-xl font-semibold">准备麦麦运行环境</h1>
          {sourceSelector ? <div className="startup-source shrink-0">{sourceSelector}</div> : null}
        </div>
        <section aria-label="运行环境准备进度" className="grid gap-3">
          <div className="flex items-center justify-between gap-3 text-sm">
            <div className="flex min-w-0 items-center gap-2" role="status" aria-live="polite">
              <StatusLight decorative status={error ? "error" : active ? "mixed" : "off"} />
              <span className="truncate" title={status}>{error ? "准备失败" : status}</span>
            </div>
            <span className="shrink-0 font-mono text-xs tabular-nums" title={download?.label}>
              {download ? `${download.label}${download.percent === null ? "" : ` (${download.percent}%)`}` : `${barValue}%`}
            </span>
          </div>
          <Progress aria-label="运行环境准备进度" variant="framed" value={barValue} />
        </section>
        <LogPanel aria-label="安装日志" entries={logs} />
        {summary ? (
          <section aria-label="错误详情" className="min-w-0 space-y-2 border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
            <div className="flex items-start justify-between gap-3">
              <div role="alert" className="flex min-w-0 items-start gap-2 leading-relaxed">
                <ShieldAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{summary}</span>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(details ? `${summary}\n\n技术详情：${details}` : summary);
                  toast.success("已复制错误详情");
                } catch {
                  toast.error("复制失败，可选中错误详情手动复制");
                }
              }}>
                <Copy />复制错误
              </Button>
            </div>
            {details ? <details key={error}>
              <summary className="cursor-pointer">查看技术详情（可选择并复制）</summary>
              <pre tabIndex={0} aria-label="完整错误信息" className="mt-2 max-h-[min(8rem,20vh)] overflow-auto overscroll-contain whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">{details}</pre>
            </details> : null}
          </section>
        ) : null}
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </main>
  );
}
