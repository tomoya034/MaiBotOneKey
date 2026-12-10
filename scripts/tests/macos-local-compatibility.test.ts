import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, copyFile, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MacCompatibilityPolicy, assertMacUpdatePath } from "../../src/main/services/macos-compatibility-policy";
import type { RuntimePaths } from "../../src/shared/contracts";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive:true,force:true}); });
async function client(request?: typeof fetch) {
  const root = await mkdtemp(join(tmpdir(), "onekey-local-profile-")); roots.push(root);
  await mkdir(join(root, "macos-update"));
  await copyFile("resources/macos/compatibility.json", join(root, "macos-update/compatibility.json"));
  return new MacCompatibilityPolicy({runtimeRoot:join(root,"runtime"),maibotRoot:join(root,"Core")} as RuntimePaths, {fetch:request});
}
test("reviewed Core143 supports fresh and paired13 upgrade with no signing key, policy service or TEST identity", async () => {
  const provider = await client((async () => {throw Error("No policy/network query expected");}) as typeof fetch);
  for (const before of [undefined, {packageVersion:"1.3.18"}, {packageVersion:"1.3.19",dashboardVersion:"1.9.13+onekey.alpha5"}]) {
    const resolved = await provider.resolve("1.4.3", before);
    expect(resolved.status.serial).toBe(0);
    expect(assertMacUpdatePath(resolved.policy,"1.4.3",before).localCapabilities).toBe(true);
  }
});
test("only an official stable1.4 patch gets a candidate profile, retaining fixed Dashboard and SDK checks", async () => {
  const provider = await client((async () => Response.json({urls:[{filename:"maibot-1.4.4-py3-none-any.whl",url:"https://files.pythonhosted.org/example",yanked:false,digests:{sha256:"a".repeat(64)}}]})) as typeof fetch);
  const result = await provider.resolve("1.4.4", {packageVersion:"1.4.3"});
  expect(result.policy.targets["1.4.4"].coreSha256).toBe("a".repeat(64));
  expect(result.policy.targets["1.4.4"].dashboard).toBe("1.10.3");
  expect(result.policy.targets["1.4.4"].sdkVersion).toBe("2.22.1");
  // A profile grants candidate validation, never proves a real future release passed.
  const base = await provider.resolve("1.4.3");
  for (const version of ["1.4.4rc1", "1.5.0", "2.0.0"])
    expect(() => assertMacUpdatePath(base.policy,version)).toThrow();
  await expect(provider.resolve("1.4.3",{packageVersion:"1.2.0"})).rejects.toThrow();
  await expect(provider.resolve("1.4.3",{packageVersion:"1.4.4"})).rejects.toThrow("降级");
});
test("explicit Host targets retain the reviewed pair and cannot inherit broader migration or instance permissions", async () => {
  const provider = await client((async () => { throw Error("Reviewed targets already contain the official wheel hash"); }) as typeof fetch);
  const path = join(roots.at(-1)!, "macos-update/compatibility.json");
  const policy = JSON.parse(await readFile(path, "utf8"));
  const target = { ...policy.targets["1.4.3"], coreSha256: "a".repeat(64), dashboard: "1.10.9",
    dashboardSha256: "b".repeat(64), sdkVersion: "2.23.0", dataSchema: 63, from: ["fresh"] };
  policy.targets["1.4.9"] = target;
  await writeFile(path, JSON.stringify(policy));
  expect((await provider.resolve("1.4.9")).policy.targets["1.4.9"]).toEqual(target);
  await expect(provider.resolve("1.4.9", {packageVersion: "1.4.3"})).rejects.toThrow("迁移");
  policy.targets["1.4.9"].dataSchema = "63";
  await writeFile(path, JSON.stringify(policy));
  await expect(provider.resolve("1.4.9")).rejects.toThrow("资料版本");
  policy.targets["1.4.9"].dataSchema = 63;
  policy.targets["1.4.9"].approval = "isolated-test";
  policy.targets["1.4.9"].testInstances = [{id: "another-instance", root: "/TEST/other"}];
  await writeFile(path, JSON.stringify(policy));
  await expect(provider.resolve("1.4.9")).rejects.toThrow("TEST");
});
test("a legacy private policy store cannot become a dependency of the normal official Host profile", async () => {
  const provider = await client();
  const file = join(roots.at(-1)!, "Core/compatibility-policy/accepted.json");
  await mkdir(join(roots.at(-1)!, "Core/compatibility-policy"), {recursive:true});
  await writeFile(file, "LEGACY INVALID PRIVATE POLICY; PRESERVE FOR DIAGNOSIS");
  await expect(provider.load()).rejects.toThrow();
  expect((await provider.resolve("1.4.3")).policy.targets["1.4.3"].localCapabilities).toBe(true);
  expect(await readFile(file,"utf8")).toBe("LEGACY INVALID PRIVATE POLICY; PRESERVE FOR DIAGNOSIS");
});

test("bundled Core149 allows reviewed fresh and143 paths for general users while retaining exact pair and migration gates", async () => {
  const policy = JSON.parse(await readFile("resources/macos/compatibility.json", "utf8"));
  const target = policy.targets["1.4.9"];
  expect(target.approval).toBe("general");
  expect(target.testInstances).toBeUndefined();
  for (const before of [undefined, {packageVersion:"1.4.3"}, {packageVersion:"1.4.9"}]) {
    expect(assertMacUpdatePath(policy, "1.4.9", before)).toMatchObject({
      dataSchema:63, dashboard:"1.10.9", sdkVersion:"2.23.0", runtimeLayout:"host-bots-v1",
    });
  }
  const provider = await client((async () => { throw Error("No network query for an already reviewed target"); }) as typeof fetch);
  expect((await provider.resolve("1.4.9", {packageVersion:"1.4.3"})).policy.targets["1.4.9"]).toEqual(target);
  for (const version of ["1.3.18", "1.3.19", "1.4.4"]) {
    expect(() => assertMacUpdatePath(policy, "1.4.9", {packageVersion:version})).toThrow("迁移");
  }
  expect(() => assertMacUpdatePath(policy, "1.4.3", {packageVersion:"1.4.9"})).toThrow("降级");
});
