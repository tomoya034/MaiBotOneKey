import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimePaths } from "../../src/shared/contracts";
import { PythonDependencyManager } from "../../src/main/services/python-dependency-manager";

test("normal launches reuse source dependency checks until declarations or installed packages change", async () => {
  const root = await mkdtemp(join(tmpdir(), "maibot-startup-deps-"));
  try {
    const pythonEnvRoot = join(root, "python");
    const packages = process.platform === "darwin" ? join(pythonEnvRoot, "lib", "python3.13", "site-packages") : join(pythonEnvRoot, "Lib", "site-packages");
    const distribution = join(packages, "demo-1.0.dist-info");
    const python = process.platform === "darwin" ? join(pythonEnvRoot, "bin", "python3") : join(pythonEnvRoot, "python.exe");
    const project = join(root, "pyproject.toml");
    await mkdir(distribution, { recursive: true });
    await mkdir(dirname(python), { recursive: true });
    await writeFile(python, "", { mode: 0o755 });
    await writeFile(join(distribution, "METADATA"), "Version: 1.0");
    const writeProject = (version: string, dependency: string) => writeFile(project, `[project]\nversion = "${version}"\ndependencies = ["${dependency}"]\n`);
    await writeProject("1", "demo>=1");

    let preparations = 0;
    let scans = 0;
    const manager = () => {
      const instance = new PythonDependencyManager({ maibotRoot: root, pythonEnvRoot, maibotDevMode: "source" } as RuntimePaths);
      instance.ensurePythonEnvironment = async () => [];
      instance["getUnsatisfiedDependencySpecifiers"] = async () => [];
      instance["getCorruptInstalledDependencySpecifiers"] = async () => { scans++; return []; };
      instance["getPrimaryIndex"] = () => ({ url: "https://pypi.org/simple" }) as ReturnType<typeof instance["getPrimaryIndex"]>;
      return instance;
    };
    const prepare = (instance = manager()) => instance.upgradeStartupDependencies(undefined, () => preparations++);
    await prepare();
    await prepare();
    await mkdir(join(packages, "__pycache__"));
    await writeProject("2", "demo>=1");
    await prepare();
    expect([preparations, scans]).toEqual([1, 1]);

    await writeProject("2", "demo>=1.1");
    await prepare();
    await writeFile(join(distribution, "METADATA"), "Version: 1.1.0");
    await prepare();
    const instance = manager();
    await instance.invalidateStartupDependencies();
    await prepare(instance);
    expect([preparations, scans]).toEqual([4, 4]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a timed out installer closes before fallback or environment cleanup can begin", async () => {
  const manager = new PythonDependencyManager({ installRoot: process.cwd() } as RuntimePaths);
  manager.getPythonPath = () => process.execPath;
  const output: string[] = [];
  const pending = (manager as any).runPythonStreaming(
    ["-e", "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(() => {}, 1000)'],{stdio:'inherit'}); console.log('descendant:'+child.pid); console.log('dependency download started'); setInterval(() => {}, 1000)"],
    undefined, (line: string) => output.push(line), undefined, 12000,
  ) as Promise<string[]>;
  const child = (manager as any).startupUpgradeChild as ChildProcess;
  let closed = false;
  child.on("close", () => { closed = true; });
  await expect(pending).rejects.toThrow("Python command timed out");
  expect(closed).toBe(true);
  expect(output).toContain("dependency download started");
  const descendant = Number(output.find((line) => line.startsWith("descendant:"))?.split(":")[1]);
  expect(descendant).toBeGreaterThan(0);
  expect(() => process.kill(descendant, 0)).toThrow();
  expect((manager as any).startupUpgradeChild).toBeUndefined();
}, 20000);

test("cancellation waits for installer exit before rejecting", async () => {
  const manager = new PythonDependencyManager({ installRoot: process.cwd() } as RuntimePaths);
  manager.getPythonPath = () => process.execPath;
  const controller = new AbortController();
  const pending = (manager as any).runPythonStreaming(
    ["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
    controller.signal, () => controller.abort(), undefined, 3000,
  ) as Promise<string[]>;
  const child = (manager as any).startupUpgradeChild as ChildProcess;
  let closed = false;
  child.on("close", () => { closed = true; });
  await expect(pending).rejects.toThrow("cancelled");
  expect(closed).toBe(true);
  expect((manager as any).startupUpgradeChild).toBeUndefined();
});

test("the last installer error is retained even without a trailing newline", async () => {
  const manager = new PythonDependencyManager({ installRoot: process.cwd() } as RuntimePaths);
  manager.getPythonPath = () => process.execPath;
  await expect((manager as any).runPythonStreaming(
    ["-e", "process.stderr.write('ERROR: ResolutionImpossible'); process.exitCode=1"],
    undefined, () => {},
  )).rejects.toThrow("ERROR: ResolutionImpossible");
});

test("progress refreshes the idle deadline while cancellation still waits for exit", async () => {
  const manager = new PythonDependencyManager({ installRoot: process.cwd() } as RuntimePaths);
  manager.getPythonPath = () => process.execPath;
  const controller = new AbortController(); let lines = 0;
  const pending = (manager as any).runPythonStreaming(
    ["-e", "setInterval(() => console.log('progress'), 30)"], controller.signal,
    () => { if (++lines === 10) controller.abort(); }, undefined, 150,
  );
  await expect(pending).rejects.toThrow("cancelled");
  expect(lines).toBeGreaterThanOrEqual(10);
}, 3000);

test("continuous progress cannot bypass the maximum duration", async () => {
  const manager = new PythonDependencyManager({ installRoot: process.cwd() } as RuntimePaths);
  manager.getPythonPath = () => process.execPath;
  await expect((manager as any).runPythonStreaming(
    ["-e", "setInterval(() => console.log('progress'), 20)"], undefined, () => {}, undefined, 100,
  )).rejects.toThrow("maximum duration");
}, 3000);
