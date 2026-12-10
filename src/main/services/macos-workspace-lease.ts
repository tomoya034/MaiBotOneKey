import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** Match Core143's ProcessLease, not a historical PID or the byte '0' in its
 * lock file. No Core imports, registry reads, signals to Core, or external paths.
 * Keep every acquired lease until the caller has finished its critical section.
 * A future switch must lease both live and prepared trees before renaming them.
 * This helper alone does not enable the workspace installer or its policy.
 */
const leaseScript = String.raw`
import fcntl, json, os, pathlib, re, stat, sys, time
roots = json.loads(sys.argv[1])
deadline = time.monotonic() + float(sys.argv[2])
handles = []
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
# All traversal below a supplied root uses directory descriptors. A renamed
# ancestor cannot turn a checked Bot/temp path into a symlink traversal.
def child_directory(parent, name):
    try: return os.open(name, flags, dir_fd=parent)
    except FileNotFoundError: return None
    except (NotADirectoryError, OSError) as error:
        raise ValueError('Redirected or unsupported workspace directory') from error
def targets():
    result = []
    directories = []
    def keep(fd):
        if fd is not None: directories.append(fd)
        return fd
    def temp(root, bot, fd):
        directory = keep(child_directory(fd, 'temp'))
        if directory is not None: result.append((root, bot + 'temp/instance.lock', directory, 'instance.lock'))
    try:
        for value in roots:
            if not pathlib.Path(value).is_absolute(): raise ValueError('Workspace root must be absolute')
            root = keep(os.open(value, flags))
            host = keep(child_directory(root, 'host'))
            if host is not None: result.append((value, 'host/run.lock', host, 'run.lock'))
            temp(value, '', root)
            bots = keep(child_directory(root, 'bots'))
            if bots is not None:
                entries = sorted(os.listdir(bots))
                if len(entries) > 1001: raise ValueError('Too many managed Bot directories')
                for name in entries:
                    info = os.stat(name, dir_fd=bots, follow_symlinks=False)
                    if name == '.DS_Store' and stat.S_ISREG(info.st_mode): continue
                    if not re.fullmatch('[a-f0-9]{32}', name): raise ValueError('Unrecognized managed Bot directory')
                    bot = keep(child_directory(bots, name))
                    if bot is None: raise BlockingIOError('Bot directory changed during inspection')
                    temp(value, 'bots/' + name + '/', bot)
        # Retain only the parent descriptors needed by the lock entries.
        kept = [(root, relative, os.dup(parent), name) for root, relative, parent, name in result]
        return kept
    finally:
        for fd in reversed(directories): os.close(fd)
def close_targets(paths):
    for _, _, parent, _ in paths: os.close(parent)
def release():
    while handles: os.close(handles.pop())
try:
    while True:
        paths = []
        try:
            paths = targets()
            identities = []
            for root, relative, parent, name in paths:
                # Core's a+b ProcessLease writes '0'. Never truncate a lock,
                # interpret its contents as a PID, or follow a linked file.
                mode = os.O_RDWR | os.O_NOFOLLOW
                try: info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    try: descriptor = os.open(name, mode | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
                    except FileExistsError: raise BlockingIOError('Lease appeared during inspection')
                    handles.append(descriptor)
                    info = os.fstat(descriptor)
                    os.write(descriptor, b'0')
                else:
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1: raise ValueError('Redirected or unsupported workspace lease')
                    descriptor = os.open(name, mode, dir_fd=parent)
                    handles.append(descriptor)
                current = os.fstat(descriptor)
                if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1 or (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino): raise ValueError('Workspace lease changed during inspection')
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                identities.append((root, relative, current.st_dev, current.st_ino))
            check = targets()
            try:
                current = [(root, relative, info.st_dev, info.st_ino) for root, relative, parent, name in check for info in [os.stat(name, dir_fd=parent, follow_symlinks=False)]]
                if identities != current: raise BlockingIOError('Bot lease set changed during inspection')
            finally: close_targets(check)
            print(json.dumps({'ready': True, 'leases': len(handles)}), flush=True)
            # Parent termination closes the pipe; no helper or permanent lease
            # survives a killed App. Keep leases until the operation has ended.
            sys.stdin.buffer.read(1)
            break
        except BlockingIOError:
            release()
            if time.monotonic() >= deadline: raise TimeoutError('Workspace or Bot is still running; data was not changed')
            time.sleep(.1)
        finally: close_targets(paths)
except BaseException as error:
    # Do not echo arbitrary OS diagnostics or a user-supplied path.
    text = str(error) if isinstance(error, (ValueError, TimeoutError)) else 'Workspace lease check failed'
    print(json.dumps({'ready': False, 'error': text}), flush=True)
    sys.exit(1)
finally:
    release()
`;

