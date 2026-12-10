import { expect, test } from "bun:test";
import type { LauncherUpdateInfo } from "../../src/shared/contracts";
import { launcherUpdateCheckFeedback } from "../../src/renderer/src/lib/launcher-update-status";

const base: LauncherUpdateInfo = { currentVersion:"0.1.0-alpha.5", available:false, checkedAt:0, source:"unit fixture" };

test("an unconfigured manual Mac update source cannot report that the installed App is latest", () => {
  expect(launcherUpdateCheckFeedback({ ...base, manualUpdateOnly:true }))
    .toEqual({ tone:"info", message:"此版本需手动替换 App 更新，尚未配置自动更新源" });
  expect(launcherUpdateCheckFeedback({ ...base, manualUpdateOnly:true, available:true, latestTag:"stale release" }).tone).toBe("info");
});

test("a real release query keeps latest, new release and missing-platform feedback distinct", () => {
  expect(launcherUpdateCheckFeedback(base)).toEqual({ tone:"success", message:"启动器已是最新版本" });
  expect(launcherUpdateCheckFeedback({ ...base, available:true, latestTag:"0.9.3" }).message).toBe("发现新版本 0.9.3");
  expect(launcherUpdateCheckFeedback({ ...base, latestTag:"0.9.3", latestAssetUnavailable:true }).message)
    .toBe("最新版本 0.9.3 暂无当前平台安装包");
});

test("an older downloadable release retains the official fallback notice", () => {
  expect(launcherUpdateCheckFeedback({ ...base, available:true, latestTag:"0.9.3", downloadTag:"0.9.2", latestAssetUnavailable:true }).message)
    .toBe("最新版本 0.9.3 暂无当前平台安装包，可下载 0.9.2");
});
