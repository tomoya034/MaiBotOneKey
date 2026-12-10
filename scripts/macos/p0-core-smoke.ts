import { mkdtemp, mkdir, writeFile, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { RuntimePaths } from "../../src/shared/contracts";
import { MaiBotDeploymentManager } from "../../src/main/services/maibot-deployment-manager";
import { InitManager } from "../../src/main/services/init-manager";
import { SourceSettingsManager } from "../../src/main/services/source-settings-manager";

async function main() {
const root = await realpath(await mkdtemp(join(tmpdir(), "OneKey 中文 空白 🌱-")));
const runtimeRoot = resolve(process.argv[2] ?? "runtime");
await mkdir(root, { recursive: true });
process.env.PIP_CACHE_DIR ??= resolve(".cache/p0-pip");
const paths = { installRoot: root, runtimeRoot, defaultResourceRoot: root, resourceRoot: root,
  modulesRoot: join(root, "modules"), maibotRoot: join(root, "modules", "MaiBot"),
  defaultMaibotRoot: join(root, "modules", "MaiBot"), napcatRoot: join(root, "absent-napcat"), snowlumaRoot: join(root, "absent-snowluma"),
  bundledModulesRoot: resolve(runtimeRoot, "../modules"), pythonEnvRoot: join(root, "python-env"), userDataRoot: join(root, "launcher"), logsRoot: join(root, "logs") } as RuntimePaths;
const sources = new SourceSettingsManager(paths);
await sources.saveSettings({ python: [{ id: "pypi", label: "Official PyPI", url: "https://pypi.org/simple" }] });
const deployment = new MaiBotDeploymentManager(paths, sources);
console.log(JSON.stringify({ root, stage: "install", version: "1.3.19" }));
await deployment.install("1.3.19", event => { if (event.log) console.log(event.log); else console.log(event.label); });
const python = deployment.getPython();
const native = await python.execute(["-I", "-c", "import ssl,sqlite3,numpy,pandas,pyarrow,faiss,cryptography,pydantic_core,rapidfuzz,ahocorasick_rs; print('native-imports-ok')"]);
const init = new InitManager(paths); init.setDeploymentManager(deployment);
const state = await init.getState();
if (!state.isReady || !state.coreOnly) throw new Error(JSON.stringify(state.checks));
await init.ensureModulesReady();
const before = await readFile(join(paths.maibotRoot, "config", "bot_config.toml"), "utf8");
await deployment.ensureInstalled();
if (await readFile(join(paths.maibotRoot, "config", "bot_config.toml"), "utf8") !== before) throw new Error("reopen changed configuration");
const report = { root, paths, deployment: deployment.getState(), native, coreReady: state.coreReady, coreOnly: state.coreOnly,
  checks: state.checks, endpoint: init.readMaiBotWebUiEndpointSync(), configPreservedOnEnsureInstalled: true };
await writeFile(join(root, "p0-result.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ root, stage: "passed", result: join(root, "p0-result.json") }));

}
void main().catch(error => { console.error(error); process.exitCode = 1; });
