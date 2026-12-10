import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Contributor-only preparation. No runtime download or repair of signed Apps. */
export async function prepareMacElectron(): Promise<string> {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Mac runtime requires darwin/arm64");
  const manifest = JSON.parse(await readFile("resources/macos/electron-runtime.json", "utf8"));
  const { version, sha256 } = manifest;
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[a-f0-9]{64}$/u.test(sha256)
      || manifest.platform !== "darwin" || manifest.arch !== "arm64"
      || manifest.source !== `https://github.com/electron/electron/releases/download/v${version}/electron-v${version}-darwin-arm64.zip`) {
    throw new Error("Invalid pinned Mac Electron source");
  }
  const cache = resolve(".cache/macos-payload"); await mkdir(cache, { recursive: true });
  const archive = join(cache, `electron-${version}-darwin-arm64.zip`);
  const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
  if (!existsSync(archive)) {
    const partial = `${archive}.${process.pid}.partial`;
    await writeFile(partial, "", { flag: "wx" });
    try {
      execFileSync("/usr/bin/curl", ["--fail", "--location", "--silent", "--show-error", "--proto", "=https", "--proto-redir", "=https",
        "--connect-timeout", "20", "--max-time", "180", "--output", partial, manifest.source], { stdio: "inherit" });
      if (hash(await readFile(partial)) !== sha256) throw new Error("Official Electron archive SHA-256 mismatch");
      await rename(partial, archive);
    } catch (error) { await rm(partial, { force: true }); throw error; }
  }
  if (hash(await readFile(archive)) !== sha256) throw new Error("Cached Electron archive SHA-256 mismatch");
  // Re-extract verified bytes; an old or modified extracted runtime is never silently reused.
  const staging = join(cache, `electron-staging-${process.pid}`), destination = join(cache, `electron-${version}`);
  await mkdir(staging);
  try {
    execFileSync("/usr/bin/ditto", ["-x", "-k", archive, staging]);
    if ((await readFile(join(staging, "version"), "utf8")).trim() !== version) throw new Error("Electron version mismatch");
    const binary = join(staging, "Electron.app/Contents/MacOS/Electron");
    const info = execFileSync("/usr/bin/file", ["-b", binary], { encoding: "utf8" });
    if (!info.includes("arm64") || info.includes("x86_64")) throw new Error("Electron architecture mismatch");
    await rm(destination, { recursive: true, force: true }); await rename(staging, destination);
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
  console.log(JSON.stringify({ prepared: true, version, arch: "arm64", archiveSha256: sha256 }));
  return destination;
}

if (import.meta.main) await prepareMacElectron();
