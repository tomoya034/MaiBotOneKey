import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MessagePlatformPanel } from "../../src/renderer/src/components/app/MessagePlatformPanel";
import { createPreviewSnapshot } from "../../src/renderer/src/lib/desktop-preview";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => Object.defineProperty(globalThis, "localStorage", {
  configurable: true, value: { getItem: () => null },
}));
afterEach(() => {
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

function renderPanel(platform: "darwin" | "win32", configured = false, official = false): string {
  const snapshot = createPreviewSnapshot();
  snapshot.platform = platform;
  snapshot.initState.coreOnly = false; // An older snapshot cannot override the backend's Mac platform restriction.
  snapshot.initState.messagePlatformConfigured = configured;
  snapshot.initState.qqProtocol = official ? "official" : "napcat";
  snapshot.initState.qqAccount = configured && !official ? "100001" : undefined;
  const noop = () => {};
  return renderToStaticMarkup(<MessagePlatformPanel active snapshot={snapshot} onSnapshot={noop}
    onOpenPluginConfig={noop} onOpenAdapterMarketplace={noop} onOpenAdapterManagement={noop}
    onOpenTerminalSession={noop} onStartService={noop} onStopService={noop}
    serviceActionBusy={null} />);
}

test("Mac setup omits local protocol installation and credential entry workflows", () => {
  const html = renderPanel("darwin");
  expect(html).toContain("macOS 暂不支持本地 QQ 协议端");
  expect(html).toContain("打开插件市场");
  expect(html).toContain("打开适配器管理");
  expect(html).not.toContain("新增平台");
  expect(html).not.toContain("协议端选择");
  expect(html).not.toContain("AppSecret");
});

test("imported Mac settings stay visible with official plugin configuration access", () => {
  const local = renderPanel("darwin", true);
  expect(local).toContain("QQ 100001");
  expect(local).toContain("查看适配器设置");
  expect(local).not.toContain("高级设置");
  const official = renderPanel("darwin", true, true);
  expect(official).toContain("查看官方适配器设置");
  expect(official).not.toContain("已保存的 NapCat 设置");
});

test("supported Windows configuration workflows remain reachable", () => {
  expect(renderPanel("win32")).toContain("新增平台");
  const configured = renderPanel("win32", true);
  expect(configured).toContain("协议端选择");
  expect(configured).toContain("高级设置");
  expect(configured).not.toContain("macOS 暂不支持");
});
