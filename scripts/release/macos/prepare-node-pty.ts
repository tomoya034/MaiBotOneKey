import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, symlink, writeFile, chmod } from "node:fs/promises";
import { resolve, join, dirname, isAbsolute } from "node:path";

// Contributor build step only. End users use the already signed native payload.
export async function prepareMacNodePty(): Promise<void> {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("node-pty backport requires darwin/arm64");
  const root = resolve("node_modules/node-pty");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (pkg.version !== "1.1.0") throw new Error("Review/remove the Mac node-pty backport after an upstream version change");
  const pristine = await readFile(join(root, "src/unix/pty.cc"));
  const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
  if (sha(pristine) !== "5e1005d6bdcfbe97b486ee415419fe7adae99035047f07340fbad36419e0bae6") throw new Error("Unexpected node-pty source; refusing a fuzzy native patch");
  const patch = resolve("resources/macos/patches/node-pty-1.1.0-darwin.patch");
  const staging = resolve(".cache/macos-payload/node-pty-source");
  await rm(staging, { recursive: true, force: true });
  await cp(root, staging, { recursive: true, filter: path => !path.includes("/node-pty/node_modules") });
  await symlink(resolve("node_modules"), join(staging, "node_modules"), "dir");
  execFileSync("/usr/bin/patch", ["--batch", "--fuzz=0", "-p1", "-i", patch], { cwd: staging, stdio: "inherit" });
  const gypFile = join(staging, "binding.gyp");
  await writeFile(gypFile, (await readFile(gypFile, "utf8")).replace(/"MACOSX_DEPLOYMENT_TARGET":"10\.7"/gu, '"MACOSX_DEPLOYMENT_TARGET":"14.0"'));
  const electron = JSON.parse(await readFile("resources/macos/electron-runtime.json", "utf8")).version;
  if (!/^\d+\.\d+\.\d+$/u.test(electron)) throw new Error("Invalid pinned Mac Electron target");
  const nodeGyp = resolve("node_modules/node-gyp/bin/node-gyp.js");
  const retainedNode = resolve(".cache/macos-payload/build-tools/node");
  const buildNode = process.env.ONEKEY_BUILD_NODE ?? (existsSync(retainedNode) ? retainedNode : "node");
  const buildPath = isAbsolute(buildNode) ? `${dirname(buildNode)}:${process.env.PATH ?? "/usr/bin:/bin"}` : process.env.PATH;
  execFileSync(buildNode, [nodeGyp, "rebuild", `--target=${electron}`, "--arch=arm64",
    "--dist-url=https://electronjs.org/headers", `--devdir=${resolve(".cache/electron-headers")}`],
    { cwd: staging, stdio: "inherit", env: { ...process.env, PATH: buildPath, MACOSX_DEPLOYMENT_TARGET: "14.0" } });
  const payload = join(root, "prebuilds/darwin-arm64");
  await mkdir(payload, { recursive: true });
  const binaries: Array<{ name: string; sha256: string }> = [];
  for (const name of ["pty.node", "spawn-helper"]) {
    const source = join(staging, "build/Release", name);
    const description = execFileSync("/usr/bin/file", ["-b", source], { encoding: "utf8" });
    if (!description.includes("arm64")) throw new Error(`Wrong node-pty build architecture: ${description}`);
    await cp(source, join(payload, name));
    await chmod(join(payload, name), 0o755);
    binaries.push({ name, sha256: sha(await readFile(source)) });
  }
  await writeFile(".cache/macos-payload/node-pty-native.json", JSON.stringify({ version: pkg.version, electron,
    platform: "darwin", arch: "arm64", patchSHA256: sha(await readFile(patch)),
    sourceSHA256: sha(pristine), upstream: ["https://github.com/microsoft/node-pty/pull/882", "https://github.com/microsoft/node-pty/pull/931"],
    changes: "Mac-only bounded low-fd cleanup, parent slave/master error ownership, kqueue close; Windows native payload unchanged",
    binaries, signature: "build hashes before final app signing" }, null, 2));
}

if (import.meta.main) await prepareMacNodePty();
