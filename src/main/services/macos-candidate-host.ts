import { spawn, execFile, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { assertMacWorkspaceCandidate } from "./macos-workspace-layout";
import { assertNoPendingWorkspaceConfig } from "./macos-workspace-migration";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";
const execute = promisify(execFile);

export interface MacCandidateHost {
  pid: number;
  assertRunning(): void;
  /** Prove the current listener belongs to this child tree before sending auth. */
  assertOwnedListener(port: number): Promise<void>;
  /** Stops only the gate created by this call, then proves every worker lease
   * is free before permitting candidate configuration/data cleanup.
   */
  stop(): Promise<void>;
}

/** Candidate-only lifecycle for the existing updater. Reuse Core143's own
 * start/stop pipe gate, so App death delivers EOF and requests normal shutdown.
 * The gate/bootstrap is one owned process group; workers use the Core's groups
 * and gates. Never assume killing the launcher proves all workers are gone.
 * Caller must already verify wheel/policy, package/SDK and accepted agreements;
 * this function grants no installation permission and does not accept terms.
 */
export async function startMacCandidateHost(root: string, python: string, options: {
  version: string;
  environment: string;
  agreementEnv: { EULA_AGREE: string; PRIVACY_AGREE: string };
  signal?: AbortSignal;
  stopTimeoutMs?: number;
  leaseWaitMs?: number;
}): Promise<MacCandidateHost> {
  root = resolve(root);
  if (process.platform !== "darwin" || !/^1\.4\.\d+$/u.test(options.version)) throw new Error("候选宿主启停仅支持已审查的 macOS 工作区格式");
  if (![options.agreementEnv.EULA_AGREE, options.agreementEnv.PRIVACY_AGREE].every(value => /^[a-f0-9]{32}$/u.test(value))) throw new Error("必须先取得与候选版本一致、已经同意的条款记录");
  const stopTimeout = options.stopTimeoutMs ?? 90000, leaseWait = options.leaseWaitMs ?? 95000;
  if (!Number.isFinite(stopTimeout) || stopTimeout < 50 || stopTimeout > 120000) throw new Error("候选宿主停止等待时间无效");
  if (!Number.isFinite(leaseWait) || leaseWait < 0 || leaseWait > 120000) throw new Error("候选宿主租约等待时间无效");
  await assertMacWorkspaceCandidate(root); await assertNoPendingWorkspaceConfig(root);
  const environment = resolve(options.environment), live = resolve(root, "../../../..");
  // A generation is created at its final owned path; the executable must not
  // redirect to the App seed or an independent uv/system environment.
  const generation = relative(join(live, ".onekey/environments"), environment);
  if (!/^[a-zA-Z0-9-]{1,100}$/u.test(generation) || generation !== basename(dirname(root))) throw new Error("候选 Python 环境不在此事务的受控 generation 内");
  for (const path of [live, join(live, ".onekey"), join(live, ".onekey/environments"), environment]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("候选 Python 环境目录被重定向，未接管外部环境");
  }
  const actualPython = await realpath(python);
  if (!actualPython.startsWith((await realpath(environment)) + sep)) throw new Error("候选 Python 可执行文件指向其他环境");
  options.signal?.throwIfAborted();
  await withMacWorkspaceStopped([root], python, async lease => lease.assertHeld(), { signal: options.signal, waitMs: leaseWait });
  // Do not follow an existing private-log link or expose Core's temporary
  // credential/login URLs through GUI progress callbacks or stdout.
  const log = join(root, "onekey-host-health.private.log");
  try { const info = await lstat(log); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077)) throw new Error("候选宿主日志不是独立私人档案"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const output = await open(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const outputInfo = await output.stat();
  if (!outputInfo.isFile() || outputInfo.nlink !== 1 || (outputInfo.mode & 0o077)) { await output.close(); throw new Error("候选宿主日志在检查期间改变，未启动程序"); }
  const system = Object.fromEntries(["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"].filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
  const env: NodeJS.ProcessEnv = { ...system, ...options.agreementEnv, MAIBOT_ONEKEY: "1", MAIBOT_ONEKEY_VERSION: "0.1.0-alpha.5", MAIBOT_INSTANCE_DIR: root,
    PATH: [join(environment, "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", HTTP_HOST: "127.0.0.1" };
  delete env.PYTHONHOME; delete env.PYTHONPATH; delete env.MAIBOT_PACKAGE_RUNNER;
  let child: ChildProcess;
  try {
    // The stable CLI blocks in subprocess.wait(). Core's thread-scheduled gate
    // SIGTERM cannot interrupt that wait on EOF. Gate the same official async
    // bootstrap stage that the CLI launches; candidate verification never runs
    // the self-updater and does not need the CLI's stable update-cycle PID.
    child = spawn(python, ["-B", "-I", "-X", "utf8", "-m", "src.host.process", "--gate", "-m", "src.host.bootstrap", root], {
      cwd: root, detached: true, env, stdio: ["pipe", output.fd, output.fd],
    });
  } catch (error) { await output.close(); throw error; }
  let finished = false, spawnError = false, stopping: Promise<void> | undefined;
  const exited = new Promise<void>(resolve => {
    child.once("error", () => { spawnError = true; finished = true; resolve(); });
    child.once("exit", () => { finished = true; resolve(); });
  });
  child.stdin!.on("error", () => {});
  let identity = "";
  const assertRunning = () => {
    if (options.signal?.aborted) throw new Error("已取消候选宿主验证");
    if (stopping || finished || !child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error("候选宿主已经退出或正在停止，请检查私人健康日志");
  };
  const stop = () => stopping ??= (async () => {
    options.signal?.removeEventListener("abort", abort);
    const endedBeforeStop = finished || child.exitCode !== null || child.signalCode !== null;
    // Core's official gate uses start/stop lines and EOF. No guessed PID or
    // path/name scan is ever used as signal authority.
    if (!finished) child.stdin!.end("stop\n");
    let forced = false, terminationError = false, timer!: NodeJS.Timeout;
    const timedOut = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        if (!finished && child.pid) {
          forced = true;
          try { process.kill(-child.pid, "SIGKILL"); } catch (error) { terminationError = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
        }
        resolve();
      }, stopTimeout); timer.unref();
    });
    try {
      await Promise.race([exited, timedOut]);
      if (!finished) {
        let grace!: NodeJS.Timeout;
        await Promise.race([exited, new Promise<void>(resolve => { grace = setTimeout(resolve, 2000); })]);
        clearTimeout(grace);
      }
      if (!finished || terminationError) throw new Error("候选启动群组尚未确认退出；禁止修改或清理候选资料");
      await withMacWorkspaceStopped([root], python, async lease => lease.assertHeld(), { waitMs: leaseWait });
      if (spawnError) throw new Error("候选宿主无法启动");
      if (forced) throw new Error("候选宿主未正常停止；已终止本次受控启动群组，所有 Bot 租约释放后仍判定验证失败");
      if (!options.signal?.aborted && (endedBeforeStop || ![0, 130].includes(child.exitCode ?? -1))) throw new Error("候选宿主意外退出或未完成正常停机，未通过验证");
    } finally { clearTimeout(timer); await output.close(); }
  })();
  const abort = () => { void stop().catch(() => {}); };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    assertRunning();
    // Process identity is captured before releasing the official launch gate.
    identity = (await execute("/bin/ps", ["-p", String(child.pid), "-o", "lstart=,comm="], { encoding: "utf8" })).stdout.trim();
    assertRunning(); if (!identity) throw new Error("无法确认候选宿主启动身分");
    child.stdin!.write("start\n");
    return { pid: child.pid!, assertRunning, stop, async assertOwnedListener(port) {
      assertRunning(); if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("候选监听端口无效");
      const now = (await execute("/bin/ps", ["-p", String(child.pid), "-o", "lstart=,comm="], { encoding: "utf8" })).stdout.trim();
      if (now !== identity) throw new Error("候选宿主程序身分已改变，未传送登入资料");
      const listing = (await execute("/bin/ps", ["-axww", "-o", "pid=,ppid=,comm="], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })).stdout;
      const parents = new Map<number, number>();
      for (const line of listing.split("\n")) { const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line); if (match) parents.set(Number(match[1]), Number(match[2])); }
      const belongs = (pid: number) => { const seen = new Set<number>(); while (pid > 1 && !seen.has(pid)) { if (pid === child.pid) return true; seen.add(pid); pid = parents.get(pid) ?? 0; } return false; };
      const owners = (await execute("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { encoding: "utf8", timeout: 5000 })).stdout.split("\n").filter(line => /^p\d+$/u.test(line)).map(line => Number(line.slice(1)));
      assertRunning(); if (!owners.length || owners.some(pid => !belongs(pid))) throw new Error("候选端口不归此宿主程序树持有，未传送登入资料");
    } };
  } catch (error) {
    try { await stop(); } catch (stopError) { throw new Error(`候选启动失败且停机未通过：${String(stopError)}`, { cause: error }); }
    throw error;
  }
}
