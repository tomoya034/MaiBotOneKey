import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, basename, dirname } from "node:path";
import { parse, stringify } from "smol-toml";
import type { RuntimePaths } from "../../shared/contracts";
import type { PythonDependencyManager } from "./python-dependency-manager";
import { maiBotEnvironmentRoot, type MaiBotDeployment, type MaiBotWorkspace } from "./maibot-deployment-state";
import { readManagedWorkspaceFromCopy } from "./macos-workspace-layout";
import { assertNoPendingWorkspaceConfig, relocateWorkspaceMigrationBackups } from "./macos-workspace-migration";
import { startMacCandidateHost } from "./macos-candidate-host";
import { createLiveWorkspaceVerifier } from "./macos-live-workspace-health";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";
import { macDashboardVersion, type CompatibilityTarget } from "./macos-compatibility-policy";
import { initializationCommand } from "./maibot-initialization-command";
import { readCoreNoticeReview, coreNoticeReviewed } from "./core-notice-review";

export async function checkMacWorkspace(paths: RuntimePaths, python: PythonDependencyManager, state: Pick<MaiBotDeployment, "packageVersion" | "dashboardVersion" | "workspace">,
  sdk: string, mode: "check" | "check-before" = "check", snapshot?: string, signal?: AbortSignal): Promise<void> {
  if (!state.workspace) throw new Error("缺少已验证的宿主能力与Bot清单");
  await python.execute(["-I", join(paths.runtimeRoot, "../macos-update/verify-workspace.py"), mode, paths.maibotRoot, state.packageVersion, state.dashboardVersion!, sdk,
    JSON.stringify({ bots: state.workspace.bots, dataSchema: state.workspace.dataSchema ?? 48 }), ...(snapshot ? [snapshot] : [])], () => {}, signal);
}

/** The workspace branch of MacSafeUpdate's candidate validation. Core's own
 * host-list opens/adopts/migrates the private copy. No live root is passed to it.
 */
export async function verifyMacWorkspaceCandidate(paths: RuntimePaths, python: PythonDependencyManager, before: MaiBotDeployment | undefined,
  target: CompatibilityTarget, version: string, signal: AbortSignal): Promise<MaiBotWorkspace> {
  const root = paths.maibotRoot, live = join(root, "../../../.."), snapshot = join(root, "../snapshot");
  await assertNoPendingWorkspaceConfig(root);
  try { await python.execute(initializationCommand(version, root), () => {}, signal); }
  catch (error) { await writeFile(join(root, "onekey-migration.private.log"), String(error), { mode: 0o600 }); throw new Error("候选工作区迁移失败；原资料未修改，诊断保留于交易私人日志"); }
  const bots = await readManagedWorkspaceFromCopy(root, python.getPythonPath());
  const workspace: MaiBotWorkspace = { schema: 1, kind: "host-bots-v1", hostApi: 1, sdkVersion: target.sdkVersion!, dataSchema: target.dataSchema ?? 48, bots: bots.map(bot => ({ id: bot.id, directory: relative(root, bot.root) || ".", desiredState: bot.desiredState })) };
  const dashboardVersion = macDashboardVersion(target);
  const features = JSON.parse((await python.execute(["-I", join(paths.runtimeRoot, "../macos-update/verify-workspace.py"), "features", root, version, dashboardVersion, target.sdkVersion!, JSON.stringify({ bots: workspace.bots, dataSchema: workspace.dataSchema })], () => {}, signal)).join("\n")) as {hostApi:number;registrySchema:number;dataSchema:number;terms:Record<string,string>;agreements:{EULA_AGREE:string;PRIVACY_AGREE:string}};
  if (features.hostApi !== 1 || features.registrySchema !== 1 || features.dataSchema !== workspace.dataSchema) throw new Error("候选Host／Registry／资料版本与相容组合不符");
  let changedNotices = false;
  for (const name of ["EULA.md", "PRIVACY.md"]) {
    let path = before ? maiBotEnvironmentRoot(live, before.generation) : join(paths.runtimeRoot, "../maibot");
    for (const part of before ? ["lib", "python3.13", "site-packages", "src", "_resources", name] : [name]) { path = join(path, part); if ((await lstat(path)).isSymbolicLink()) throw new Error("原条款资源指向外部位置"); }
    if (createHash("sha256").update(await readFile(path)).digest("hex") !== features.terms[name]) changedNotices = true;
  }
  if (changedNotices) {
    const review = await readCoreNoticeReview(paths.userDataRoot);
    if (!review || review.version !== version || review.context?.transactionId !== basename(dirname(root)) ||
        review.context.instanceId !== paths.activeInstanceId || review.context.coreSha256 !== target.coreSha256 ||
        review.documents.some(d => createHash("sha256").update(d.content).digest("hex") !== features.terms[d.fileName]) ||
        !await coreNoticeReviewed(paths.userDataRoot, review.digest)) throw new Error("候选须知与本次GUI确认或官方套件来源不符；未启动候选Core");
  }
  await checkMacWorkspace(paths, python, {packageVersion:version,dashboardVersion,workspace}, target.sdkVersion!, "check-before", undefined, signal);
  const file = join(root, "host/config.toml"); let original = await readFile(file);
  const config = parse(original.toString()), webui = config.webui as Record<string, any>;
  if (!webui || webui.ssl_certfile || webui.ssl_keyfile) throw new Error("候选验证暂不支持外部TLS凭证配置，保留原环境");
  const server = createServer();
  await new Promise<void>((resolve,reject) => {server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const port = (server.address() as {port:number}).port; await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  webui.hosts = ["127.0.0.1"]; webui.port = port; webui.public_base_url = "";
  if (!before) original = Buffer.from(stringify(config)); // Fresh owned listener; no old endpoint to preserve.
  await writeFile(file, stringify(config));
  let host: Awaited<ReturnType<typeof startMacCandidateHost>> | undefined, stopped = false;
  try {
    host = await startMacCandidateHost(root, python.getPythonPath(), {version,environment:python.getPythonEnvRoot(),agreementEnv:features.agreements,signal});
    const verify = createLiveWorkspaceVerifier(paths,()=>`http://127.0.0.1:${port}`,async()=>bots);
    const deadline = Date.now()+120000; let healthy = false, last = "尚未就绪";
    while (Date.now()<deadline) {
      signal.throwIfAborted(); host.assertRunning();
      try {await host.assertOwnedListener(port);await verify(version);healthy=true;break;} catch(error) {last=String(error);}
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    if (!healthy) throw new Error(`候选Host／Bot未通过完整健康检查：${last}`);
    host.assertRunning(); await host.stop(); stopped = true;
  } finally {
    if (host && !stopped) { await host.stop(); stopped = true; }
    if (!host) stopped = true;
    if (stopped) await withMacWorkspaceStopped([root],python.getPythonPath(),async lease=>{lease.assertHeld();await writeFile(file,original);});
  }
  await checkMacWorkspace(paths,python,{packageVersion:version,dashboardVersion,workspace},target.sdkVersion!,"check",before ? snapshot : undefined,signal);
  await relocateWorkspaceMigrationBackups(root,live,bots);
  const legacy = join(root,"data/.onekey-runtime.json");
  try {
    const paired = JSON.parse(await readFile(legacy,"utf8"));
    if (!before || paired.generation !== before.generation || paired.coreVersion !== before.packageVersion || paired.managerApi !== 1) throw new Error("旧配对记录身分不符，未移除");
    await rm(legacy);
  } catch(error) {if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  return workspace;
}
