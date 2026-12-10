import { app, BrowserWindow, ipcMain, session } from "electron";
import { createServer } from "node:http";
import { mkdtemp, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerPtyIpc } from "../../src/main/ipc/pty";
import { PtySessionManager } from "../../src/main/pty/pty-session-manager";
import { installCoreArchiveGuard } from "../../src/main/security-policy";
import { createWebuiSessionSync } from "../../src/main/services/webui-session";
import { webuiSessionCookie } from "../../src/main/services/local-chat-adapter";

// Actual Electron sender/frame objects, not mocked event fixtures. These hidden
// test windows deliberately make IPC available to hostile documents so the
// host-side guard must still reject them before a PTY can be started.
void (async () => {
  const root = await mkdtemp(join(tmpdir(), "OneKey security fixture "));
  app.setPath("userData", join(root, "chromium"));
  await app.whenReady();
  const output = process.argv[2];
  const preload = join(root, "probe.cjs");
  await writeFile(preload, `const {ipcRenderer}=require('electron');
    addEventListener('DOMContentLoaded',async()=>{
      const trusted=location.pathname.endsWith('/main.html');
      let allowed=false,error='';
      try {await ipcRenderer.invoke(trusted?'pty:list':'pty:start',trusted?undefined:
        {id:'unauthorized',command:['/bin/sh','-c','printf unsafe > marker'],cwd:${JSON.stringify(root)}});allowed=true;}
      catch(e){error=e.message;}
      ipcRenderer.send('audit:security-result',{kind:trusted?'main':location.pathname.endsWith('/child.html')?'subframe':'foreign',allowed,rejected:error.includes('Rejected IPC')});
    });`);
  await writeFile(join(root, "main.html"), '<!doctype html><title>Security fixture</title><iframe src="child.html"></iframe>');
  await writeFile(join(root, "child.html"), '<!doctype html><title>Untrusted child</title>');
  let archiveWritesReachedServer = 0;
  let modelWritesReachedServer = 0;
  let expectedCookie = "";
  let cookieChecks = 0;
  const server = createServer((request, response) => {
    if (request.url === "/cookie-probe") {
      const matches = request.headers.cookie === expectedCookie;
      if (matches) cookieChecks++;
      response.statusCode = matches ? 200 : 401;
      response.end(); return;
    }
    if (request.method === "POST" && request.url?.includes("data-transfer")) archiveWritesReachedServer++;
    if (request.method === "POST" && request.url === "/api/config/model") modelWritesReachedServer++;
    response.end('<!doctype html><title>Foreign fixture</title>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const manager = new PtySessionManager();
  let main: BrowserWindow | null = new BrowserWindow({ show: false,
    webPreferences: { preload, sandbox: false, nodeIntegration: false, contextIsolation: true, nodeIntegrationInSubFrames: true } });
  const foreign = new BrowserWindow({ show: false,
    webPreferences: { preload, sandbox: false, nodeIntegration: false, contextIsolation: true } });
  registerPtyIpc({ manager, getMainWindow: () => main, rendererUrl: pathToFileURL(join(root, "main.html")).href });
  const results: Array<{ kind: string; allowed: boolean; rejected: boolean }> = [];
  const completed = new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("Security fixture timed out")), 15000);
    ipcMain.on("audit:security-result", (_event, result) => {
      results.push(result);
      if (new Set(results.map(x => x.kind)).size === 3) { clearTimeout(deadline); resolve(); }
    });
  });
  try {
    await main.loadFile(join(root, "main.html"));
    await foreign.loadURL(`http://127.0.0.1:${port}/foreign`);
    await completed;
    const probeSession = session.fromPartition(`audit-network-${Date.now()}`);
    const origin = `http://127.0.0.1:${port}`;
    installCoreArchiveGuard(probeSession, () => origin);
    let archiveRequestRejected = false;
    try { await probeSession.fetch(origin + "/api/webui/data-transfer/import", { method: "POST" }); }
    catch { archiveRequestRejected = true; }
    const modelResponse = await probeSession.fetch(origin + "/api/config/model", { method: "POST" });
    let syntheticToken = "測試Test*#@";
    const syncCookie = createWebuiSessionSync(() => probeSession, async () => ({ url: origin, token: syntheticToken }));
    for (const token of [syntheticToken, 'literal%=x;token,"\\ value']) {
      syntheticToken = token;
      expectedCookie = webuiSessionCookie(token);
      await syncCookie();
      await probeSession.fetch(origin + "/cookie-probe", { credentials: "include" });
    }
    let markerCreated = true;
    try { await access(join(root, "marker")); } catch { markerCreated = false; }
    const passed = results.find(x => x.kind === "main")?.allowed === true &&
      results.filter(x => x.kind !== "main").every(x => !x.allowed && x.rejected) &&
      !markerCreated && manager.list().length === 0 && archiveRequestRejected && archiveWritesReachedServer === 0 &&
      modelResponse.status === 200 && modelWritesReachedServer === 1 && cookieChecks === 2;
    await writeFile(output, JSON.stringify({ status: passed ? "passed" : "failed", results,
      unauthorizedPTYCount: manager.list().length, unauthorizedMarkerCreated: markerCreated,
      archiveRequestRejected, archiveWritesReachedServer, modelWritesReachedServer, syntheticCookieChecksPassed: cookieChecks,
      scope: "real Electron IPC main document, same-origin subframe and separate remote document; disposable paths only" }, null, 2));
    if (!passed) process.exitCode = 1;
  } finally {
    manager.dispose();
    main.destroy(); main = null; foreign.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    app.quit();
  }
})().catch(error => { console.error(error); app.exit(1); });
