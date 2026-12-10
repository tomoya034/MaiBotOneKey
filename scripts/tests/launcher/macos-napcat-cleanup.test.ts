import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(executable: boolean, hold = false) {
  const root = await mkdtemp(join(tmpdir(), "onekey-napcat-"));
  roots.push(root);
  const app = join(root, "QQ.app");
  const container = join(root, "qq-container");
  const runtime = join(root, "napcat-package");
  await mkdir(runtime);
  await writeFile(join(runtime, "napcat.mjs"), "fixture");
  const documents = join(container, "Documents");
  const packageJson = join(app, "Contents", "Resources", "app", "package.json");
  const exe = join(app, "Contents", "MacOS", "QQ");
  await mkdir(join(app, "Contents", "Resources", "app"), { recursive: true });
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await mkdir(join(documents, "napcat", "config"), { recursive: true });
  const original = '{"main":"./app_launcher/index.js"}\n';
  await writeFile(packageJson, original);
  const foreignLoader = join(documents, "loadNapCat.js");
  const foreignRuntime = join(documents, "napcat", "foreign.txt");
  const config = join(documents, "napcat", "config", "keep.json");
  for (const path of [foreignLoader, foreignRuntime, config]) await writeFile(path, "unchanged");
  if (executable) {
    await writeFile(exe, '#!/bin/bash\nset -eu\n' +
      'test "$1" = "--no-sandbox"\n' +
      'grep -q "loadNapCat.js" "$TEST_QQ_PACKAGE"\n' +
      'test -f "$NAPCAT_WORKDIR/loadNapCat.js"\n' +
      'test -f "$NAPCAT_WORKDIR/config/keep.json"\n' +
      'printf "%s" "$$" > "$TEST_RUNTIME_RECEIPT.pid"\n' +
      'printf "%s" "$NAPCAT_WORKDIR" > "$TEST_RUNTIME_RECEIPT"\n' +
      (hold ? 'trap \'exit 0\' TERM HUP INT\nwhile :; do sleep 0.05; done\n' : ''));
    await chmod(exe, 0o700);
  }
  const receipt = join(root, "runtime-receipt");
  const run = () => Bun.spawn(["/bin/bash", resolve("resources/napcat/napcat-macos-launch.sh"), "--runtime-root", runtime], {
    env: { ...process.env, NAPCAT_QQ_APP: app, NAPCAT_QQ_CONTAINER: container,
      TEST_QQ_PACKAGE: packageJson, TEST_RUNTIME_RECEIPT: receipt },
  });
  return { run, packageJson, original, receipt, foreign: [foreignLoader, foreignRuntime, config] };
}

test.skipIf(process.platform !== "darwin")("an unsuccessful NapCat launch never cleans unrelated QQ paths", async () => {
  const testRun = await fixture(false);
  expect(await testRun.run().exited).toBe(1);
  for (const path of testRun.foreign) expect(await readFile(path, "utf8")).toBe("unchanged");
  expect(await readFile(testRun.packageJson, "utf8")).toBe(testRun.original);
});

test.skipIf(process.platform !== "darwin")("NapCat restores its own patch and removes only the runtime it created", async () => {
  const testRun = await fixture(true);
  expect(await testRun.run().exited).toBe(0);
  const ownedRuntime = await readFile(testRun.receipt, "utf8");
  expect(existsSync(ownedRuntime)).toBe(false);
  for (const path of testRun.foreign) expect(await readFile(path, "utf8")).toBe("unchanged");
  expect(await readFile(testRun.packageJson, "utf8")).toBe(testRun.original);
});

test.skipIf(process.platform !== "darwin")("only the owning launcher may stop a running QQ child", async () => {
  const testRun = await fixture(true, true);
  const owner = testRun.run();
  const unrelated = Bun.spawn(["/bin/sleep", "10"]);
  try {
    const deadline = Date.now() + 2500;
    while (!existsSync(testRun.receipt) && owner.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    const runtime = await readFile(testRun.receipt, "utf8");
    expect(await testRun.run().exited).toBe(1);
    expect(existsSync(runtime)).toBe(true);
    expect(await readFile(testRun.packageJson, "utf8")).not.toBe(testRun.original);
    owner.kill("SIGTERM");
    expect(await owner.exited).toBe(143);
    expect(unrelated.exitCode).toBeNull();
    const ownedPid = Number(await readFile(testRun.receipt + ".pid", "utf8"));
    expect(() => process.kill(ownedPid, 0)).toThrow("ESRCH");
    expect(await readFile(testRun.packageJson, "utf8")).toBe(testRun.original);
    expect(existsSync(runtime)).toBe(false);
    for (const path of testRun.foreign) expect(await readFile(path, "utf8")).toBe("unchanged");
  } finally {
    if (owner.exitCode === null) owner.kill("SIGTERM");
    if (unrelated.exitCode === null) unrelated.kill();
    await Promise.all([owner.exited, unrelated.exited]);
  }
});
