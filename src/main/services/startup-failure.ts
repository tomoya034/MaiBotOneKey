import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** macOS must finish native app startup before presenting a fatal modal.
 * Keep the original error and nonzero exit even if readiness or reporting fails.
 */
export function presentFatalStartupError(error: unknown, hooks: {
  platform: NodeJS.Platform;
  ready: boolean;
  whenReady(): Promise<unknown>;
  report(error: unknown): void;
  exit(code: number): void;
}): Promise<void> {
  const finish = () => {
    try { hooks.report(error); }
    finally { hooks.exit(1); }
  };
  if (hooks.platform === "darwin" && !hooks.ready) return hooks.whenReady().then(finish, finish);
  finish();
  return Promise.resolve();
}

export function describeStartupFailure(error: unknown, platform: NodeJS.Platform = process.platform): { title: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const failure = error as NodeJS.ErrnoException | null | undefined;
  if (failure?.code !== "EPERM" && failure?.code !== "EACCES") {
    return { title: "MaiBot OneKey 启动失败", message };
  }
  const path = typeof failure.path === "string" ? `\n无法访问的位置：\n${failure.path}\n` : "";
  const steps = platform === "darwin" ? [
    "1. 正常退出其他 MaiBot OneKey，在活动监视器确认相同启动器没有残留进程，再重新打开。",
    "2. 在 Finder 的“显示简介 → 共享与权限”中，检查当前账户对所选资料目录是否有读取与写入权限。",
    "3. 查看系统设置中与所选资料目录有关的访问拒绝记录；保留原配置与资料后处理实际权限问题，不要关闭 Gatekeeper 或 SIP。",
  ] : [
    "1. 关闭其他 MaiBot OneKey 启动器，在任务管理器中确认没有残留启动器进程，再重新打开。",
    "2. 检查 Windows 安全中心或其他安全软件的拦截记录，确认是否阻止了启动器访问上述位置。",
    "3. 在该文件或目录的“属性 → 安全”中，确认当前账户具有所需的读取、写入和修改权限。",
    "4. 可临时尝试“以管理员身份运行”辅助排查；若这样可以启动，请修复权限后恢复普通方式运行。",
  ];
  return {
    title: "MaiBot OneKey 无法访问所需文件或目录",
    message: [
      "系统拒绝了启动器访问所需文件或目录。为避免配置写入失败，启动已停止。",
      path,
      "可能原因：当前账户缺少访问权限、安全软件拦截，或文件被其他进程占用。仅凭此错误无法确定具体原因。",
      "建议按顺序尝试：",
      ...steps,
      "请勿直接删除配置目录或实例数据。处理后重新打开启动器即可重试。",
      `\n技术详情：${message}`,
    ].filter(Boolean).join("\n\n"),
  };
}

/** Logging must never hide the original failure, including when the profile is inaccessible. */
export function writeStartupFailureLog(error: unknown, roots: string[]): string {
  const details = error instanceof Error ? error.stack ?? error.message : String(error);
  const failures: string[] = [];
  for (const root of new Set(roots)) {
    try {
      mkdirSync(root, { recursive: true });
      const path = join(root, "desktop.log");
      appendFileSync(path, `[${new Date().toISOString()}] [system] 启动失败: ${details}\n${failures.join("\n")}\n`);
      return `${failures.length ? "常规日志不可写，诊断日志已保存到备用位置" : "诊断日志"}：${path}`;
    } catch (logError) {
      failures.push(`日志写入失败（${root}）：${String(logError)}`);
    }
  }
  return `诊断日志无法保存，可截图保留此提示。\n${failures.join("\n")}`;
}