export interface MacWorkspaceLease {
  /** Call immediately before a data mutation or deployment-pointer commit. */
  assertHeld(): void;
  count: number;
}

export async function withMacWorkspaceStopped<T>(roots: readonly string[], python: string,
  operation: (lease: MacWorkspaceLease) => Promise<T>, options: { signal?: AbortSignal; waitMs?: number } = {}): Promise<T> {
  if (!roots.length || roots.length > 2 || new Set(roots).size !== roots.length) throw new Error("停机租约必须指定一或两个独立的受控资料根");
  const waitMs = options.waitMs ?? 95000;
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 120000) throw new Error("停机租约等待时间无效");
  options.signal?.throwIfAborted();
  const child: ChildProcessWithoutNullStreams = spawn(python, ["-B", "-I", "-c", leaseScript, JSON.stringify(roots), String(waitMs / 1000)], { stdio: "pipe", windowsHide: true });
  let alive = true, aborted = false, output = "";
  const exit = new Promise<void>(resolve => {
    child.once("exit", () => { alive = false; resolve(); });
    child.once("error", () => { alive = false; resolve(); });
  });
  // Discard OS diagnostics; the protocol emits only fixed metadata/error text.
  child.stderr.resume(); child.stdin.on("error", () => {});
  const watchdog = setTimeout(() => { if (alive) child.kill("SIGTERM"); }, waitMs + 5000);
  watchdog.unref();
  let cancelReady: ((reason: Error) => void) | undefined;
  const abort = () => { aborted = true; cancelReady?.(new Error("已取消等待工作区停机；未取得资料变更权限")); };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const count = await new Promise<number>((resolve, reject) => {
      cancelReady = reject;
      child.once("error", () => reject(new Error("无法执行工作区停机租约检查")));
      child.once("exit", () => reject(new Error("工作区停机租约检查意外退出")));
      child.stdout.on("data", chunk => {
        output += chunk.toString();
        if (output.length > 8192) { reject(new Error("工作区停机租约响应无效")); return; }
        const line = output.indexOf("\n"); if (line < 0) return;
        try {
          const result = JSON.parse(output.slice(0, line));
          if (result.ready !== true || !Number.isInteger(result.leases) || result.leases < 0) throw new Error(typeof result.error === "string" ? `工作区尚未安全停止：${result.error}` : "工作区停机租约响应无效");
          resolve(result.leases);
        } catch (error) { reject(error); }
      });
    });
    cancelReady = undefined; clearTimeout(watchdog);
    const lease: MacWorkspaceLease = { count, assertHeld() {
      if (!alive || child.exitCode !== null || aborted || options.signal?.aborted) throw new Error("工作区停机租约已失效，禁止继续搬动资料");
    } };
    lease.assertHeld();
    const result = await operation(lease);
    lease.assertHeld();
    return result;
  } finally {
    cancelReady = undefined; clearTimeout(watchdog); options.signal?.removeEventListener("abort", abort);
    child.stdin.end();
    // Only this exact helper is ours to terminate. Never signal a Core/Bot PID.
    const timer = setTimeout(() => { if (alive) child.kill("SIGTERM"); }, 1000);
    timer.unref();
    await exit; clearTimeout(timer);
  }
}
