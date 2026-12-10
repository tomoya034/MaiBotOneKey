import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const inventoryName = ".onekey-git-manifest.json";
const buildEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };
const run = (file: string, args: string[], cwd: string) => execFileSync(file, args, { cwd, env: buildEnv, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
const makeShellPath = (value: string): string => `'${value.replaceAll("$", "$$").replaceAll("#", "\\#").replaceAll("'", "'\\''")}'`;

/** Contributor-only native build. Never download, compile or repair inside an installed App. */
export async function inspectMacGit(root: string) {
  const files: Array<{ path: string; mode: number; sha256: string; bytes: number }> = [];
  const links: Array<{ path: string; target: string }> = [];
  const native: Array<{ path: string; minOS: string; dependencies: string[] }> = [];
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Git payload root must be a real isolated directory");
  root = await realpath(root);
  async function walk(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const file = join(directory, name), path = relative(root, file), info = await lstat(file);
      if (path === inventoryName) continue;
      if (info.isSymbolicLink()) {
        const target = await readlink(file), resolved = relative(root, await realpath(file));
        if (isAbsolute(target) || isAbsolute(resolved) || resolved === ".." || resolved.startsWith(`..${sep}`)) throw new Error(`Git runtime link escapes its relocatable payload: ${path}`);
        links.push({ path, target }); continue;
      }
      if (info.isDirectory()) { await walk(file); continue; }
      if (!info.isFile()) throw new Error(`Unsupported Git runtime entry: ${path}`);
      const bytes = await readFile(file);
      files.push({ path, mode: info.mode & 0o777, sha256: hash(bytes), bytes: bytes.length });
      if (["cffaedfe", "cefaedfe", "cafebabe", "bebafeca"].includes(bytes.subarray(0, 4).toString("hex"))) {
        const description = run("/usr/bin/file", ["-b", file], root);
        if (!description.includes("arm64") || description.includes("x86_64")) throw new Error(`Git runtime architecture mismatch: ${path}`);
        const dependencies = run("/usr/bin/otool", ["-L", file], root).trim().split("\n").slice(1).map(line => line.trim().split(" (")[0]!);
        if (dependencies.some(value => !value.startsWith("/usr/lib/") && !value.startsWith("/System/Library/"))) throw new Error(`Git runtime depends on a non-system library: ${path}`);
        const minOS = /LC_BUILD_VERSION[\s\S]*?minos ([^\n]+)/u.exec(run("/usr/bin/otool", ["-l", file], root))?.[1]?.trim();
        if (minOS !== "14.0") throw new Error(`Git runtime deployment target mismatch: ${path}`);
        native.push({ path, minOS, dependencies });
      }
    }
  }
  await walk(root);
  if (!native.some(file => file.path === "bin/git") || !native.some(file => file.path === "libexec/git-core/git-remote-http")) throw new Error("Git executable or HTTPS helper is missing");
  if (await realpath(join(root, "libexec/git-core/git-remote-https")) !== await realpath(join(root, "libexec/git-core/git-remote-http"))) throw new Error("Git HTTPS helper alias is invalid");
  return { files, links, native };
}

export async function prepareMacGit(): Promise<string> {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Git runtime requires darwin/arm64");
  const pin = JSON.parse(await readFile("resources/macos/git-runtime.json", "utf8"));
  if (pin.schema !== 1 || !/^\d+\.\d+\.\d+$/u.test(pin.version) || !/^[a-f0-9]{64}$/u.test(pin.sha256)
      || pin.platform !== "darwin" || pin.arch !== "arm64" || pin.minimumOS !== "14.0"
      || pin.source !== `https://www.kernel.org/pub/software/scm/git/git-${pin.version}.tar.xz`) throw new Error("Invalid pinned Mac Git source");
  const cache = resolve(".cache/macos-payload"), destination = join(cache, `git-${pin.version}`);
  function requireSourceAndLicenses(inventory: Awaited<ReturnType<typeof inspectMacGit>>) {
    if (!inventory.files.some(file => file.path === `share/onekey-source/git-${pin.version}.tar.xz` && file.sha256 === pin.sha256)
        || ["COPYING", "sha1dc/LICENSE.txt", "reftable/LICENSE"].some(file => !inventory.files.some(entry => entry.path === `share/licenses/git/${file}`))) {
      throw new Error("Git redistribution requires the pinned complete source and all bundled license notices");
    }
  }
  await mkdir(cache, { recursive: true });
  if (existsSync(destination)) {
    const prepared = JSON.parse(await readFile(join(destination, inventoryName), "utf8"));
    const actual = await inspectMacGit(destination);
    requireSourceAndLicenses(actual);
    if (prepared.version !== pin.version || prepared.sourceSha256 !== pin.sha256 || prepared.arch !== pin.arch
        || JSON.stringify(actual.files) !== JSON.stringify(prepared.files) || JSON.stringify(actual.links) !== JSON.stringify(prepared.links)
        || JSON.stringify(actual.native) !== JSON.stringify(prepared.native)) throw new Error("Cached Git payload differs from its verified native build; retain diagnostics and rebuild it");
    if (run(join(destination, "bin/git"), ["--version"], cache).trim() !== `git version ${pin.version}`
        || run(join(destination, "bin/git"), ["--exec-path"], cache).trim() !== join(destination, "libexec/git-core")) throw new Error("Cached Git version or runtime prefix is invalid");
    return destination;
  }
  const archive = join(cache, `git-${pin.version}.tar.xz`);
  if (!existsSync(archive)) {
    const partial = `${archive}.${process.pid}.partial`;
    await writeFile(partial, "", { flag: "wx" });
    try {
      run("/usr/bin/curl", ["--fail", "--location", "--silent", "--show-error", "--proto", "=https", "--proto-redir", "=https",
        "--connect-timeout", "20", "--max-time", "180", "--output", partial, pin.source], cache);
      if (hash(await readFile(partial)) !== pin.sha256) throw new Error("Official Git source SHA-256 mismatch");
      await rename(partial, archive);
    } catch (error) { await rm(partial, { force: true }); throw error; }
  }
  if (hash(await readFile(archive)) !== pin.sha256) throw new Error("Cached Git source SHA-256 mismatch");
  const staging = join(cache, `git-staging-${process.pid}`), source = join(staging, `git-${pin.version}`), installed = join(staging, "install/usr/local");
  await mkdir(staging);
  try {
    run("/usr/bin/tar", ["-xJf", archive, "-C", staging], cache);
    const compiler = run("/usr/bin/xcrun", ["--find", "clang"], cache).trim();
    const sdk = run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"], cache).trim();
    const flags = `-arch arm64 -mmacosx-version-min=14.0 -isysroot ${makeShellPath(sdk)}`;
    await writeFile(join(source, "config.mak"), `prefix = /usr/local\nCC = ${makeShellPath(compiler)}\nCFLAGS = -O2 ${flags} -Werror=unguarded-availability-new\nLDFLAGS = ${flags}\n` +
      "RUNTIME_PREFIX = YesPlease\nNO_GETTEXT = YesPlease\nNO_TCLTK = YesPlease\nNO_PERL = YesPlease\nNO_PYTHON = YesPlease\nNO_RUST = YesPlease\n" +
      "NO_HOMEBREW = YesPlease\nNO_FINK = YesPlease\nNO_DARWIN_PORTS = YesPlease\nCURL_CONFIG = /usr/bin/false\nCURL_LDFLAGS = -lcurl\n" +
      "INSTALL_SYMLINKS = YesPlease\nNO_INSTALL_HARDLINKS = YesPlease\nNO_BASH_COMPLETION = YesPlease\n");
    // Keep upstream's Apple iconv restart workaround and safe SHA defaults.
    run("/usr/bin/make", ["-j4", "all"], source);
    run("/usr/bin/make", ["install", `DESTDIR=${join(staging, "install")}`], source);
    for (const file of ["COPYING", "sha1dc/LICENSE.txt", "reftable/LICENSE"]) {
      const target = join(installed, "share/licenses/git", file); await mkdir(resolve(target, ".."), { recursive: true });
      await copyFile(join(source, file), target);
    }
    await mkdir(join(installed, "share/onekey-source"), { recursive: true });
    await copyFile(archive, join(installed, "share/onekey-source", `git-${pin.version}.tar.xz`));
    const inventory = await inspectMacGit(installed);
    requireSourceAndLicenses(inventory);
    if (run(join(installed, "bin/git"), ["--version"], cache).trim() !== `git version ${pin.version}`) throw new Error("Built Git version mismatch");
    await writeFile(join(installed, inventoryName), JSON.stringify({ schema: 1, version: pin.version, arch: pin.arch, sourceSha256: pin.sha256, ...inventory }, null, 2) + "\n");
    await rename(installed, destination);
    if (run(join(destination, "bin/git"), ["--exec-path"], cache).trim() !== join(destination, "libexec/git-core")) throw new Error("Installed Git runtime prefix did not relocate");
    await rm(staging, { recursive: true, force: true });
    return destination;
  } catch (error) {
    // Failed native builds are contributor diagnostics, never a usable payload.
    throw new Error(`Mac Git preparation failed; retained diagnostics: ${staging}`, { cause: error });
  }
}

if (import.meta.main) console.log(JSON.stringify({ prepared: true, path: await prepareMacGit() }));
