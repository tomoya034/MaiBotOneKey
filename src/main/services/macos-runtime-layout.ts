import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { macSingleBotLayoutProblem } from "./macos-data-layout";
import { parseMaiBotWorkspace, readMaiBotDeployment, type MaiBotDeployment, type MaiBotWorkspace } from "./maibot-deployment-state";

export interface MacDataPairing { schema: 1; generation: string; coreVersion: string; dashboardVersion: string; dashboardPatchCommit?: string; managerApi: 1 | 2; instanceId?: string; workspace?: MaiBotWorkspace }
export function workspaceDeployment(state: MaiBotDeployment | undefined): boolean { return Boolean(state?.managerApi === 2 && state.workspace); }
export function readMacDataPairing(root: string): MacDataPairing | undefined {
  for (const name of ["host", "data"]) {
    const path = join(root, name);
    try { const info = lstatSync(path); if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("配对资料目录包含外部链接或不受支持的类型"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const host = join(root, "host/.onekey-runtime.json"), legacy = join(root, "data/.onekey-runtime.json");
  const file = existsSync(host) ? host : legacy;
  if (!existsSync(file)) return;
  if (lstatSync(file).isSymbolicLink() || !lstatSync(file).isFile()) throw new Error("资料配对记录不是独立档案");
  const p = JSON.parse(readFileSync(file, "utf8")) as MacDataPairing;
  if (p.schema !== 1 || !/^[a-zA-Z0-9-]{1,100}$/u.test(p.generation) || !p.coreVersion || !p.dashboardVersion || ![1, 2].includes(p.managerApi)) throw new Error("资料与环境配对记录无效，禁止猜测 generation");
  if (p.managerApi === 2) {
    parseMaiBotWorkspace(p.workspace);
    if (file !== host || !/^1\.4\.\d+$/u.test(p.coreVersion) || existsSync(legacy)) throw new Error("宿主资料配对位置或格式不符");
  } else if (file !== legacy || p.workspace) throw new Error("单Bot资料配对位置不符");
  return p;
}

/** Format needs an attested deployment/pair and real registry/config files.
 * Merely seeing a version string or host/ directory cannot select this path.
 */
export function macManagedLayoutProblem(root: string, state?: MaiBotDeployment): string | undefined {
  try {
    try {lstatSync(join(root,"MOVED_TO_WORKSPACE.txt"));return "此Bot已移往其他工作区，禁止在旧目录启动或恢复。";}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
    state ??= readMaiBotDeployment(root);
    if (!workspaceDeployment(state)) return macSingleBotLayoutProblem(root);
    parseMaiBotWorkspace(state!.workspace);
    for (const name of ["host", "host/config.toml", "host/webui.json", "host/registry.sqlite3", "host/.onekey-runtime.json"]) {
      const p = join(root, name), info = lstatSync(p);
      if (info.isSymbolicLink() || (name === "host" ? !info.isDirectory() : !info.isFile())) return "宿主必要资料缺失或包含外部链接；禁止启动或猜测重装。";
    }
    const pair = readMacDataPairing(root);
    if (!pair || pair.managerApi !== 2 || pair.generation !== state!.generation || pair.coreVersion !== state!.packageVersion || pair.dashboardVersion !== state!.dashboardVersion || pair.workspace?.sdkVersion!==state!.workspace?.sdkVersion || (pair.workspace?.dataSchema ?? 48) !== (state!.workspace?.dataSchema ?? 48)) return "宿主资料与部署 generation 不配对，需受控恢复。";
    if (!readFileSync(join(root, "host/registry.sqlite3")).subarray(0,16).equals(Buffer.from("SQLite format 3\0"))) return "宿主Registry档案格式无效。";
    return undefined;
  } catch { return "宿主部署、Registry或配对资料不完整；请保留整个实例并从GUI修复。"; }
}
export function readMacHostEndpoint(root: string): { host: string; port: number; url: string; sourcePath: string } {
  const sourcePath = join(root, "host/config.toml"), info = lstatSync(sourcePath);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("宿主HTTP设定不是独立档案");
  const doc = parseToml(readFileSync(sourcePath, "utf8")), w = doc.webui as Record<string, unknown>;
  if (!w || w.enabled === false || !Array.isArray(w.hosts) || !w.hosts.length || !Number.isInteger(w.port) || Number(w.port) < 1 || Number(w.port) > 65535) throw new Error("宿主HTTP设定无效或已停用");
  const hosts = w.hosts as unknown[], host = hosts.some(x => x === "127.0.0.1" || x === "0.0.0.0" || x === "localhost") ? "127.0.0.1" : hosts.some(x => x === "::1" || x === "::") ? "::1" : undefined;
  if (!host) throw new Error("宿主未配置可验证的本机监听地址");
  const url = `${w.ssl_certfile ? "https" : "http"}://${host === "::1" ? "[::1]" : host}:${w.port}`;
  return { host, port: Number(w.port), url, sourcePath };
}
