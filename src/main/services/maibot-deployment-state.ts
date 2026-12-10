import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePaths } from "../../shared/contracts";
import { MAC_UPDATE_API } from "./macos-update-capability";

export interface MaiBotWorkspace {
  schema: 1;
  kind: "host-bots-v1";
  hostApi: 1;
  sdkVersion: string;
  /** Older API2 records describe schema 48. */
  dataSchema?: number;
  bots: Array<{ id: string; directory: string; desiredState: "running" | "stopped" }>;
}
export function parseMaiBotWorkspace(input: unknown): MaiBotWorkspace {
  const w = input as MaiBotWorkspace;
  if (!w || w.schema !== 1 || w.kind !== "host-bots-v1" || w.hostApi !== 1 || typeof w.sdkVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(w.sdkVersion) || !Array.isArray(w.bots) || !w.bots.length || w.bots.length > 1000) throw new Error("宿主工作区能力记录无效");
  if (w.dataSchema !== undefined && (!Number.isSafeInteger(w.dataSchema) || w.dataSchema < 1 || w.dataSchema > 1000000)) throw new Error("宿主资料版本记录无效");
  const ids = new Set<string>(), paths = new Set<string>();
  for (const b of w.bots) {
    if (!b || typeof b.id !== "string" || !/^[a-f0-9]{32}$/u.test(b.id) || ![".", `bots/${b.id}`].includes(b.directory) || !["running", "stopped"].includes(b.desiredState) || ids.has(b.id) || paths.has(b.directory)) throw new Error("宿主工作区Bot记录无效");
    ids.add(b.id); paths.add(b.directory);
  }
  return w;
}

export const MAIBOT_DEPLOYMENT_FILE = ".onekey-deployment.json";
/** Provenance of bundled offline agreements; does not select the installed Core version. */
export const MAIBOT_BUNDLED_AGREEMENTS_VERSION = "1.4.3";
export interface MaiBotEnvironment {
  mode: "pypi";
  generation: string;
  packageVersion: string;
}
export interface MaiBotDeployment extends MaiBotEnvironment {
  schema: 1;
  installedAt: number;
  sourceUrl: string;
  previous?: MaiBotEnvironment | { mode: "source" };
  snapshot?: string;
  managerApi?: number;
  dashboardVersion?: string;
  compatibilityPolicy?: { serial: number; digest: string };
  updateTransaction?: string;
  workspace?: MaiBotWorkspace;
}

export function deploymentFile(root: string): string { return join(root, MAIBOT_DEPLOYMENT_FILE); }
export function validGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9-]{1,100}$/u.test(value);
}
export function readMaiBotDeployment(root: string): MaiBotDeployment | undefined {
  const path = deploymentFile(root);
  try {const info=lstatSync(path);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1)throw new Error("部署记录不是独立档案");}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}
  try {
    return parseMaiBotDeployment(JSON.parse(readFileSync(path, "utf8")), MAC_UPDATE_API);
  } catch (error) { throw new Error(`MaiBot 部署记录无效：${path}：${String(error)}`); }
}
/** Share record validation with recovery; a journal's old pointer has the same contract. */
export function parseMaiBotDeployment(input: unknown, supportedManagerApi: 1 | 2 = 1): MaiBotDeployment {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("部署记录字段不完整");
    const value = input as MaiBotDeployment;
    if (value.schema !== 1 || value.mode !== "pypi" || !validGeneration(value.generation)
      || typeof value.packageVersion !== "string" || !value.packageVersion.trim()
      || typeof value.sourceUrl !== "string" || !Number.isFinite(value.installedAt)
      || (value.managerApi !== undefined && (!Number.isInteger(value.managerApi) || value.managerApi < 1 || value.managerApi > supportedManagerApi))
      || (value.snapshot !== undefined && !validGeneration(value.snapshot))
      || (value.updateTransaction !== undefined && !validGeneration(value.updateTransaction))
      || (value.previous !== undefined && value.previous.mode !== "source" &&
        (value.previous.mode !== "pypi" || !validGeneration(value.previous.generation) || typeof value.previous.packageVersion !== "string" || !value.previous.packageVersion.trim()))) {
      throw new Error("部署记录字段不完整");
    }
    if (value.workspace !== undefined) {
      parseMaiBotWorkspace(value.workspace);
      if (value.managerApi !== 2 || !/^1\.4\.\d+$/u.test(value.packageVersion)) throw new Error("宿主能力与部署版本不配对");
    } else if (value.managerApi === 2) throw new Error("宿主部署缺少已验证能力记录");
    return value;
}
export function isMaiBotPackageMode(paths: RuntimePaths): boolean {
  if (paths.maibotDevMode) return paths.maibotDevMode === "pypi";
  return Boolean(readMaiBotDeployment(paths.maibotRoot)) || !existsSync(join(paths.maibotRoot, "bot.py"));
}
export function maiBotEnvironmentRoot(root: string, generation: string): string {
  if (!validGeneration(generation)) throw new Error("无效的 Python 环境标识");
  return join(root, ".onekey", "environments", generation);
}
export function activePythonEnvironmentRoot(paths: RuntimePaths): string {
  if (paths.maibotDevMode === "source") return paths.pythonEnvRoot;
  const deployment = readMaiBotDeployment(paths.maibotRoot);
  return deployment ? maiBotEnvironmentRoot(paths.maibotRoot, deployment.generation) : paths.pythonEnvRoot;
}
