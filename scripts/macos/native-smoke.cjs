const { createRequire } = require("node:module");
const { resolve, join } = require("node:path");
const { statSync, readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const root = resolve(process.argv[2]);
const requirePty = createRequire(join(root, "package.json"));
const pty = requirePty("./lib/index.js");
const helper = join(root, "prebuilds/darwin-arm64/spawn-helper");
const hash = () => createHash("sha256").update(readFileSync(helper)).digest("hex");
const before = hash();
let child;
try {
  child = pty.spawn("/bin/sh", ["-c", "printf '麦麦 PTY 🌱\\n'; read answer; stty size; exit 0"], {
    cols: 80, rows: 24, cwd: process.cwd(), env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TERM: "xterm-256color" }, encoding: "utf8",
  });
} catch (error) {
  console.error(JSON.stringify({ status: "failed", electron: process.versions.electron, arch: process.arch,
    helperMode: (statSync(helper).mode & 0o777).toString(8), error: String(error), helperUnchanged: before === hash() }));
  process.exit(1);
}
let output = "";
const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} process.exit(2); }, 8000);
child.onData(data => { output += data; });
child.onExit(({ exitCode }) => {
  clearTimeout(timer);
  const passed = exitCode === 0 && output.includes("麦麦 PTY 🌱") && /37\s+123/u.test(output) && before === hash();
  console.log(JSON.stringify({ status: passed ? "passed" : "failed", electron: process.versions.electron, node: process.versions.node,
    abi: process.versions.modules, arch: process.arch, exitCode, output, helperUnchanged: before === hash() }));
  process.exitCode = passed ? 0 : 1;
});
child.resize(123, 37);
child.write("continue\n");
