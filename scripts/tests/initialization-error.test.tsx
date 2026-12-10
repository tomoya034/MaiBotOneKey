import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InitializationWizard } from "../../src/renderer/src/components/app/InitializationWizard";
import { createPreviewSnapshot } from "../../src/renderer/src/lib/desktop-preview";

function renderFailure(message: string): string {
  const snapshot = createPreviewSnapshot();
  snapshot.services[0] = { ...snapshot.services[0], status: "error", error: message };
  const noop = () => {};
  return renderToStaticMarkup(<InitializationWizard snapshot={snapshot} onSnapshot={noop} onOpenTab={noop}
    onPreparingChange={noop} onRecoveryAvailableChange={noop} webuiState="loading" onReloadWebui={noop} />);
}

test("first-install failure keeps the actionable summary and folds the technical cause", () => {
  const html = renderFailure("Error invoking remote method 'services:start': Error: 安装未完成。\n\n技术详情：pip traceback");
  expect(html).toContain("安装未完成。");
  expect(html).not.toContain("Error invoking remote method");
  expect(html).toContain("<details>");
  expect(html).toMatch(/<pre[^>]*>pip traceback<\/pre>/);
  expect(html.match(/pip traceback/g)).toHaveLength(1);
  expect(html).toContain("复制错误");
  expect(html).toContain("重试");
});

test("plain startup errors stay selectable without an empty disclosure", () => {
  const html = renderFailure("未能连接 WebUI");
  expect(html).toContain("未能连接 WebUI");
  expect(html).toContain("复制错误");
  expect(html).not.toContain("<details");
});
