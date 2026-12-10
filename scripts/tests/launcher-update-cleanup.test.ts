import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanupLauncherUpdateDownloads } from "../../src/main/services/launcher-update-cleanup";
import type { RuntimePaths } from "../../src/shared/contracts";

test("startup retires enumerated stale installers and their empty container", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-update-cleanup-test-")), updates = join(root, "updates");
  try {
    await mkdir(updates); await writeFile(join(updates, "old.zip"), "old");
    expect(await cleanupLauncherUpdateDownloads({ userDataRoot: root } as RuntimePaths)).toEqual({ removed: ["old.zip"], failed: [] });
    expect(await readdir(updates).catch(error => error.code)).toBe("ENOENT");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("startup cache retirement preserves a new download arriving after its directory snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-update-cleanup-test-"));
  try {
    // Isolate the scheduling hook from every other test. Filesystem operations
    // remain real; only pause after removing the old enumerated installer.
    const script = `import {mock} from 'bun:test';
      const fs = await import('node:fs/promises'); const originalRm = fs.rm;
      const {join}=await import('node:path');
      const root=${JSON.stringify(root)}, updates=join(root,'updates'), old=join(updates,'old.zip'), fresh=join(updates,'new.zip');
      await fs.mkdir(updates); await fs.writeFile(old,'old');
      mock.module('node:fs/promises',()=>({...fs,rm:async(path,options)=>{
        await originalRm(path,options);
        if(String(path)===old) await fs.writeFile(fresh,'new download');
      }}));
      const {cleanupLauncherUpdateDownloads}=await import(${JSON.stringify(resolve("src/main/services/launcher-update-cleanup.ts"))});
      const result=await cleanupLauncherUpdateDownloads({userDataRoot:root});
      const retained=await fs.readFile(fresh,'utf8').catch(()=>null);
      console.log(JSON.stringify({retained,result}));`;
    const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 3_000 });
    if (child.status !== 0) throw new Error(child.stderr || String(child.error));
    expect(child.status).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.result).toEqual({ removed: ["old.zip"], failed: [] });
    expect(result.retained).toBe("new download");
  } finally { await rm(root, { recursive: true, force: true }); }
});
