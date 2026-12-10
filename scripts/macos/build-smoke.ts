import { resolve, basename, dirname, join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { mkdtemp, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
const entry = process.argv[2] ?? "scripts/macos/service-smoke.ts";
const name = basename(entry, ".ts");
const baseline = process.env.ONEKEY_SMOKE_BASELINE;
const root = resolve("src");
const outfile = resolve(await mkdtemp(`${tmpdir()}/onekey-smoke-host-`), `${name}.cjs`);
const result = await Bun.build({ entrypoints: [entry], target: "node", format: "cjs",
  plugins: baseline ? [{ name: "recorded-baseline-source", setup(build) {
    build.onLoad({ filter: /\/src\/.*\.ts$/u }, ({ path }) => {
      if (!path.startsWith(root + "/")) return;
      return { contents: execFileSync("git", ["show", `${baseline}:src/${relative(root, path)}`], { encoding: "utf8" }), loader: "ts" };
    });
  } }] : [],
  external: ["electron", "node-pty"], define: { "import.meta.url": JSON.stringify(pathToFileURL(outfile).href) } });
if (!result.success) throw new Error(result.logs.join("\n"));
await Bun.write(outfile, result.outputs[0]);
// GUI Electron does not honor NODE_PATH in the same way as run-as-node. Resolve
// explicit external test dependencies from this new, test-only directory.
await symlink(resolve("node_modules"), join(dirname(outfile), "node_modules"), "dir");
await writeFile(`.cache/${name}${baseline ? "-baseline" : ""}-location.txt`, outfile);
