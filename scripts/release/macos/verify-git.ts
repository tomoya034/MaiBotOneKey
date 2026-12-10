import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectMacGit } from "./prepare-git";

// Sign only disposable copies. Apple signing may resize __LINKEDIT's virtual
// mapping; all remaining load commands and unsigned file bytes must match.
export async function unsignedGitHash(file: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "onekey-git-code-"));
  try {
    const copy = join(root, "native");
    await copyFile(file, copy);
    execFileSync("/usr/bin/codesign", ["--remove-signature", copy], { stdio: "pipe" });
    const bytes = await readFile(copy);
    if (bytes.readUInt32LE(0) !== 0xfeedfacf) throw new Error("Expected a thin Mach-O64 Git executable");
    let offset = 32;
    for (let i = 0; i < bytes.readUInt32LE(16); i++) {
      const command = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
      if (size < 8 || offset + size > bytes.length) throw new Error("Malformed Git load command");
      if (command === 0x19 && bytes.toString("ascii", offset + 8, offset + 24).replace(/\0.*$/u, "") === "__LINKEDIT") bytes.writeBigUInt64LE(0n, offset + 32);
      offset += size;
    }
    return createHash("sha256").update(bytes).digest("hex");
  } finally { await rm(root, { recursive: true, force: true }); }
}

export async function verifyPackagedMacGit(source: string, packaged: string) {
  const expected = await inspectMacGit(source), actual = await inspectMacGit(packaged);
  if (JSON.stringify(expected.links) !== JSON.stringify(actual.links) || JSON.stringify(expected.native) !== JSON.stringify(actual.native)
      || expected.files.length !== actual.files.length) throw new Error("Packaged Git layout differs from the verified build");
  const native = new Set(expected.native.map(file => file.path));
  for (let i = 0; i < expected.files.length; i++) {
    const a = expected.files[i]!, b = actual.files[i]!;
    if (a.path !== b.path || a.mode !== b.mode) throw new Error(`Packaged Git path or permissions differ: ${a.path}`);
    const same = native.has(a.path) ? await unsignedGitHash(join(source, a.path)) === await unsignedGitHash(join(packaged, a.path)) : a.sha256 === b.sha256;
    if (!same) throw new Error(`Packaged Git contents differ: ${a.path}`);
  }
  if (!(await readFile(join(source, ".onekey-git-manifest.json"))).equals(await readFile(join(packaged, ".onekey-git-manifest.json")))) throw new Error("Packaged Git provenance differs");
  return { files: actual.files.length, links: actual.links.length, native: actual.native.length };
}
