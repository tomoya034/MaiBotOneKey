import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePaths } from "../../shared/contracts";

export const MAIBOT_DEPLOYMENT_FILE = ".onekey-deployment.json";
/** Provenance of bundled offline agreements; does not select the installed Core version. */
export const MAIBOT_BUNDLED_AGREEMENTS_VERSION = "1.3.8";
export interface MaiBotDeployment {
  schema: 1;
  mode: "pypi";
  generation: string;
  packageVersion: string;
  installedAt: number;
  sourceUrl: string;
  previous?: { mode: "source" };
  snapshot?: string;
}

export function deploymentFile(root: string): string { return join(root, MAIBOT_DEPLOYMENT_FILE); }
export function validGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9-]{1,100}$/u.test(value);
}
function readDeploymentRecord(root: string): (MaiBotDeployment & Record<string, unknown>) | undefined {
  const path = deploymentFile(root);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("部署记录不是普通文件");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as MaiBotDeployment & Record<string, unknown>;
    const { schema, mode, generation, packageVersion, sourceUrl, installedAt } = record;
    if (schema !== 1 || mode !== "pypi" || !validGeneration(generation)
      || typeof packageVersion !== "string" || !packageVersion.trim()
      || typeof sourceUrl !== "string" || !Number.isFinite(installedAt)) {
      throw new Error("部署记录字段不完整");
    }
    return record;
  } catch (error) { throw new Error(`MaiBot 部署记录无效：${path}：${String(error)}`); }
}

export function readMaiBotDeployment(root: string): MaiBotDeployment | undefined {
  const record = readDeploymentRecord(root);
  if (!record) return undefined;
  const { schema, mode, generation, packageVersion, sourceUrl, installedAt, previous, snapshot } = record;
  return { schema, mode, generation, packageVersion, sourceUrl, installedAt, ...(previous?.mode === "source" ? { previous } : {}), ...(validGeneration(snapshot) ? { snapshot } : {}) };
}

const RECOVERY_FIELDS = new Set(["schema", "mode", "generation", "packageVersion", "sourceUrl", "installedAt", "previous", "snapshot"]);

export function readMaiBotRecoveryReferences(root: string): { active?: string; previous?: string; snapshot?: string } {
  const record = readDeploymentRecord(root);
  if (!record) return {};
  const unknownReferences = (): never => { throw new Error("部署记录包含无法识别的恢复引用，已保留原资源。"); };
  if (Object.keys(record).some((key) => !RECOVERY_FIELDS.has(key))) unknownReferences();
  const { snapshot } = record;
  if (snapshot !== undefined && !validGeneration(snapshot)) return unknownReferences();

  let previous: string | undefined;
  const prior: unknown = record.previous;
  if (prior !== undefined) {
    if (!prior || typeof prior !== "object" || Array.isArray(prior)) return unknownReferences();
    const previousRecord = prior as Record<string, unknown>;
    if (previousRecord.mode === "source" && Object.keys(previousRecord).length === 1) {
      return { active: record.generation, snapshot };
    }
    if (previousRecord.mode !== "pypi" || !validGeneration(previousRecord.generation)
      || typeof previousRecord.packageVersion !== "string" || !previousRecord.packageVersion.trim()
      || Object.keys(previousRecord).some((key) => !["mode", "generation", "packageVersion"].includes(key))) {
      return unknownReferences();
    }
    previous = previousRecord.generation;
  }
  return { active: record.generation, previous, snapshot };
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
