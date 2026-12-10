import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
// Exercise the real script's __main__/launch/bootstrap call chain. All Core
// modules below are synthetic; no installed Core, credentials or data are used.
const program = String.raw`
import importlib.metadata, json, runpy, sys, types
from pathlib import Path
entry, directory, arguments, legacy = sys.argv[1:]
legacy = legacy == 'true'
importlib.metadata.version = lambda name: 'TEST-only-no-Core-import'
src, host = types.ModuleType('src'), types.ModuleType('src.host')
src.__path__, host.__path__ = [], []
sys.modules.update({'src': src, 'src.host': host})
src.host = host
launcher = types.ModuleType('src.host.launcher')
launcher._command = lambda stage, root: ['official-' + stage, str(root)]
def launch_result(root, host_only):
    command = launcher._command('bootstrap', root)
    # Official149 launcher appends this after the custom bootstrap command.
    if host_only: command.append('--host-only')
    print(json.dumps({'phase':'launcher','root':str(root),'hostOnly':host_only,
                      'bootstrap':command, 'update':launcher._command('update', root)}))
    return 0
if legacy:
    def launch_main(root): return launch_result(root, False)
else:
    def launch_main(root, *, host_only=False): return launch_result(root, host_only)
launcher.main = launch_main
host.launcher = launcher
sys.modules['src.host.launcher'] = launcher
bootstrap = types.ModuleType('src.host.bootstrap')
def bootstrap_result(root, host_only):
    print(json.dumps({'phase':'bootstrap','root':str(root),'hostOnly':host_only}))
    return 0
if legacy:
    def bootstrap_main(root): return bootstrap_result(root, False)
else:
    def bootstrap_main(root, *, host_only=False): return bootstrap_result(root, host_only)
bootstrap.main = bootstrap_main
sys.modules['src.host.bootstrap'] = bootstrap
host.bootstrap = bootstrap
for name in ['webui','maintenance','supervisor','transfer_storage']:
    module = types.ModuleType('src.host.' + name)
    setattr(host, name, module)
    sys.modules['src.host.' + name] = module
host.webui.create_host_app = lambda *args, **kwargs: None
host.maintenance.HostMaintenance = type('HostMaintenance', (), {'finish':lambda:None,'transfer_data':lambda:None})
host.supervisor.BotSupervisor = type('BotSupervisor', (), {'run_file_operation':lambda:None})
sys.argv = [entry] + json.loads(arguments)
runpy.run_path(entry, run_name='__main__')
`;
async function run(argumentsFor: (directory: string) => string[], legacy = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "onekey-entry-args-"))); roots.push(root);
  const directory = join(root, "owned host with spaces");
  const result = spawnSync("/usr/bin/python3", ["-B", "-I", "-c", program,
    // A read-only immutable prior source snapshot can be selected for red proof;
    // normal test runs always exercise the current product entry.
    process.env.ONEKEY_QA_HOST_ENTRY_SOURCE ?? resolve("resources/macos/host-entry.py"),
    directory, JSON.stringify(argumentsFor(directory)), String(legacy)],
    { cwd: root, encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  return { result, directory };
}

test("Host-only launch preserves the exact root and official bootstrap flag ordering", async () => {
  const { result, directory } = await run(root => ["--host-only", root]);
  expect(result.status).toBe(0);
  const value = JSON.parse(result.stdout);
  expect(value).toMatchObject({ phase: "launcher", root: directory, hostOnly: true });
  expect(value.bootstrap.slice(-3)).toEqual(["--host", directory, "--host-only"]);
  expect(value.bootstrap).toContain("-B");
  expect(value.update).toEqual(["official-update", directory]);
});

test("official149 trailing Host-only bootstrap flag is never mistaken for a data directory", async () => {
  const { result, directory } = await run(root => ["--host", root, "--host-only"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ phase: "bootstrap", root: directory, hostOnly: true });
});

for (const host of [false, true]) test(`legacy143 ${host ? "bootstrap" : "launcher"} keeps its original root-only call`, async () => {
  const { result, directory } = await run(root => host ? ["--host", root] : [root], true);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ root: directory, hostOnly: false });
});

for (const flag of ["--unexpected", "--host-o"]) test(`unknown entry flag ${flag} is rejected before Core runs`, async () => {
  const { result } = await run(root => [flag, root]);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
});

test("an incorrectly requested Host-only mode cannot silently start legacy143 Bots", async () => {
  const { result } = await run(root => ["--host-only", root], true);
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
});
