/** PDM owns this detached group. App death closes the pipe and cannot orphan
 * pip/build backends. Only isolated update/probe commands use this guard;
 * managed live Core has its own lifecycle. Preserve normal command exit codes.
 */
const guard = String.raw`
import os, signal, subprocess, sys, threading
if os.getpgrp() != os.getpid():
    raise RuntimeError('Update guard requires its own process group')
def parent_gone():
    try:
        while sys.stdin.buffer.read(1): pass
    finally:
        os.killpg(os.getpgrp(), signal.SIGKILL)
threading.Thread(target=parent_gone, daemon=True).start()
child = subprocess.Popen([sys.executable, *sys.argv[1:]], stdin=subprocess.DEVNULL)
code = child.wait()
os._exit(code if code >= 0 else 128-code)
`;
export function macPythonParentPipeArgs(args: readonly string[]): string[] {
  return ['-B','-I','-c',guard,...args];
}
