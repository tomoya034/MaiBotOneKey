import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectMacGit } from "../release/macos/prepare-git";
import { unsignedGitHash } from "../release/macos/verify-git";

const git = resolve(`.cache/macos-payload/git-${require("../../resources/macos/git-runtime.json").version}/bin/git`);

test.skipIf(process.platform !== "darwin" || !existsSync(git))("Git binding accepts real signing changes and rejects changed program bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-git-sign-binding-"));
  try {
    const signed = join(root, "git");
    await copyFile(git, signed);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", signed], { stdio: "pipe" });
    const expected = await unsignedGitHash(git);
    expect(await unsignedGitHash(signed)).toBe(expected);
    const bytes = await readFile(signed);
    bytes[16384] = bytes[16384]! ^ 1;
    await writeFile(signed, bytes);
    expect(await unsignedGitHash(signed)).not.toBe(expected);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("portable Git audit rejects an escaping symlink before accepting a runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-git-link-"));
  try {
    await symlink("../", join(root, "escape"));
    await expect(inspectMacGit(root)).rejects.toThrow("escapes its relocatable payload");
    await rm(join(root, "escape"));
    await symlink("/usr/bin/git", join(root, "escape"));
    await expect(inspectMacGit(root)).rejects.toThrow("escapes its relocatable payload");
  } finally { await rm(root, { recursive: true, force: true }); }
});
