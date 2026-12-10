import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMacCandidateHost } from "../../src/main/services/macos-candidate-host";
const roots: string[] = [], native = process.platform === "darwin" ? test : test.skip;
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "onekey-candidate-guard-")); roots.push(root);
  const id = "TEST-generation", candidate = join(root, ".onekey/transactions", id, "candidate"), environment = join(root, ".onekey/environments", id);
  await mkdir(candidate, { recursive: true }); await mkdir(environment, { recursive: true });
  const options = { version: "1.4.3", environment, agreementEnv: { EULA_AGREE: "a".repeat(32), PRIVACY_AGREE: "b".repeat(32) } };
  return { root, id, candidate, environment, options };
}

native("a live root or unaccepted/unknown version fails before executing Python", async () => {
  const f = await fixture();
  await expect(startMacCandidateHost(f.root, "/must-not-run", f.options)).rejects.toThrow("事务资料副本");
  await expect(startMacCandidateHost(f.candidate, "/must-not-run", { ...f.options, version: "1.5.0" })).rejects.toThrow("格式");
  await expect(startMacCandidateHost(f.candidate, "/must-not-run", { ...f.options, agreementEnv: { ...f.options.agreementEnv, EULA_AGREE: "not-accepted" } })).rejects.toThrow("条款记录");
});
native("another retained generation must never be reused as a writable candidate runtime", async () => {
  const f = await fixture();
  await expect(startMacCandidateHost(f.candidate, "/must-not-run", { ...f.options, environment: join(f.root, ".onekey/environments/previous-healthy") })).rejects.toThrow("此事务");
});
native("a redirected environments parent cannot grant ownership of an independent Python environment", async () => {
  const f = await fixture(), outside = await fixture(), sentinel = join(outside.environment, "sentinel");
  await writeFile(sentinel, "INDEPENDENT-UNMODIFIED"); await rm(join(f.root, ".onekey/environments"), { recursive: true });
  await symlink(join(outside.root, ".onekey/environments"), join(f.root, ".onekey/environments"));
  await expect(startMacCandidateHost(f.candidate, "/must-not-run", f.options)).rejects.toThrow("重定向");
  expect(await readFile(sentinel, "utf8")).toBe("INDEPENDENT-UNMODIFIED");
});
native("an executable symlink to another runtime and a copied absolute config journal are both refused before spawning", async () => {
  const f = await fixture(), outside = join(f.root, "independent-executable");
  await writeFile(outside, "MUST-NOT-EXECUTE"); const python = join(f.environment, "python"); await symlink(outside, python);
  await expect(startMacCandidateHost(f.candidate, python, f.options)).rejects.toThrow("其他环境");
  await mkdir(join(f.candidate, "host")); await writeFile(join(f.candidate, "host/model-config-transaction.json"), '{"/outside/user.toml":"DO-NOT-REPLAY"}');
  await expect(startMacCandidateHost(f.candidate, python, f.options)).rejects.toThrow("不会在副本中重播");
  expect(await readFile(outside, "utf8")).toBe("MUST-NOT-EXECUTE");
});
