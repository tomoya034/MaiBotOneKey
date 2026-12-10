import { lstat, readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { RuntimePaths } from "../../shared/contracts";
import { MaiBotHostClient } from "./maibot-host-client";
import { inspectManagedWorkspace, type ManagedWorkspaceBot } from "./macos-workspace-layout";
import { loopbackWebuiOrigin } from "./webui-session";
import { activePythonEnvironmentRoot } from "./maibot-deployment-state";
import { parse as parseToml } from "smol-toml";

/** Host-only boot intentionally leaves Bots stopped and may precede first
 * login. This proves only Dashboard availability, never Bot/data health.
 * The caller must first prove the managed Host owns this listener.
 */
export async function assertWorkspaceDashboardAvailable(readEndpoint: () => string, request: typeof fetch = fetch): Promise<void> {
  const endpoint = readEndpoint(), origin = loopbackWebuiOrigin(endpoint);
  if (!origin || new URL(endpoint).pathname !== "/" || new URL(endpoint).search || new URL(endpoint).hash) throw new Error("宿主健康检查仅可连接本机实例地址");
  const dashboard = await request(new URL("/", origin), { redirect: "error", signal: AbortSignal.timeout(4000) });
  if (!dashboard.ok || !(await dashboard.text()).toLowerCase().includes("<!doctype html")) throw new Error("实际宿主 Dashboard 不可用");
  if (readEndpoint() !== endpoint) throw new Error("宿主地址在检查期间改变，请重新验证");
}

/** Core143's cold catalog defaults enabled=true before an adapter writes its
 * default disabled config. Runtime 'inactive' also means dependency blocking,
 * so it is never accepted alone. Read only the official per-Bot config path
 * for a builtin in this owned Python generation, with no link traversal.
 */
async function inactiveBuiltinIsDisabled(paths: RuntimePaths, bot: ManagedWorkspaceBot, plugin: Record<string, unknown>): Promise<boolean> {
  if (plugin.builtin !== true || plugin.load_status !== "inactive" || plugin.loaded !== false || plugin.load_error || typeof plugin.path !== "string") return false;
  const environment = activePythonEnvironmentRoot(paths);
  if (!environment) return false;
  const builtin = join(environment, "lib/python3.13/site-packages/src/plugins/built_in");
  const name = relative(builtin, plugin.path);
  if (!/^[a-zA-Z0-9_-]+$/u.test(name)) return false;
  let path = bot.root;
  const parts = ["config", "builtin_plugins", name, "config.toml"];
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    let info;
    try { info = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())) throw new Error("内置插件的停用配置未隔离，未访问外部资料");
  }
  try {
    const config = parseToml(await readFile(path, "utf8"));
    return Boolean(config.plugin && typeof config.plugin === "object" && !Array.isArray(config.plugin) && !(config.plugin instanceof Date) && config.plugin.enabled === false);
  } catch { throw new Error("内置插件的停用配置无法读取，请检查插件设置"); }
}

/** Core1.4 official host/Bot proxy health. The expected roster must come from
 * the validated private registry copy for this activation, never the server's
 * own response. An activation may preserve an explicit Host-only running set;
 * candidate checks omit it and still require every desired-running Bot.
 * The caller must prove its managed Core owns the listener before credentials
 * are sent, as part of the existing service manager's start/port preflight.
 */
