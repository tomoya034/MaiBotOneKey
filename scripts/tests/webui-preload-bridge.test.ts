import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import * as nodePath from "node:path";
import * as nodeUrl from "node:url";

const compiled = Bun.build({ entrypoints: ["src/preload/webui.ts"], target: "node", format: "cjs", external: ["electron"] });
async function bridge(url: string) {
  const build = await compiled;
  if (!build.success) throw new Error("Actual WebUI preload did not compile");
  const code = await build.outputs[0].text(), events = new EventEmitter();
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  let api: any;
  const electron = {
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { expect(name).toBe("maibotDesktopHost"); api = value; } },
    ipcRenderer: {
      sendToHost: (channel: string, ...args: unknown[]) => sent.push({ channel, args }),
      on: (channel: string, listener: (...args: any[]) => void) => events.on(channel, listener),
      removeListener: (channel: string, listener: (...args: any[]) => void) => events.removeListener(channel, listener),
    },
  };
  runInNewContext(code, { location: new URL(url), module: { exports: {} }, exports: {}, require: (name: string) => {
    if (name !== "electron") throw new Error("Unexpected preload dependency: " + name);
    return electron;
  } });
  return { api, sent, events };
}

test("actual loopback preload exposes navigation and layout, never process or credential APIs", async () => {
  const { api, sent } = await bridge("http://127.0.0.1:8001/");
  expect(Object.keys(api).sort()).toEqual(["embedded", "onSidebarCommand", "openMessagePlatform", "reportLayout"]);
  expect(api.embedded).toBe(true);
  api.openMessagePlatform();
  expect(sent).toEqual([{ channel: "maibot:open-message-platform", args: [] }]);
});

test("actual layout bridge filters fields and the receiver still owns width validation", async () => {
  const { api, sent } = await bridge("http://localhost:8001/");
  api.reportLayout({ sidebarWidth: 264, collapsed: true, homeLocked: true, unrelated: "not forwarded" });
  api.reportLayout({ sidebarWidth: "264" });
  expect(sent).toEqual([{ channel: "maibot:layout", args: [{ sidebarWidth: 264, collapsed: true, homeLocked: true }] }]);
});

test("sidebar command subscription handles its own channel and can be removed", async () => {
  const { api, events } = await bridge("http://[::1]:8001/");
  const received: boolean[] = [], remove = api.onSidebarCommand((value: { collapsed: boolean }) => received.push(value.collapsed));
  events.emit("unrelated:command", {}, { collapsed: true });
  events.emit("maibot:sidebar", {}, { collapsed: true });
  events.emit("maibot:sidebar", {}, { collapsed: "true" });
  remove();
  events.emit("maibot:sidebar", {}, { collapsed: true });
  expect(received).toEqual([true, false]);
  expect(events.listenerCount("maibot:sidebar")).toBe(0);
});

test("foreign, file and unreviewed HTTPS documents never receive the desktop bridge", async () => {
  for (const url of ["https://example.com/", "http://example.com/", "file:///tmp/synthetic.html", "https://127.0.0.1:8001/"]) {
    const { api, sent } = await bridge(url);
    expect(api).toBeUndefined(); expect(sent).toEqual([]);
  }
});

test("actual desktop preload retains service control without a second chat transport", async () => {
  const build = await Bun.build({ entrypoints: ["src/preload/index.ts"], target: "node", format: "cjs", external: ["electron"],
    define: { __dirname: JSON.stringify("/synthetic/preload") } });
  if (!build.success) throw new Error("Actual desktop preload did not compile");
  const events = new EventEmitter(), calls: unknown[][] = [];
  let api: any;
  const electron = {
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { expect(name).toBe("maibotDesktop"); api = value; } },
    ipcRenderer: {
      on: events.on.bind(events), removeListener: events.removeListener.bind(events),
      invoke: async (...args: unknown[]) => { calls.push(args); },
    },
  };
  runInNewContext(await build.outputs[0].text(), {
    __dirname: "/synthetic/preload", process: { platform: "darwin" }, module: { exports: {} }, exports: {},
    require: (name: string) => {
      if (name === "electron") return electron;
      if (name === "node:path") return nodePath;
      if (name === "node:url") return nodeUrl;
      throw new Error("Unexpected preload dependency: " + name);
    },
  });
  expect(api.localChat).toBeUndefined();
  expect(api.webuiPreloadUrl).toBe("file:///synthetic/preload/webui.cjs");
  await api.getSnapshot();
  await api.services.stop("maibot");
  expect(calls).toEqual([["desktop:getSnapshot"], ["services:stop", "maibot"]]);
});
