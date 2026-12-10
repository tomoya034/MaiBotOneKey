import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pythonCandidates } from "../../src/main/platform/python-paths";
import { PythonDependencyManager } from "../../src/main/services/python-dependency-manager";
import { InitManager } from "../../src/main/services/init-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

test("POSIX Python selection excludes Windows exe candidates including versioned names", () => {
  const candidates = pythonCandidates("/owned", ["/owned/bin/python3.13.exe", "/owned/bin/python3.13"], "darwin");
  expect(candidates.some(path => /\.exe$/iu.test(path))).toBe(false);
  expect(candidates[0]).toBe("/owned/bin/python3.13");
});

test("Windows Python selection keeps the existing executable precedence", () => {
  const candidates = pythonCandidates("owned", [], "win32");
  expect(candidates.slice(0, 3)).toEqual([join("owned", "python.exe"), join("owned", "Scripts", "python.exe"), join("owned", "bin", "python.exe")]);
});

test("both dependency and bundled-runtime selectors choose native paths when foreign files coexist", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-python-selection-"));
  try {
    const environment = join(root, "env"), runtime = join(root, "runtime");
    // Selection-only files: never executed and never presented as real Windows
    // runtime or migration evidence.
    for (const base of [environment, join(runtime, "python")]) {
      await mkdir(join(base, "bin"), { recursive: true });
      await writeFile(join(base, "python.exe"), "not an executable: selection fixture");
      await writeFile(join(base, "bin/python3"), "not an executable: selection fixture");
    }
    const paths = { pythonEnvRoot: environment, runtimeRoot: runtime, maibotRoot: join(root, "data"), userDataRoot: join(root, "profile") } as RuntimePaths;
    expect(new PythonDependencyManager(paths).getPythonPath()).toBe(join(environment, process.platform === "win32" ? "python.exe" : "bin/python3"));
    expect(new InitManager(paths).getPythonPath()).toBe(join(runtime, "python", process.platform === "win32" ? "python.exe" : "bin/python3"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
