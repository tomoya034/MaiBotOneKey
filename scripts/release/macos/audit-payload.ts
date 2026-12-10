import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { readdir, readFile, lstat, readlink, writeFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { listPackage } from "@electron/asar";

const bundle = resolve(process.argv[2] ?? "release/macos-alpha/mac-arm64/MaiBot OneKey.app");
const output = process.argv[3] ?? ".cache/macos-payload/audit.json";
const files: Array<{ path: string; mode: number; sha256?: string; link?: string }> = [];
const machO: Array<{ path: string; description: string }> = [];
async function walk(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name); const info = await lstat(path); const name = relative(bundle, path);
    if (info.isSymbolicLink()) { files.push({ path: name, mode: info.mode & 0o777, link: await readlink(path) }); continue; }
    if (info.isDirectory()) { await walk(path); continue; }
    if (/\.(exe|dll|pyd|bat|cmd)$/iu.test(name)) throw new Error(`Windows payload in Mac app: ${name}`);
    if (/\/modules\/(napcat|SnowLuma)\//iu.test(name)) throw new Error(`Optional QQ payload in Core app: ${name}`);
    const bytes = await readFile(path);
    files.push({ path: name, mode: info.mode & 0o777, sha256: createHash("sha256").update(bytes).digest("hex") });
    if (bytes.length >= 4 && ["cffaedfe", "cefaedfe", "cafebabe", "bebafeca"].includes(bytes.subarray(0, 4).toString("hex"))) {
      const description = execFileSync("/usr/bin/file", ["-b", path], { encoding: "utf8" }).trim();
      if (!description.includes("arm64")) throw new Error(`Wrong Mach-O architecture: ${name}: ${description}`);
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], { stdio: "pipe" });
      machO.push({ path: name, description });
    }
  }
}
await walk(bundle);
const asarEntries = listPackage(join(bundle, "Contents/Resources/app.asar"));
for (const entry of asarEntries) {
  if (/\.(exe|dll|pyd|bat|cmd)$/iu.test(entry) || /\/prebuilds\/(win32|linux|darwin-x64)/u.test(entry)) {
    throw new Error(`Wrong-platform payload inside ASAR: ${entry}`);
  }
}
const helper = files.find(file => file.path.endsWith("darwin-arm64/spawn-helper"));
if (!helper || (helper.mode & 0o111) === 0) throw new Error("Missing/non-executable packaged spawn-helper");
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { stdio: "pipe" });
const display = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", bundle], { encoding: "utf8" });
if (display.status !== 0) throw new Error("Unable to inspect verified App signature");
const metadata = display.stdout + display.stderr;
const kind = metadata.includes("Signature=adhoc") ? "ad-hoc" : metadata.includes("Authority=Developer ID Application:") ? "developer-id" : "other";
const team = /^TeamIdentifier=(.+)$/mu.exec(metadata)?.[1];
const signature = kind === "ad-hoc" ? "ad-hoc alpha; Developer ID and notarization not tested"
  : "verified signature; publisher, notarization and Gatekeeper require audit-distribution.py";
await writeFile(output, JSON.stringify({ bundle, files: files.sort((a, b) => a.path.localeCompare(b.path)), machO, asarEntries,
  signature, codeSigning: { kind, teamIdentifier: team && team !== "not set" ? team : null, hardenedRuntime: metadata.includes("(runtime)") }, windowsPayload: false }, null, 2));
console.log(JSON.stringify({ status: "passed", files: files.length, machO: machO.length, output }));
