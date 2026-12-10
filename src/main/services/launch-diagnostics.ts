import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePaths } from "../../shared/contracts";
import { activePythonEnvironmentRoot, readMaiBotDeployment } from "./maibot-deployment-state";

/** Local identity/provenance only. Never log argv, tokens, config contents or chat data. */
export function recordLaunch(paths: RuntimePaths, identity: { version: string; appPath: string; name: string }): void {
  let deployment: unknown, deploymentError: string | undefined, pythonRoot: string | undefined;
  try { const state = readMaiBotDeployment(paths.maibotRoot); deployment = state && { generation: state.generation, packageVersion: state.packageVersion, installedAt: state.installedAt }; pythonRoot = activePythonEnvironmentRoot(paths); }
  catch (error) { deploymentError = String(error); }
  let bundleId: string | undefined;
  try { bundleId = readFileSync(join(paths.appBundleRoot!, "Contents", "Info.plist"), "utf8").match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u)?.[1]; } catch { /* Non-mac/development */ }
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  mkdirSync(paths.logsRoot, { recursive: true });
  appendFileSync(join(paths.logsRoot, "launch-identity.jsonl"), JSON.stringify({ at: new Date().toISOString(), pid: process.pid,
    ...identity, bundleId, bundleRoot: paths.appBundleRoot, execPath: process.execPath, realExecPath: canonical(process.execPath),
    resourcesPath: process.resourcesPath, translocated: process.execPath.includes("/AppTranslocation/"),
    qaOverridePresent: Boolean(process.env.MAIBOT_ONEKEY_DATA_ROOT), qaOverride: process.env.MAIBOT_ONEKEY_DATA_ROOT,
    registryPath: paths.instanceRegistryRoot && join(paths.instanceRegistryRoot, "instances.json"),
    activeInstanceId: paths.activeInstanceId, settingsRoot: paths.userDataRoot, resourceRoot: paths.resourceRoot,
    coreRoot: paths.maibotRoot, pythonRoot, deployment, deploymentError }) + "\n", { mode: 0o600 });
}

export function recordDeploymentEvent(paths: RuntimePaths, event: string, detail?: object): void {
  try {
    const root = paths.logsRoot ?? join(paths.userDataRoot, "logs");
    mkdirSync(root, { recursive: true });
    appendFileSync(join(root, "deployment-events.jsonl"), JSON.stringify({ at: new Date().toISOString(), pid: process.pid,
      instanceId: paths.activeInstanceId, event, ...detail }) + "\n", { mode: 0o600 });
  } catch { /* Diagnostics cannot invalidate installation or its atomic commit. */ }
}
