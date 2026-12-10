import { mkdtemp, writeFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PythonDependencyManager } from "../../src/main/services/python-dependency-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

async function main() {
const root = await realpath(await mkdtemp(join(tmpdir(), "OneKey 封裝 Python 🌱-")));
const paths = { installRoot: root, defaultResourceRoot: root, maibotRoot: join(root, "instance"),
  userDataRoot: join(root, "settings"), runtimeRoot: resolve(process.argv[2]), pythonEnvRoot: join(root, "copied environment") } as RuntimePaths;
const python = new PythonDependencyManager(paths, undefined, true);
await python.ensurePythonEnvironment();
const probe = await python.execute(["-I", "-c", "import sys,ssl,sqlite3,pip,packaging,json; print(json.dumps({'prefix':sys.prefix,'executable':sys.executable,'version':sys.version,'ssl':ssl.OPENSSL_VERSION,'packaging':packaging.__version__}))"]);
const result = JSON.parse(probe.join("\n"));
if (!result.executable.startsWith(root) || !result.prefix.startsWith(root)) throw new Error("Python resolves outside its copied environment");
await python.execute(["-I", "-m", "pip", "check"]);
await writeFile(join(root, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ status: "passed", root, result }));

}
void main().catch(error => { console.error(error); process.exitCode = 1; });
