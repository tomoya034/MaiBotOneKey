import { describe, expect, test } from "bun:test";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { allowedGuestPermission, assertTrustedRenderer, externalHttpUrl, isAllowedGuestUrl, sameRendererDocument, isLiveCoreArchiveWrite, hasManagedArchiveBoundary, installCoreArchiveGuard } from "../../src/main/security-policy";

const renderer = "file:///opt/MaiBot.app/Contents/Resources/app.asar/out/renderer/index.html";
function actor(url = renderer) {
  const frame = { url };
  const contents = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { window, event };
}

describe("launcher IPC trust boundary", () => {
  test("allows only the fixed main document, including UI hash navigation", () => {
    const { event, window } = actor(renderer + "#settings");
    expect(() => assertTrustedRenderer(event, window, renderer)).not.toThrow();
  });
  test("rejects guests, same-origin subframes, remote navigation and destroyed/null windows", () => {
    const { event, window } = actor();
    for (const candidate of [
      { ...event, sender: {} }, { ...event, senderFrame: { url: renderer } },
      { ...event, senderFrame: null },
    ]) expect(() => assertTrustedRenderer(candidate as IpcMainInvokeEvent, window, renderer)).toThrow("Rejected IPC");
    const remote = actor("https://example.org/");
    expect(() => assertTrustedRenderer(remote.event, remote.window, renderer)).toThrow();
    expect(() => assertTrustedRenderer(event, null, renderer)).toThrow();
    expect(() => assertTrustedRenderer(event, { ...window, isDestroyed: () => true } as BrowserWindow, renderer)).toThrow();
  });
  test("development trust is an exact document, not a host prefix or arbitrary dev page", () => {
    expect(sameRendererDocument("http://localhost:5173/?cache=1", "http://localhost:5173/")).toBe(true);
    for (const bad of ["http://localhost:5173.evil/", "http://localhost:5174/", "http://localhost:5173/evil", "file:///etc/passwd"])
      expect(sameRendererDocument(bad, "http://localhost:5173/")).toBe(false);
  });
});

describe("WebUI and external links", () => {
  const approved = ["http://127.0.0.1:18003", "http://[::1]:18008"];
  test("blocks only the current Core's online archive writes, including encoded and redirect paths", () => {
    for (const path of ["/api/webui/data-transfer/import", "/api/webui/data-transfer/export/", "/api/webui/data-transfer/%69mport?part=data", "/api/data-transfer/import"])
      expect(isLiveCoreArchiveWrite(approved[0] + path, "POST", approved[0])).toBe(true);
    for (const path of ["/api/config/model", "/api/chat/send", "/api/webui/data-transfer/jobs", "/api/webui/data-transfer/export/job/download"])
      expect(isLiveCoreArchiveWrite(approved[0] + path, "POST", approved[0])).toBe(false);
    expect(isLiveCoreArchiveWrite(approved[0] + "/api/webui/data-transfer/export", "GET", approved[0])).toBe(false);
    expect(isLiveCoreArchiveWrite(approved[1] + "/api/webui/data-transfer/import", "POST", approved[0])).toBe(false);
  });
  test("keeps the archive guard on official Host Bot proxy writes", () => {
    const prefix = "/api/host/bots/7b09596a9af74d70aef9d8061cfbb0e3/proxy/api/webui/data-transfer";
    for (const suffix of ["/import", "/export/", "/%69mport?part=data"])
      expect(isLiveCoreArchiveWrite(approved[0] + prefix + suffix, "POST", approved[0])).toBe(true);
    expect(isLiveCoreArchiveWrite(approved[0] + prefix + "/import", "post", approved[0])).toBe(true);
    for (const suffix of ["/jobs", "/jobs/task-id", "/export/task-id/download"])
      expect(isLiveCoreArchiveWrite(approved[0] + prefix + suffix, "POST", approved[0])).toBe(false);
    expect(isLiveCoreArchiveWrite(approved[0] + prefix + "/export", "GET", approved[0])).toBe(false);
    expect(isLiveCoreArchiveWrite(approved[1] + prefix + "/import", "POST", approved[0])).toBe(false);
    expect(isLiveCoreArchiveWrite(approved[0] + "/api/host/bots/other-bot/proxy/api/chat/send", "POST", approved[0])).toBe(false);
  });
  test("managed Host routes reach the server boundary, while legacy online ZIP stays guarded", () => {
    const path = approved[0] + "/api/host/bots/bot/proxy/api/webui/data-transfer/";
    for (const operation of ["import", "export"]) {
      expect(isLiveCoreArchiveWrite(path + operation, "POST", approved[0], true)).toBe(false);
      expect(isLiveCoreArchiveWrite(path + operation, "POST", approved[0])).toBe(true);
    }
  });
  test("workspace metadata alone cannot release the guard for an unmanaged or different Core command", () => {
    const entry = "/TEST.app/Contents/Resources/macos-update/host-entry.py";
    expect(hasManagedArchiveBoundary({ managed: true, command: ["/owned/python", "-I", entry, "/TEST"] }, entry)).toBe(true);
    for (const service of [undefined, { managed: false, command: [entry] }, { managed: true, command: ["python", "-m", "src.cli.tool"] }, { managed: true, command: ["echo " + entry] }])
      expect(hasManagedArchiveBoundary(service, entry)).toBe(false);
  });
  test("server-boundary proof failures reject archive requests and do not read proof for ordinary GETs", () => {
    let listener: any, proofReads = 0;
    const session = { webRequest: { onBeforeRequest(_filter: unknown, callback: unknown) { listener = callback; } } };
    installCoreArchiveGuard(session as any, () => approved[0], () => { proofReads++; throw Error("broken deployment metadata"); });
    let decision: any;
    listener({url:approved[0]+"/",method:"GET"},(result:unknown)=>{decision=result;});
    expect(decision.cancel).toBe(false); expect(proofReads).toBe(0);
    listener({url:approved[0]+"/api/webui/data-transfer/export",method:"POST"},(result:unknown)=>{decision=result;});
    expect(decision.cancel).toBe(true); expect(proofReads).toBe(1);
  });
  test("allows active custom ports and IPv6 routes without widening the origin", () => {
    expect(isAllowedGuestUrl("http://127.0.0.1:18003/chat?x=1", approved)).toBe(true);
    expect(isAllowedGuestUrl("http://[::1]:18008/config/model", approved)).toBe(true);
    for (const bad of ["http://127.0.0.1:8001", "https://127.0.0.1:18003", "http://127.0.0.1.evil:18003", "http://u:p@127.0.0.1:18003", "file:///tmp/index.html", "data:text/html,hello"])
      expect(isAllowedGuestUrl(bad, approved)).toBe(false);
  });
  test("external opener rejects executable schemes and embedded credentials", () => {
    expect(externalHttpUrl("https://github.com/Mai-with-u/MaiBotOneKey")).toContain("https://github.com/");
    for (const bad of ["file:///Applications/Calculator.app", "javascript:alert(1)", "mailto:test@example.org", "ms-settings:test", "https://key:secret@example.org", "https://example.org/\nfoo", 123])
      expect(() => externalHttpUrl(bad)).toThrow();
  });
  test("clipboard write is narrow; sensitive permissions are not implicit", () => {
    expect(allowedGuestPermission("clipboard-sanitized-write", approved[0], approved)).toBe(true);
    for (const permission of ["clipboard-read", "media", "geolocation", "notifications", "filesystem", "serial", "usb"])
      expect(allowedGuestPermission(permission, approved[0], approved)).toBe(false);
    expect(allowedGuestPermission("clipboard-sanitized-write", "https://evil.example", approved)).toBe(false);
  });
});
