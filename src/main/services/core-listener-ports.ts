import { randomInt, randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";
import { writeUpdateJson } from "./update-json";

type Listener = { section: string; key: string; label: string; hosts: string[]; port: number; reuseAddress: boolean };
export type CorePortChange = { label: string; before: number; after: number };
const configPath = (root: string) => join(root, "config", "bot_config.toml");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const execute = promisify(execFile);
// Match each audited Core listener: HTTP explicitly enables SO_REUSEADDR;
// message/API checks do not. Omitting it for HTTP rejects normal TIME_WAIT
// during a quick restart. Enabling it for messages misses bound system sockets
// such as rapportd, even when no TCP connection is possible.
const PYTHON_PORT_PROBE = `import json,socket,sys
held=[]
try:
 for host in json.loads(sys.argv[1]):
  host={'0.0.0.0':'127.0.0.1','::':'::1','localhost':'127.0.0.1'}.get(host,host)
  s=socket.socket(socket.AF_INET6 if ':' in host else socket.AF_INET,socket.SOCK_STREAM);held.append(s)
  if sys.argv[3]=='1':s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
  s.bind((host,int(sys.argv[2])))
 print(json.dumps({'available':True}))
except OSError as error:
 print(json.dumps({'available':False,'errno':error.errno}))
finally:
 for s in held:s.close()
`;
function pythonProbe(pythonExecutable: string) {
  return async (listener: Listener, port: number) => {
    let result: { available: boolean; errno?: number };
    try {
      const { stdout } = await execute(pythonExecutable, ["-B", "-I", "-c", PYTHON_PORT_PROBE, JSON.stringify(listener.hosts), String(port), listener.reuseAddress ? "1" : "0"], { timeout: 5000, maxBuffer: 4096, encoding: "utf8" });
      result = JSON.parse(stdout);
    } catch { throw new Error("无法执行内建 Python 端口检查，原设置已保留。"); }
    if (result.available === true) return;
    if ([48, 98, 10048].includes(result.errno ?? 0)) throw Object.assign(new Error("Port unavailable"), { code: "EADDRINUSE" });
    throw new Error(`Core 端口绑定检查失败（errno ${result.errno ?? "unknown"}），保留原设置。`);
  };
}

/** Audited Core18/19 schema. Keep all configured addresses for collision checks. */
export function readCoreListeners(root: string): Listener[] {
  const config = parse(readFileSync(configPath(root), "utf8"));
  const listeners: Listener[] = [];
  function add(section: string, hostKey: string, key: string, label: string) {
    const part = config[section] as Record<string, unknown> | undefined;
    const hosts = Array.isArray(part?.[hostKey]) ? part![hostKey] as unknown[] : [part?.[hostKey]];
    const port = part?.[key];
    if (!hosts.length || hosts.some(h => typeof h !== "string" || !h) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      throw new Error(`${label} 端口配置无效，保留原文件，请检查 config/bot_config.toml。`);
    }
    listeners.push({ section, key, label, hosts: [...new Set(hosts as string[])], port: port as number, reuseAddress: section === "http" });
  }
  add("http", "host", "port", "WebUI");
  const message = config.maim_message as Record<string, unknown> | undefined;
  if (typeof message?.enabled !== "boolean") throw new Error("无法识别 Core 消息服务配置，保留现有设置。");
  if (message.enabled) {
    add("maim_message", "ws_server_host", "ws_server_port", "消息服务");
    if (typeof message.enable_api_server !== "boolean") throw new Error("无法识别 Core API 配置，保留现有设置。");
    if (message.enable_api_server) add("maim_message", "api_server_host", "api_server_port", "API 服务");
  }
  return listeners;
}

async function reserve(listener: Listener, probe: ReturnType<typeof pythonProbe>, port = listener.port): Promise<net.Server[]> {
  const servers: net.Server[] = [];
  try {
    await probe(listener, port);
    for (const host of [...new Set(listener.hosts.flatMap(h => h === "localhost" ? ["127.0.0.1", "::1"] : [h]))]) {
      const server = net.createServer();
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen({ host, port, exclusive: true, ipv6Only: host === "::1" }, () => { server.removeListener("error", fail); done(); });
      });
      servers.push(server);
    }
    return servers;
  } catch (error) { await release(servers); throw error; }
}
async function release(servers: net.Server[]): Promise<void> {
  await Promise.all(servers.map(server => new Promise<void>(done => server.close(() => done()))));
}
async function secureDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== resolve(path)) throw new Error("端口备份路径不安全，未修改设置。");
}

