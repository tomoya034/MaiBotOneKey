import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, lstat, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { prepareMacNodePty } from "./prepare-node-pty";
import { prepareMacElectron } from "./prepare-electron";
import { prepareMacGit } from "./prepare-git";

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("macOS Alpha runtime preparation requires darwin/arm64");
await prepareMacElectron();
await prepareMacNodePty();
await prepareMacGit();
const manifest = JSON.parse(await readFile("resources/macos/runtime-manifest.json", "utf8"));
const cache = resolve(".cache/macos-payload"); await mkdir(cache, { recursive: true });
async function verifiedFile(url: string, sha: string, file: string): Promise<string> {
  if (!existsSync(file)) {
    const response = await fetch(url); if (!response.ok) throw new Error(`Download failed: ${response.status} ${url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error(`SHA-256 mismatch: ${url}`);
    await writeFile(file, bytes);
  }
  if (createHash("sha256").update(await readFile(file)).digest("hex") !== sha) throw new Error(`SHA-256 mismatch: ${file}`);
  return file;
}
const archive = await verifiedFile(manifest.source, manifest.sha256, process.env.ONEKEY_PYTHON_ARCHIVE ?? join(cache, "python.tar.gz"));
const wheel = await verifiedFile(manifest.bootstrap.source, manifest.bootstrap.sha256, join(cache, "packaging-26.3-py3-none-any.whl"));
const staging = join(cache, `seed-${process.pid}`); await rm(staging, { recursive: true, force: true }); await mkdir(staging);
execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", staging]);
const seed = join(staging, "python");
async function sanitize(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name); const stat = await lstat(path);
    if (stat.isSymbolicLink()) {
      const target = await realpath(path); const diff = relative(seed, target);
      if (isAbsolute(diff) || diff === ".." || diff.startsWith(`..${sep}`)) throw new Error(`Runtime symlink escapes seed: ${path}`);
    } else if (stat.isDirectory()) await sanitize(path);
    else if (/\.(exe|dll|pyd|bat|cmd|pyc)$/iu.test(entry.name)) await rm(path);
  }
}
await sanitize(seed);
execFileSync(join(seed, manifest.executable), ["-B", "-I", "-m", "pip", "install", "--no-deps", "--no-compile", "--no-index", wheel],
  { stdio: "inherit", env: { ...process.env, PIP_CONFIG_FILE: "/dev/null", PIP_NO_CACHE_DIR: "1" } });
const nativeLibraries: Array<{ path: string; dependencies: string[] }> = [];
async function inventory(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { await inventory(path); continue; }
    const bytes = await readFile(path);
    if (["cffaedfe", "cefaedfe", "cafebabe", "bebafeca"].includes(bytes.subarray(0, 4).toString("hex"))) {
      const dependencies = execFileSync("/usr/bin/otool", ["-L", path], { encoding: "utf8" }).trim().split("\n").slice(1).map(line => line.trim());
      nativeLibraries.push({ path: relative(seed, path), dependencies });
    }
  }
}
await inventory(seed);
await writeFile(join(seed, ".onekey-runtime-manifest.json"), JSON.stringify({ ...manifest, nativeLibraries }, null, 2));
await mkdir("runtime", { recursive: true }); await rm("runtime/python", { recursive: true, force: true });
await rename(seed, resolve("runtime/python")); await rm(staging, { recursive: true, force: true });
const helper = resolve("node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper");
await chmod(helper, 0o755); // Build-time only: never repair a signed app at runtime.
await mkdir(dirname(resolve(".cache/macos-payload/ready.json")), { recursive: true });
await writeFile(".cache/macos-payload/ready.json", JSON.stringify({ python: manifest.version, packaging: manifest.bootstrap.version, arch: process.arch }));
console.log("Verified macOS seed and PTY helper ready for packaging");
