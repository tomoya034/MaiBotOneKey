import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describeStartupFailure, presentFatalStartupError, writeStartupFailureLog } from "../../src/main/services/startup-failure";

test("early macOS fatal errors wait for native readiness and exit after reporting the original error", async () => {
  let ready!: () => void;
  const native = new Promise<void>(resolve => { ready = resolve; });
  const original = Object.assign(new Error("registry permission denied"), { code: "EACCES" });
  const calls: unknown[] = [];
  const pending = presentFatalStartupError(original, {
    platform: "darwin", ready: false, whenReady: () => native,
    report: error => { calls.push(error); }, exit: code => { calls.push(code); },
  });
  expect(calls).toEqual([]);
  ready(); await pending;
  expect(calls).toEqual([original, 1]);
});

test("ready macOS and other platforms preserve immediate fatal reporting", async () => {
  for (const [platform, ready] of [["darwin", true], ["win32", false]] as const) {
    const calls: unknown[] = [];
    const pending = presentFatalStartupError("original", {
      platform, ready, whenReady: () => { throw new Error("must not wait"); },
      report: error => { calls.push(error); }, exit: code => { calls.push(code); },
    });
    expect(calls).toEqual(["original", 1]);
    await pending;
  }
});

test("readiness rejection still reports the original failure and reporting failure still exits", async () => {
  const original = new Error("original");
  const calls: unknown[] = [];
  await expect(presentFatalStartupError(original, {
    platform: "darwin", ready: false, whenReady: () => Promise.reject(new Error("ready failed")),
    report: error => { calls.push(error); throw new Error("dialog failed"); },
    exit: code => { calls.push(code); },
  })).rejects.toThrow("dialog failed");
  expect(calls).toEqual([original, 1]);
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(join(resolve(tmpdir()), "maibot-startup-failure-test-"))) throw new Error("Unexpected cleanup path");
    rmSync(root, { recursive: true, force: true });
  }
});
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "maibot-startup-failure-test-"));
  roots.push(root);
  return root;
}

test("permission failures explain the affected path and recovery without claiming a specific cause", () => {
  for (const code of ["EPERM", "EACCES"]) {
    const path = "C:\\Users\\user\\AppData\\Roaming\\MaiBotOneKeyDesktop\\launcher\\registry-write.lock";
    const result = describeStartupFailure(Object.assign(new Error("access denied"), { code, path }), "win32");
    expect(result.title).toContain("无法访问");
    expect(result.message).toContain(path);
    expect(result.message).toContain("仅凭此错误无法确定");
    expect(result.message).toContain("属性 → 安全");
    expect(result.message).toContain("请勿直接删除");
  }
});

test("macOS permission recovery names native tools without Windows administrator advice", () => {
  const result = describeStartupFailure(Object.assign(new Error("denied"), { code: "EACCES", path: "/private/test/registry" }), "darwin");
  expect(result.message).toContain("Finder");
  expect(result.message).toContain("活动监视器");
  expect(result.message).toContain("不要关闭 Gatekeeper 或 SIP");
  expect(result.message).not.toContain("以管理员身份运行");
  expect(result.message).not.toContain("Windows 安全中心");
});

test("other startup errors retain their original explanation", () => {
  for (const error of [new Error("实例索引正被其他启动器修改"), "启动器已在运行", null]) {
    expect(describeStartupFailure(error)).toEqual({
      title: "MaiBot OneKey 启动失败",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

test("an unwritable primary log location falls back and preserves the original stack", () => {
  const root = fixture();
  const primary = join(root, "blocked");
  writeFileSync(primary, "not a directory");
  const fallback = join(root, "fallback");
  const error = Object.assign(new Error("permission denied for registry"), { code: "EPERM" });
  const result = writeStartupFailureLog(error, [primary, fallback]);
  expect(result).toContain("备用位置");
  expect(result).toContain(join(fallback, "desktop.log"));
  const log = readFileSync(join(fallback, "desktop.log"), "utf8");
  expect(log).toContain(error.stack!);
  expect(log).toContain(primary);
});

test("normal logging succeeds without creating fallback logs", () => {
  const root = fixture();
  const result = writeStartupFailureLog("startup failed", [root]);
  expect(result).toBe(`诊断日志：${join(root, "desktop.log")}`);
  expect(readFileSync(join(root, "desktop.log"), "utf8")).toContain("startup failed");
});

test("failure of every log destination returns a screenshot hint instead of throwing", () => {
  const root = fixture();
  const blocked = join(root, "blocked");
  writeFileSync(blocked, "not a directory");
  expect(writeStartupFailureLog(new Error("original failure"), [blocked, blocked])).toContain("可截图");
});
