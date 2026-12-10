import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { InitManager } from "../../src/main/services/init-manager";
import { ServiceManager } from "../../src/main/services/service-manager";
import { OfflineBackupPanel } from "../../src/renderer/src/components/app/OfflineBackupPanel";
import type { RuntimePaths } from "../../src/shared/contracts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-backup-ui-"));
  const paths = Object.fromEntries(["installRoot", "runtimeRoot", "pythonEnvRoot", "logsRoot", "maibotRoot", "napcatRoot", "snowlumaRoot", "userDataRoot", "bundledModulesRoot"]
    .map(key => [key, join(root, key)])) as unknown as RuntimePaths;
  await mkdir(join(paths.maibotRoot, "data"), { recursive: true });
  await writeFile(join(paths.maibotRoot, "data", "retained.txt"), "retained synthetic data");
  const init = new InitManager(paths, "darwin");
  const manager = new ServiceManager(paths, init,
    { append() {}, getServiceLogPath: () => join(root, "test.log") } as any,
    Object.assign(new EventEmitter(), { list: () => [] }) as any);
  const render = () => renderToStaticMarkup(<OfflineBackupPanel core={manager.snapshot().find(s => s.id === "maibot")} blocked={false} />);
  return { root, paths, init, manager, render, dispose: async () => {
    // No process exists in this rendering fixture. Retire its synthetic pointer
    // before dispose, which otherwise invokes the real workspace stop verifier.
    await rm(join(paths.maibotRoot, ".onekey-deployment.json"), { force: true });
    manager.dispose(); await rm(root, { recursive: true, force: true });
  } };
}

for (const layout of ["missing-deployment", "stale-legacy-deployment", "host-bots-deployment", "deployment-only"] as const) {
  test(`stopped ${layout} refuses legacy backup in both the backend and rendered controls`, async () => {
    const f = await fixture();
    try {
      if (layout !== "deployment-only") await mkdir(join(f.paths.maibotRoot, "host"));
      if (layout !== "missing-deployment") {
        const workspace = layout === "host-bots-deployment" || layout === "deployment-only" ? { schema: 1, kind: "host-bots-v1", hostApi: 1, sdkVersion: "2.23.0", dataSchema: 63,
          bots: [{ id: "a".repeat(32), directory: "bots/" + "a".repeat(32), desiredState: "running" }] } : undefined;
        await writeFile(join(f.paths.maibotRoot, ".onekey-deployment.json"), JSON.stringify({ schema: 1, mode: "pypi", generation: "synthetic", packageVersion: workspace ? "1.4.9" : "1.3.19",
          dashboardVersion: "1.10.9", managerApi: workspace ? 2 : 1, workspace, sourceUrl: "synthetic", installedAt: 0 }));
      }
      await expect(f.init.exportMaiBotBackup(join(f.root, "refused.tar.gz"), "synthetic")).rejects.toThrow("宿主工作区");
      const html = f.render();
      expect(html).toContain("宿主工作区");
      expect(html).toContain("官方Dashboard");
      expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
      expect(html).not.toContain("正在运行，请先停止");
      expect(existsSync(join(f.root, "refused.tar.gz"))).toBe(false);
      expect(await readFile(join(f.paths.maibotRoot, "data", "retained.txt"), "utf8")).toBe("retained synthetic data");
    } finally { await f.dispose(); }
  });
}

test("stopped legacy single-Bot keeps enabled backup controls and the actual export", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.paths.maibotRoot, "config"));
    const html = f.render();
    expect(html).not.toContain("宿主工作区");
    expect(html.match(/<button[^>]*disabled=""/g) ?? []).toHaveLength(0);
    await f.init.exportMaiBotBackup(join(f.root, "legacy.tar.gz"), "synthetic");
    expect(existsSync(join(f.root, "legacy.tar.gz"))).toBe(true);
  } finally { await f.dispose(); }
});
