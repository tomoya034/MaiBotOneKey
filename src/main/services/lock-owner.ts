import { execFileSync } from "node:child_process";
import { join } from "node:path";

// A PID alone is not an identity: both Windows and macOS can reuse it after a crash or reboot.
export function isLockOwnerAlive(owner: { pid?: number; startedAt?: number } | undefined): boolean {
  const pid = owner?.pid;
  if (!Number.isSafeInteger(pid) || !pid || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform === "darwin" && Number.isFinite(owner?.startedAt)) {
    try {
      const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding:"utf8", timeout:2000, env:{...process.env,LC_ALL:"C",TZ:"UTC"}, stdio:["ignore","pipe","ignore"] });
      const birth = Date.parse(text.trim()+" UTC");
      if (Number.isFinite(birth) && birth > owner!.startedAt!) return false;
    } catch { /* Unknown metadata does not justify stealing a live lock. */ }
  }
  if (process.platform === "win32" && Number.isFinite(owner?.startedAt)) {
    try {
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const result = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`],
      { encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      const processStartedAt = Number(result.trim());
      if (Number.isFinite(processStartedAt) && processStartedAt > owner!.startedAt!) return false;
    } catch {
      // Access denied or unavailable process metadata must not steal a live lock.
    }
  }
  return true;
}
