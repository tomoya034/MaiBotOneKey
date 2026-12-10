import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistenceProblem } from "../../src/main/services/deployment-recovery";
import { MaiBotDeploymentManager } from "../../src/main/services/maibot-deployment-manager";
import { MacSafeUpdate } from "../../src/main/services/macos-safe-update";
import type { RuntimePaths } from "../../src/shared/contracts";
const roots: string[] = [];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
(process.platform === "darwin" ? test : test.skip)("failed empty Host first install can retry; malformed journal and preexisting Host data cannot", async () => {
  const root=await mkdtemp(join(tmpdir(),"onekey-fresh-host-"));roots.push(root);
  const id="new-host-install", dir=join(root,".onekey/transactions",id);await mkdir(dir,{recursive:true});
  const journal={schema:3,id,root,phase:"failed",present:[],dataFormat:"host-bots-v1",target:{coreVersion:"1.4.3",dashboardVersion:"1.10.3"}};
  const file=join(dir,"journal.json");await writeFile(file,JSON.stringify(journal));
  expect(persistenceProblem(root)).toBeUndefined();
  await writeFile(file,JSON.stringify({...journal,dataFormat:"unknown"}));expect(persistenceProblem(root)).toBeDefined();
  await writeFile(file,JSON.stringify(journal));await mkdir(join(root,"host"));await writeFile(join(root,"host","user-data"),"preserve");
  expect(persistenceProblem(root)).toBeDefined();
});

(process.platform === "darwin" ? test : test.skip)("empty Core143 first install validates a real empty snapshot before package work and can retry", async () => {
  const base=await mkdtemp(join(tmpdir(),"onekey-empty-host-"));roots.push(base);
  const root=join(base,"Core"),runtimeRoot=join(base,"runtime"),assets=join(base,"macos-update");
  await mkdir(root);await mkdir(runtimeRoot);await mkdir(assets);
  const policy=JSON.parse(await readFile(join(import.meta.dir,"../../resources/macos/compatibility.json"),"utf8"));
  const digest="a".repeat(64);policy.targets["1.4.3"].coreSha256=digest;
  await writeFile(join(assets,"compatibility.json"),JSON.stringify(policy));
  const paths={maibotRoot:root,runtimeRoot,activeInstanceId:"fresh-test"} as RuntimePaths;
  const manager=new MacSafeUpdate(paths,{
    freeBytes:async()=>10*1024**3,
    fetch:(async()=>Response.json({urls:[{filename:"maibot-1.4.3-py3-none-any.whl",url:"https://files.pythonhosted.org/synthetic.whl",yanked:false,digests:{sha256:digest}}]})) as typeof fetch,
    python:()=>({getPythonPath:()=>"/usr/bin/python3"}) as any,
    checkpoint:name=>{if(name==="snapshot")throw Error("STOP-AFTER-VALIDATED-EMPTY-SNAPSHOT");},
  });
  await expect(manager.install("1.4.3",new AbortController().signal)).rejects.toThrow("STOP-AFTER-VALIDATED-EMPTY-SNAPSHOT");
  const tx=join(root,".onekey/transactions",(await readdir(join(root,".onekey/transactions")))[0]);
  expect(await readdir(join(tx,"snapshot"))).toEqual([]);
  const journal=JSON.parse(await readFile(join(tx,"journal.json"),"utf8"));
  expect(journal.present).toEqual([]);expect(journal.phase).toBe("failed");
  expect(persistenceProblem(root)).toBeUndefined();
});

(process.platform === "darwin" ? test : test.skip)("automatic fresh installation selects a listed, reviewed fresh target before opening a transaction", async () => {
  const base = await mkdtemp(join(tmpdir(), "onekey-fresh-versions-"));
  roots.push(base);
  const paths = { maibotRoot: join(base, "Core"), runtimeRoot: join(base, "runtime"), userDataRoot: base } as RuntimePaths;
  await mkdir(paths.maibotRoot);
  await mkdir(join(base, "macos-update"));
  const policy = JSON.parse(await readFile(join(import.meta.dir, "../../resources/macos/compatibility.json"), "utf8"));
  const host = policy.targets["1.4.3"];
  delete policy.targets["1.4.9"]; // This fixture exercises an unlisted newer release.
  policy.targets["1.4.5"] = { ...host, from: ["1.4.3"] };
  policy.targets["1.4.4"] = { ...host, approval: "isolated-test", testInstances: [] };
  await writeFile(join(base, "macos-update/compatibility.json"), JSON.stringify(policy));
  const manager = new MaiBotDeploymentManager(paths);
  const available = ["1.4.9", "1.4.8", "1.4.5", "1.4.4", "1.4.3"];
  const python = manager.getPython();
  spyOn(manager, "getPython").mockReturnValue(python);
  spyOn(python, "listMaiBotVersions").mockImplementation(async () => ({
    packageName: "maibot", versions: available.map(version => ({version, isPrerelease: false, isDev: false})),
    sourceUrl: "https://pypi.org/simple", output: [], fetchedAt: Date.now(),
  }));
  const install = spyOn(manager, "install").mockRejectedValue(new Error("selected"));
  await expect(manager.ensureInstalled()).rejects.toThrow("selected");
  expect(install.mock.calls[0]?.[0]).toBe("1.4.3");
  available.pop();
  await expect(manager.ensureInstalled()).rejects.toThrow("兼容");
  expect(install).toHaveBeenCalledTimes(1);
});

(process.platform === "darwin" ? test : test.skip)("general first install selects reviewed149 without a TEST identity and never an unreviewed future release", async () => {
  const base = await mkdtemp(join(tmpdir(), "onekey-general-fresh-149-"));
  roots.push(base);
  const paths = { maibotRoot: join(base, "Core"), runtimeRoot: join(base, "runtime"), userDataRoot: base } as RuntimePaths;
  await mkdir(paths.maibotRoot);
  await mkdir(join(base, "macos-update"));
  await writeFile(join(base, "macos-update/compatibility.json"), await readFile("resources/macos/compatibility.json"));
  const manager = new MaiBotDeploymentManager(paths), python = manager.getPython();
  spyOn(manager, "getPython").mockReturnValue(python);
  spyOn(python, "listMaiBotVersions").mockResolvedValue({ packageName:"maibot",
    versions:[{version:"1.5.0rc1",isPrerelease:true,isDev:false}, ...["1.4.10","1.4.9","1.4.3"].map(version=>({version,isPrerelease:false,isDev:false}))],
    sourceUrl:"https://pypi.org/simple",output:[],fetchedAt:Date.now(),
  });
  const install = spyOn(manager, "install").mockRejectedValue(new Error("selected-before-transaction"));
  await expect(manager.ensureInstalled()).rejects.toThrow("selected-before-transaction");
  expect(install.mock.calls[0]?.[0]).toBe("1.4.9");
  expect(await readdir(paths.maibotRoot)).toEqual([]);
});
