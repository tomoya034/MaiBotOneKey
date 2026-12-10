/** Local HTTP/WS model server, not an actual Core or product GUI acceptance. */
import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { assertWorkspaceDashboardAvailable, createLiveWorkspaceVerifier } from "../../src/main/services/macos-live-workspace-health";

const cleanups: Array<() => Promise<void>> = [], id = "a".repeat(32), stoppedId = "b".repeat(32);
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

test("Host availability rejects remote, credential-bearing and non-root addresses before requesting", async () => {
  let requests = 0;
  const request = (async () => { requests++; return new Response("<!doctype html>"); }) as typeof fetch;
  for (const endpoint of ["https://example.com/", "http://user:secret@127.0.0.1/", "http://127.0.0.1/api/", "http://127.0.0.1/?token=synthetic", "http://127.0.0.1/#settings", "invalid"]) {
    await expect(assertWorkspaceDashboardAvailable(() => endpoint, request)).rejects.toThrow("本机实例地址");
  }
  expect(requests).toBe(0);
});

test("Host availability rejects HTTP errors, non-Dashboard output, redirects and endpoint changes", async () => {
  let mode = "error", endpoint: string;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    if (mode === "error") return new Response("<!doctype html>", { status: 503 });
    if (mode === "redirect") return new Response(null, { status: 302, headers: { Location: "https://example.com/" } });
    if (mode === "changed") endpoint = "http://127.0.0.1:1/";
    return new Response(mode === "not-html" ? "healthy" : "<!doctype html>");
  } });
  endpoint = server.url.href;
  try {
    await expect(assertWorkspaceDashboardAvailable(() => endpoint)).rejects.toThrow("Dashboard");
    mode = "not-html"; await expect(assertWorkspaceDashboardAvailable(() => endpoint)).rejects.toThrow("Dashboard");
    mode = "redirect"; await expect(assertWorkspaceDashboardAvailable(() => endpoint)).rejects.toThrow();
    mode = "changed"; await expect(assertWorkspaceDashboardAvailable(() => endpoint)).rejects.toThrow("改变");
  } finally { server.stop(true); }
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "onekey-workspace-health-")));
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, "host")); await mkdir(join(root, "plugins/repeat"), { recursive: true }); await mkdir(join(root, "bots", stoppedId), { recursive: true });
  await writeFile(join(root, "host/webui.json"), JSON.stringify({ access_token: "SYNTHETIC-WORKSPACE-ONLY" }));
  await writeFile(join(root, "plugins/repeat/_manifest.json"), JSON.stringify({ id: "synthetic.repeat" }));
  const bots = [{ bot_id: id, directory: root, owned: false, initialization: "initialized", desired_state: "running", status: "running", pid: 123, exit_code: null as number | null }, { bot_id: stoppedId, directory: join(root, "bots", stoppedId), owned: true, initialization: "initialized", desired_state: "stopped", status: "stopped", pid: null, exit_code: null }];
  const environment = join(root, ".onekey/environments/synthetic");
  const state = { workspace: root, bots, version: "1.4.3", plugin: "success", pluginEnabled: true as boolean | null, pluginBuiltin: false, pluginPath: join(root, "plugins/repeat"), pluginError: "", includePlugin: true, websocket: 101, logins: 0, stoppedBotRequests: 0 };
  const server = createServer((request, response) => {
    const path = request.url!;
    if (path === "/") { response.setHeader("Content-Type", "text/html"); response.end("<!doctype html><title>Synthetic Dashboard</title>"); return; }
    if (path === "/api/webui/auth/verify") { state.logins++; response.setHeader("Set-Cookie", "maibot_host_session_abcdef=synthetic; HttpOnly; Path=/"); response.setHeader("Content-Type", "application/json"); response.end('{"valid":true}'); return; }
    if (request.headers.cookie !== "maibot_host_session_abcdef=synthetic") { response.writeHead(401); response.end("{}"); return; }
    response.setHeader("Content-Type", "application/json");
    if (path === "/api/host/bots") { response.end(JSON.stringify({ workspace: state.workspace, bots: state.bots })); return; }
    if (path.includes(stoppedId)) state.stoppedBotRequests++;
    if (path === `/api/host/bots/${id}/proxy/api/webui/system/status`) response.end(JSON.stringify({ running: true, version: state.version }));
    else if (path === `/api/host/bots/${id}/proxy/api/webui/plugins/installed`) response.end(JSON.stringify({ plugins: state.includePlugin ? [{ id: "synthetic.repeat", builtin: state.pluginBuiltin, path: state.pluginPath, enabled: state.pluginEnabled, loaded: state.plugin === "success", load_status: state.plugin, load_error: state.pluginError }] : [] }));
    else { response.writeHead(404); response.end("{}"); }
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (state.websocket !== 101) { socket.end(`HTTP/1.1 ${state.websocket} Forbidden\r\nContent-Length: 0\r\n\r\n`); return; }
    if (request.headers.cookie !== "maibot_host_session_abcdef=synthetic") { socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n"); return; }
    sockets.handleUpgrade(request, socket, head, ws => ws.send('{"event":"ready"}'));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { for (const socket of sockets.clients) socket.terminate(); sockets.close(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const expected = [{ id, root, desiredState: "running" as const }, { id: stoppedId, root: join(root, "bots", stoppedId), desiredState: "stopped" as const }];
  const verify = createLiveWorkspaceVerifier({ maibotRoot: root, pythonEnvRoot: environment } as any, () => endpoint, async () => expected);
  const runtimeVerify = (running: readonly string[]) => createLiveWorkspaceVerifier(
    { maibotRoot: root, pythonEnvRoot: environment } as any, () => endpoint, async () => expected, fetch, running);
  return { root, environment, state, verify, runtimeVerify };
}

test("activation preserves an intentionally idle Host-only Bot while default candidate health still requires it", async () => {
  const f = await fixture();
  f.state.bots[0].status = "stopped"; f.state.bots[0].pid = null as any;
  const catalog = structuredClone(f.state.bots);
  await f.runtimeVerify([])("1.4.3");
  expect(f.state.bots).toEqual(catalog);
  await expect(f.verify("1.4.3")).rejects.toThrow("尚未健康运行");
});

test("runtime intent cannot add unknown Bots, duplicate IDs or start a catalog-stopped Bot", async () => {
  const f = await fixture();
  for (const running of [["c".repeat(32)], [id, id], [stoppedId], ["invalid"]]) {
    await expect(f.runtimeVerify(running)("1.4.3")).rejects.toThrow("运行 Bot 清单");
  }
  expect(f.state.logins).toBe(0);
});

test("preserved running Bots still require healthy plugins and authenticated WebSockets", async () => {
  const f = await fixture(), verify = f.runtimeVerify([id]);
  await verify("1.4.3");
  f.state.plugin = "failed"; await expect(verify("1.4.3")).rejects.toThrow("未健康");
  f.state.plugin = "success"; f.state.websocket = 403;
  await expect(verify("1.4.3")).rejects.toThrow("WebSocket 返回 HTTP 403");
});

test("host health verifies every intended running Bot and leaves intentionally stopped Bots stopped", async () => {
  const f = await fixture(); await f.verify("1.4.3"); await f.verify("1.4.3");
  expect(f.state.logins).toBe(1); expect(f.state.stoppedBotRequests).toBe(0);
});
test("an empty plugin directory retained by official import rollback is not a declared plugin", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "plugins/rollback-empty"));
  await f.verify("1.4.3");
  expect(f.state.stoppedBotRequests).toBe(0);
});
test("nonempty missing manifests, malformed manifests and redirected plugin directories remain blocked", async () => {
  const f = await fixture(), extra = join(f.root, "plugins/incomplete");
  await mkdir(extra); await writeFile(join(extra, "source.py"), "# synthetic unfinished plugin\n");
  await expect(f.verify("1.4.3")).rejects.toThrow();
  await writeFile(join(extra, "_manifest.json"), "null");
  await expect(f.verify("1.4.3")).rejects.toThrow("清单");
  await rm(extra, { recursive: true });
  await symlink("/must-not-read-external-plugin", extra);
  await expect(f.verify("1.4.3")).rejects.toThrow("重定向");
});
test("healthy HTML and authentication cannot hide a wrong workspace, external Bot path or desired-state mismatch", async () => {
  const f = await fixture(); f.state.workspace = "/independent/uv";
  await expect(f.verify("1.4.3")).rejects.toThrow("工作区");
  f.state.workspace = f.root; f.state.bots[0].directory = "/must-not-access/NAS/bot";
  await expect(f.verify("1.4.3")).rejects.toThrow("目录");
  f.state.bots[0].directory = f.root; f.state.bots[1].desired_state = "running";
  await expect(f.verify("1.4.3")).rejects.toThrow("预期状态"); expect(f.state.logins).toBe(1);
});
test("a surviving host with a failed Bot reports its real exit code instead of passing process liveness", async () => {
  const f = await fixture(); f.state.bots[0].status = "failed"; f.state.bots[0].exit_code = 1;
  await expect(f.verify("1.4.3")).rejects.toThrow("exit 1");
  f.state.bots[0].status = "running"; f.state.version = "1.3.19";
  await expect(f.verify("1.4.3")).rejects.toThrow("版本");
});
test("plugin absence, plugin failure and WS403 each block health while retaining the host login session", async () => {
  const f = await fixture(); f.state.includePlugin = false;
  await expect(f.verify("1.4.3")).rejects.toThrow("宣告的插件");
  f.state.includePlugin = true; f.state.plugin = "failed";
  await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  f.state.plugin = "success"; f.state.websocket = 403;
  for (let count = 0; count < 4; count++) await expect(f.verify("1.4.3")).rejects.toThrow("WebSocket 返回 HTTP 403");
  f.state.websocket = 101; await f.verify("1.4.3"); expect(f.state.logins).toBe(1);
});
test("invalid credential metadata fails before login and never exposes copied credential contents", async () => {
  const f = await fixture();
  for (const bytes of ["null", "[]", '{"access_token":"SYNTHETIC-PRIVATE-UNTERMINATED']) {
    await writeFile(join(f.root, "host/webui.json"), bytes);
    const error = await f.verify("1.4.3").catch(error => String(error));
    expect(error).toContain("登入资料"); expect(error).not.toContain("SYNTHETIC-PRIVATE-UNTERMINATED");
  }
  expect(f.state.logins).toBe(0);
});
test("cold-start builtin inactive metadata needs an owned explicit disabled config; failed and contradictory states remain blocked", async () => {
  const f = await fixture(), config = join(f.root, "config/builtin_plugins/adapter/config.toml");
  await mkdir(join(f.root, "config/builtin_plugins/adapter"), { recursive: true }); await writeFile(config, "[plugin]\nenabled = false\n");
  f.state.pluginBuiltin = true; f.state.pluginPath = join(f.environment, "lib/python3.13/site-packages/src/plugins/built_in/adapter"); f.state.plugin = "inactive";
  await f.verify("1.4.3");
  await writeFile(config, "[plugin]\nenabled = true\n"); await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  await writeFile(config, "[plugin]\nenabled = false\n"); f.state.pluginBuiltin = false; await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  f.state.pluginBuiltin = true; f.state.pluginPath = "/must-not-read/NAS/src/plugins/built_in/adapter"; await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  f.state.pluginPath = join(f.environment, "lib/python3.13/site-packages/src/plugins/built_in/adapter"); f.state.pluginError = "synthetic runtime failure"; await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  f.state.pluginError = ""; f.state.plugin = "failed"; await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  f.state.plugin = "inactive"; await rm(config); await symlink("/must-not-read-external-config", config); await expect(f.verify("1.4.3")).rejects.toThrow("未隔离"); await rm(config); await writeFile(config, "[plugin]\nenabled = false\n");
  f.state.pluginEnabled = false; f.state.plugin = "success"; await expect(f.verify("1.4.3")).rejects.toThrow("未健康");
  f.state.plugin = "disabled"; await f.verify("1.4.3");
});
