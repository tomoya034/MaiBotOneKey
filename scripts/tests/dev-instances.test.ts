import { expect, test } from "bun:test";
import { delimiter, dirname, join, resolve } from "node:path";
import { developmentInstanceRoot, DEV_INSTANCES_ENV, DEV_MODE_ENV } from "../../src/main/services/service-startup-defaults";

test("multi-instance development is opt-in, workspace-scoped and separate from production", () => {
  const workspace = resolve("workspace-a"), appData = resolve("test-appdata");
  const env = { [DEV_INSTANCES_ENV]: "1", [DEV_MODE_ENV]: "pypi" };
  expect(developmentInstanceRoot(workspace, appData, false, {})).toBeUndefined();
  expect(developmentInstanceRoot(workspace, appData, true, env)).toBeUndefined();
  const root = developmentInstanceRoot(workspace, appData, false, env)!;
  expect(root.startsWith(join(appData, "MaiBotOneKeyDesktop", "dev-instances"))).toBe(true);
  expect(root).not.toBe(developmentInstanceRoot(resolve("workspace-b"), appData, false, env));
  expect(() => developmentInstanceRoot(workspace, appData, false, { ...env, [DEV_MODE_ENV]: "source" })).toThrow("不要与固定源码模式混用");
});

test("dedicated test command forwards dry-run without launching Electron", async () => {
  const proc = Bun.spawn([process.execPath, "run", "dev:instances", "--dry-run"], {
    cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) },
  });
  const output = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(output).toContain("多实例测试");
  expect(output).toContain("不导入正式版");
  expect(output).not.toContain("默认 MaiBot 目录");
});

test("official --instances entry uses the existing isolated profile and rejects source mode", async () => {
  const run = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, "scripts/dev/start-dev.ts", ...args, "--dry-run"], {
      cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe",
    });
    return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  };
  const isolated = await run(["--instances"]);
  expect(isolated[2]).toBe(0);
  expect(isolated[0]).toContain("dev-instances");
  expect(isolated[0]).toContain("不导入正式版");
  expect(isolated[0]).not.toContain("默认 MaiBot 目录");
  const source = await run(["--mode", "source", "--instances"]);
  expect(source[2]).toBe(1);
  expect(source[1]).toContain("不要与固定源码模式混用");
  expect(source[1]).not.toContain("源码目录无效");
});