export async function assertCorePortsAvailable(root: string, pythonExecutable: string): Promise<void> {
  const held: net.Server[] = [];
  const probe = pythonProbe(pythonExecutable);
  try {
    for (const listener of readCoreListeners(root)) {
      try { held.push(...await reserve(listener, probe)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        throw new Error(`Core ${listener.label}端口 ${listener.port} 已被占用。请停止服务后，在「设置 → 通用」检查并修复 Core 端口；现有数据与环境已保留。`);
      }
    }
  } finally { await release(held); }
}

function replacePort(text: string, listener: Listener, after: number): string {
  let section = "", matches = 0;
  const changed = text.split(/(?<=\n)/u).map(line => {
    const header = /^\s*\[([\w-]+)\]\s*(?:#.*)?(?:\r?\n)?$/u.exec(line);
    if (header) section = header[1];
    else if (/^\s*\[/u.test(line)) section = "";
    if (section !== listener.section) return line;
    return line.replace(new RegExp(`^(\\s*${listener.key}\\s*=\\s*)([0-9_]+)(?=\\s*(?:#|$))`, "u"), (_match, prefix, value) => {
      if (Number(value.replaceAll("_", "")) !== listener.port) throw new Error("端口设置已变化，未覆盖文件。");
      matches++; return `${prefix}${after}`;
    });
  }).join("");
  if (matches !== 1) throw new Error("无法安全编辑端口设置格式，未覆盖文件。");
  parse(changed);
  return changed;
}

/** Caller holds the existing runtime operation lock and proves all services stopped.
 * Only occupied local ports change, after native confirmation. Never change hosts,
 * Core generation, credentials, model settings, plugins or database contents.
 */
export async function repairCorePortConflicts(root: string, confirm: (changes: CorePortChange[]) => Promise<boolean>, pythonExecutable: string): Promise<{ changed: boolean; detail: string }> {
  const file = configPath(root);
  if (!(await lstat(file)).isFile() || await realpath(dirname(file)) !== resolve(root, "config")) throw new Error("配置路径不安全，已阻止端口修复。");
  const original = await readFile(file, "utf8"), listeners = readCoreListeners(root);
  if (listeners.some(l => l.hosts.some(h => !["127.0.0.1", "::1", "localhost"].includes(h)))) throw new Error("自动端口修复仅适用于本机监听，未修改网络绑定。");
  const held: net.Server[] = [], changes: CorePortChange[] = [];
  const probe = pythonProbe(pythonExecutable);
  let next = original;
  try {
    for (const listener of listeners) {
      try { held.push(...await reserve(listener, probe)); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error; }
      let chosen: number | undefined;
      // macOS system services choose ephemeral ports; durable Core bindings use
      // the lower user range. Still check again before every real Core start.
      for (let attempt = 0; attempt < 100; attempt++) {
        const port = randomInt(18000, 40001);
        try { held.push(...await reserve(listener, probe, port)); chosen = port; break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error; }
      }
      if (!chosen) throw new Error("找不到可用的本机端口，保留原设置。");
      next = replacePort(next, listener, chosen);
      changes.push({ label: listener.label, before: listener.port, after: chosen });
    }
    if (!changes.length) return { changed: false, detail: "Core 启用的端口均可用，未修改设置。" };
    if (!await confirm(changes)) return { changed: false, detail: "已取消端口修复，原设置保留。" };
    if (await readFile(file, "utf8") !== original || !(await lstat(file)).isFile() || await realpath(dirname(file)) !== resolve(root, "config")) throw new Error("确认期间配置发生变化，未覆盖文件，请重新检查。");
    const backupRoot = join(root, ".onekey", "port-repairs", randomUUID());
    await secureDirectory(join(root, ".onekey"));
    await secureDirectory(dirname(backupRoot));
    await secureDirectory(backupRoot);
    const backup = await open(join(backupRoot, "bot_config.before.toml"), "wx", 0o600);
    try { await backup.writeFile(original); await backup.sync(); } finally { await backup.close(); }
    await writeUpdateJson(join(backupRoot, "record.json"), { at: new Date().toISOString(), beforeSha256: digest(original), afterSha256: digest(next), changes });
    const temporary = `${file}.${randomUUID()}.tmp`, output = await open(temporary, "wx", 0o600);
    try { await output.writeFile(next); await output.sync(); } finally { await output.close(); }
    if (await readFile(file, "utf8") !== original || !(await lstat(file)).isFile() || await realpath(dirname(file)) !== resolve(root, "config")) throw new Error("备份期间配置发生变化，未覆盖文件；原设置备份已保留。");
    await rename(temporary, file);
    const directory = await open(dirname(file), "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return { changed: true, detail: `已修复 ${changes.length} 个冲突端口。原设置备份：${backupRoot}。现在可启动 Core。固定端口的外部客户端需同步新端口。` };
  } finally { await release(held); }
}
