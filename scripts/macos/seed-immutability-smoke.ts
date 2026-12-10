import { resolve, join } from "node:path";
import { realpath } from "node:fs/promises";
import { PythonDependencyManager } from "../../src/main/services/python-dependency-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

async function main() {
const runtimeRoot = resolve(process.argv[2]);
const manager = new PythonDependencyManager({ installRoot: process.cwd(), runtimeRoot,
  pythonEnvRoot: join(runtimeRoot, "python") } as RuntimePaths, undefined, true);
const code = "import sys,json,ssl,sqlite3; from packaging.version import Version; from packaging.specifiers import SpecifierSet; assert sys.dont_write_bytecode, 'Isolated seed command may write bytecode'; print(json.dumps({'dontWriteBytecode':sys.dont_write_bytecode,'executable':sys.executable,'version':sys.version}))";
// Exercise both paths: UTF-8 normalization runs before the buffered/streaming split.
const buffered = await (manager as any).runPython(["-I", "-c", code]);
const streamed = await manager.execute(["-I", "-c", code], () => {});
const expected = await realpath(join(runtimeRoot, "python/bin/python3.13"));
for (const output of [buffered, streamed]) {
  const result = JSON.parse(output.join("\n"));
  if (await realpath(result.executable) !== expected) throw new Error("Probe did not execute the packaged seed");
}
console.log(JSON.stringify({ status: "passed", buffered: JSON.parse(buffered.join("\n")), streamed: JSON.parse(streamed.join("\n")),
  note: "Compare the signed bundle audit before and after this command to prove no file/mode/link changed." }));

}
void main().catch(error => { console.error(error); process.exitCode = 1; });