export function createLiveWorkspaceVerifier(paths: RuntimePaths, readEndpoint: () => string,
  readExpectedBots: () => Promise<readonly ManagedWorkspaceBot[]>, request: typeof fetch = fetch,
  runningBotIds?: readonly string[]): (version: string) => Promise<void> {
  const root = paths.maibotRoot;
  const runtimeIds = runningBotIds === undefined ? undefined : [...runningBotIds];
  const client = new MaiBotHostClient(readEndpoint, async () => {
    for (const [path, directory] of [[join(root, "host"), true], [join(root, "host/webui.json"), false]] as const) {
      const info = await lstat(path);
      if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw new Error("宿主登入资料被重定向，未访问外部资料");
    }
    let auth: { access_token?: unknown };
    try {
      const value: unknown = JSON.parse(await readFile(join(root, "host/webui.json"), "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid credential metadata shape");
      auth = value as { access_token?: unknown };
    }
    catch { throw new Error("宿主登入资料无法读取，请在原环境检查登入设置"); }
    return typeof auth.access_token === "string" ? auth.access_token : undefined;
  }, request);
  return async version => {
    if (!/^1\.4\.\d+$/u.test(version)) throw new Error("宿主健康检查不支持此 Core 格式");
    const expected = await readExpectedBots();
    await inspectManagedWorkspace(root, 1, expected.map(bot => ({ bot_id: bot.id, directory: relative(root, bot.root) || ".", owned: bot.root !== root, initialization: "initialized", desired_state: bot.desiredState })));
    const running = runtimeIds === undefined ? undefined : new Set(runtimeIds);
    if (runtimeIds && (running!.size !== runtimeIds.length || runtimeIds.some(id =>
      !/^[a-f0-9]{32}$/u.test(id) || !expected.some(bot => bot.id === id && bot.desiredState === "running")))) {
      throw new Error("更新前的运行 Bot 清单与已验证工作区不符");
    }
    const endpoint = readEndpoint();
    await assertWorkspaceDashboardAvailable(readEndpoint, request);
    const listing = await client.call("/api/host/bots");
    if (listing.workspace !== root || !Array.isArray(listing.bots) || listing.bots.length !== expected.length) throw new Error("宿主实际工作区或 Bot 清单与已验证部署不符");
    const actual = new Map<string, Record<string, unknown>>();
    for (const row of listing.bots) {
      if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.bot_id !== "string" || !/^[a-f0-9]{32}$/u.test(row.bot_id) || actual.has(row.bot_id)) throw new Error("宿主实际 Bot 身分无效或重复");
      actual.set(row.bot_id, row);
    }
    for (const bot of expected) {
      const row = actual.get(bot.id);
      // Compare string/boolean fields before accessing any server-supplied path.
      // External/unowned directories never become health-probe read targets.
      if (!row || row.directory !== bot.root || row.owned !== (bot.root !== root) || row.initialization !== "initialized" || row.desired_state !== bot.desiredState) throw new Error(`Bot ${bot.id} 的目录、归属或预期状态与部署不符`);
      if (running ? !running.has(bot.id) : bot.desiredState === "stopped") {
        if (row.status !== "stopped" || row.pid !== null) throw new Error(`Bot ${bot.id} 尚未按原设定停止`);
        continue;
      }
      if (row.status !== "running" || !Number.isInteger(row.pid) || (row.pid as number) < 2) {
        const exit = Number.isInteger(row.exit_code) ? `（exit ${row.exit_code}）` : "";
        throw new Error(`Bot ${bot.id} ${row.status === "failed" ? "启动失败" : "尚未健康运行"}${exit}；请检查运行日志`);
      }
      const proxy = `/api/host/bots/${bot.id}/proxy`;
      const status = await client.call(proxy + "/api/webui/system/status");
      if (status.running !== true || status.version !== version) throw new Error(`Bot ${bot.id} 实际 Core 版本或运行状态不符`);
      const payload = await client.call(proxy + "/api/webui/plugins/installed");
      if (!Array.isArray(payload.plugins)) throw new Error(`Bot ${bot.id} 插件状态回应无效`);
      const installed = new Map<string, Record<string, unknown>>();
      for (const plugin of payload.plugins) {
        if (!plugin || typeof plugin !== "object" || typeof plugin.id !== "string") throw new Error(`Bot ${bot.id} 插件状态回应无效`);
        if (installed.has(plugin.id)) throw new Error(`Bot ${bot.id} 插件状态包含重复身分`);
        installed.set(plugin.id, plugin);
        const active = plugin.enabled === true && plugin.loaded === true && plugin.load_status === "success";
        const disabled = plugin.enabled === false && plugin.loaded === false && plugin.load_status === "disabled" && !plugin.load_error;
        if (!active && !disabled && !(await inactiveBuiltinIsDisabled(paths, bot, plugin))) throw new Error(`Bot ${bot.id} 存在未健康载入的插件`);
      }
      const plugins = join(bot.root, "plugins"), info = await lstat(plugins);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Bot ${bot.id} 插件目录未隔离`);
      for (const folder of await readdir(plugins, { withFileTypes: true })) {
        if (folder.name.startsWith(".") || folder.name.startsWith("__")) continue;
        if (folder.isSymbolicLink()) throw new Error(`Bot ${bot.id} 插件目录被重定向`);
        if (!folder.isDirectory()) continue;
        const directory = join(plugins, folder.name), path = join(directory, "_manifest.json");
        let manifestInfo;
        try { manifestInfo = await lstat(path); }
        catch (error) {
          // Official import recovery can retain newly created empty folders.
          // Core's plugin catalog has no declaration to load from those.
          if ((error as NodeJS.ErrnoException).code === "ENOENT" && (await readdir(directory)).length === 0) continue;
          throw new Error(`Bot ${bot.id} 插件清单缺失或无法读取，请检查插件目录`);
        }
        if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) throw new Error(`Bot ${bot.id} 插件清单未隔离`);
        let manifest: { id?: unknown };
        try {
          const value: unknown = JSON.parse(await readFile(path, "utf8"));
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid plugin manifest shape");
          manifest = value as { id?: unknown };
        }
        catch { throw new Error(`Bot ${bot.id} 插件清单无法读取，请检查插件配置`); }
        if (typeof manifest.id !== "string" || !installed.has(manifest.id)) throw new Error(`Bot ${bot.id} 有宣告的插件未载入`);
      }
      await client.readyWebSocket(proxy + "/api/webui/ws");
    }
    if (readEndpoint() !== endpoint) throw new Error("宿主地址在检查期间改变，请重新验证");
  };
}
