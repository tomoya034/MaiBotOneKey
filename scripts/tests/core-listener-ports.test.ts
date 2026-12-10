import { afterEach, expect, test as baseTest } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCorePortsAvailable as assertPorts, readCoreListeners, repairCorePortConflicts as repairPorts } from "../../src/main/services/core-listener-ports";
const python = join(process.cwd(), "runtime/python/bin/python3.13");
const test = baseTest.skipIf(process.platform !== "darwin" || !existsSync(python));
const assertCorePortsAvailable = (root: string) => assertPorts(root, python);
const repairCorePortConflicts = (root: string, confirm: Parameters<typeof repairPorts>[1]) => repairPorts(root, confirm, python);

const roots: string[] = [], sockets: net.Server[] = [];
afterEach(async () => {
  await Promise.all(sockets.splice(0).map(s => new Promise<void>(done => s.close(() => done()))));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function listen(port = 0, host = "127.0.0.1") {
  const server = net.createServer();
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen({ port, host }, done); });
  sockets.push(server);
  return { server, port: (server.address() as net.AddressInfo).port };
}
async function unused() { const { server, port } = await listen(); await new Promise<void>(done => server.close(() => done())); sockets.splice(sockets.indexOf(server), 1); return port; }
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "maibot-port-repair-"))); roots.push(root);
  await mkdir(join(root, "config"));
  const occupied = await listen(), http = await unused();
  const original = `# 保留注释与全部其他配置\n[http]\nhost = ["127.0.0.1"]\nport = ${http}\n[maim_message]\nenabled = true\nws_server_host = "127.0.0.1"\nws_server_port = ${occupied.port} # message listener\nenable_api_server = false\nauth_token = ["fixture-only-value"]\n[model]\nunchanged = "测试模型"\n`;
  const file = join(root, "config/bot_config.toml"); await writeFile(file, original);
  return { root, file, original, occupied: occupied.port, http };
}
test("startup detects an occupied message port even when WebUI is free", async () => {
  const f = await fixture();
  await expect(assertCorePortsAvailable(f.root)).rejects.toThrow(`消息服务端口 ${f.occupied} 已被占用`);
  expect(await readFile(f.file, "utf8")).toBe(f.original);
});
test("confirmed repair preserves exact backup, comments, credentials and unrelated settings", async () => {
  const f = await fixture();
  const result = await repairCorePortConflicts(f.root, async changes => {
    expect(changes).toHaveLength(1); expect(changes[0].before).toBe(f.occupied);
    expect(changes[0].after).toBeGreaterThanOrEqual(18000); expect(changes[0].after).toBeLessThanOrEqual(40000);
    return true;
  });
  expect(result.changed).toBe(true);
  const text = await readFile(f.file, "utf8"), ws = readCoreListeners(f.root).find(l => l.key === "ws_server_port")!;
  expect(text).toBe(f.original.replace(`ws_server_port = ${f.occupied}`, `ws_server_port = ${ws.port}`));
  const backups = join(f.root, ".onekey/port-repairs"), dirs = await readdir(backups);
  expect(dirs).toHaveLength(1);
  expect(await readFile(join(backups, dirs[0], "bot_config.before.toml"), "utf8")).toBe(f.original);
  await assertCorePortsAvailable(f.root);
});
test("cancel keeps configuration unchanged, releases proposed ports and writes no repair backup", async () => {
  const f = await fixture(); let proposed = 0;
  expect((await repairCorePortConflicts(f.root, async changes => { proposed = changes[0].after; return false; })).changed).toBe(false);
  expect(await readFile(f.file, "utf8")).toBe(f.original);
  expect(existsSync(join(f.root, ".onekey"))).toBe(false);
  await listen(proposed); await listen(f.http);
});
test("a concurrent config edit while confirming is never overwritten", async () => {
  const f = await fixture(), edit = `${f.original}# external edit\n`;
  await expect(repairCorePortConflicts(f.root, async () => { await writeFile(f.file, edit); return true; })).rejects.toThrow("确认期间配置发生变化");
  expect(await readFile(f.file, "utf8")).toBe(edit);
});
test("repair refuses non-local binding and symlinked backup directories", async () => {
  const f = await fixture();
  await writeFile(f.file, f.original.replace('["127.0.0.1"]', '["0.0.0.0"]'));
  await expect(repairCorePortConflicts(f.root, async () => true)).rejects.toThrow("仅适用于本机监听");
  await writeFile(f.file, f.original); await mkdir(join(f.root, ".onekey"));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "maibot-port-outside-"))); roots.push(outside);
  await symlink(outside, join(f.root, ".onekey/port-repairs"));
  await expect(repairCorePortConflicts(f.root, async () => true)).rejects.toThrow("备份路径不安全");
  expect(await readdir(outside)).toEqual([]);
  expect(await readFile(f.file, "utf8")).toBe(f.original);
});
test("disabled message/API listeners are skipped, enabled API ports are checked", async () => {
  const f = await fixture();
  await writeFile(f.file, f.original.replace("enabled = true", "enabled = false"));
  expect(readCoreListeners(f.root)).toHaveLength(1); await assertCorePortsAvailable(f.root);
  await writeFile(f.file, f.original.replace(`ws_server_port = ${f.occupied}`, `ws_server_port = ${await unused()}`).replace("enable_api_server = false", `enable_api_server = true\napi_server_host = "127.0.0.1"\napi_server_port = ${f.occupied}`));
  await expect(assertCorePortsAvailable(f.root)).rejects.toThrow(`API 服务端口 ${f.occupied}`);
});
test("Python-exclusive preflight rejects a bound socket even when TCP connections cannot reach it", async () => {
  const f = await fixture();
  const child = spawn(python, ["-B", "-I", "-u", "-c", "import socket,sys; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('127.0.0.1',0)); print(s.getsockname()[1],flush=True); sys.stdin.buffer.read()"], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const port = Number(String((await once(child.stdout, "data"))[0]).trim());
    expect(Number.isInteger(port)).toBe(true);
    const connected = await new Promise<boolean>(done => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      const finish = (value: boolean) => { socket.destroy(); done(value); };
      socket.once("connect", () => finish(true)); socket.once("error", () => finish(false)); socket.setTimeout(300, () => finish(false));
    });
    expect(connected).toBe(false);
    await writeFile(f.file, f.original.replace(`ws_server_port = ${f.occupied}`, `ws_server_port = ${port}`));
    await expect(assertCorePortsAvailable(f.root)).rejects.toThrow(`消息服务端口 ${port}`);
  } finally { const exited = once(child, "exit"); child.stdin.end(); await exited; }
});
test("HTTP restart accepts TIME_WAIT like Core's HTTP server, while a live listener still blocks", async () => {
  const f = await fixture();
  await writeFile(f.file, f.original.replace('enabled = true', 'enabled = false'));
  const child = spawn(python, ["-B", "-I", "-u", "-c", `import socket,sys,json
s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(('127.0.0.1',0));s.listen()
port=s.getsockname()[1];c=socket.create_connection(('127.0.0.1',port));a,_=s.accept()
a.sendall(b'x');a.shutdown(socket.SHUT_WR);a.close()
while c.recv(1024):pass
c.close();s.close()
checks={}
for reuse in (False,True):
 t=socket.socket()
 if reuse:t.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
 try:t.bind(('127.0.0.1',port));checks[str(reuse)]=True
 except OSError:checks[str(reuse)]=False
 finally:t.close()
print(json.dumps({'port':port,'checks':checks}),flush=True);sys.stdin.buffer.read()
`], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const observed = JSON.parse(String((await once(child.stdout, 'data'))[0]));
    expect(observed.checks).toEqual({ False: false, True: true });
    await writeFile(f.file, (await readFile(f.file, 'utf8')).replace(`port = ${f.http}`, `port = ${observed.port}`));
    await assertCorePortsAvailable(f.root);
    const live = await listen();
    await writeFile(f.file, (await readFile(f.file, 'utf8')).replace(`port = ${observed.port}`, `port = ${live.port}`));
    await expect(assertCorePortsAvailable(f.root)).rejects.toThrow(`WebUI端口 ${live.port}`);
  } finally { const exited = once(child, 'exit'); child.stdin.end(); await exited; }
});
