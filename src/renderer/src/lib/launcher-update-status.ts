import type { LauncherUpdateInfo } from "@shared/contracts";

export function launcherUpdateCheckFeedback(update: LauncherUpdateInfo): { tone: "success" | "info"; message: string } {
  if (update.manualUpdateOnly) return { tone:"info", message:"此版本需手动替换 App 更新，尚未配置自动更新源" };
  const latest = update.latestTag ?? update.latestVersion ?? "";
  const downloadable = update.downloadTag ?? update.downloadVersion ?? latest;
  return { tone: "success", message: update.available
    ? update.latestAssetUnavailable && latest !== downloadable
      ? `最新版本 ${latest} 暂无当前平台安装包，可下载 ${downloadable}`
      : `发现新版本 ${latest}`
    : update.latestAssetUnavailable
      ? `最新版本 ${latest} 暂无当前平台安装包`
      : "启动器已是最新版本" };
}
