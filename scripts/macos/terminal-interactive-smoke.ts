import { writeFile } from "node:fs/promises";
import { PtySessionManager } from "../../src/main/pty/pty-session-manager";

const python = process.argv[2];
const output = process.argv[3];
const manager = new PtySessionManager();
const script = `import os,tty,termios,select,sys,json,fcntl,struct,signal,time
fd=sys.stdin.fileno(); old=termios.tcgetattr(fd); tty.setraw(fd)
os.write(1,b'\\x1b[2J\\x1b[7;11H\\x1b[6n')
reply=b''; deadline=time.monotonic()+2
while time.monotonic()<deadline and not reply.endswith(b'R'):
 if select.select([fd],[],[],0.1)[0]: reply+=os.read(fd,64)
termios.tcsetattr(fd,termios.TCSANOW,old)
print('CPR_RESULT:'+reply.hex(),flush=True)
if reply!=b'\\x1b[7;11R': sys.exit(2)
sys.stdin.readline()
rows,cols,_,_=struct.unpack('HHHH',fcntl.ioctl(fd,termios.TIOCGWINSZ,b'\\0'*8))
print('SIZE_RESULT:'+str(rows)+'x'+str(cols),flush=True)
print('UTF8_RESULT:你好🌱 ANSI_OK',flush=True)
def interrupted(*_):
 print('SIGINT_RESULT:received',flush=True);sys.exit(0)
signal.signal(signal.SIGINT,interrupted)
print('READY_FOR_INTERRUPT',flush=True)
while True: time.sleep(0.05)
`;
void (async () => {
  let text = "";
  let resized = false;
  let interrupted = false;
  const completed = new Promise<number | undefined>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Interactive terminal probe timed out")), 10000);
    manager.on("data", event => {
      text += event.data;
      if (!resized && text.includes("CPR_RESULT:1b5b373b313152")) {
        resized = true;
        manager.resize({ sessionId: "interactive-probe", cols: 123, rows: 37 });
        manager.input({ sessionId: "interactive-probe", data: "r\n" });
      }
      if (!interrupted && text.includes("READY_FOR_INTERRUPT")) {
        interrupted = true;
        manager.input({ sessionId: "interactive-probe", data: "\x03" });
      }
    });
    manager.on("exit", event => { clearTimeout(timer); resolve(event.exitCode); });
  });
  try {
    const snapshot = manager.start({ id: "interactive-probe", command: [python, "-B", "-I", "-c", script], cols: 101, rows: 35, cwd: "/private/tmp" });
    const code = await completed;
    const result = { status: code === 0 && text.includes("CPR_RESULT:1b5b373b313152") &&
      text.includes("SIZE_RESULT:37x123") && text.includes("UTF8_RESULT:你好🌱 ANSI_OK") && text.includes("SIGINT_RESULT:received") ? "passed" : "failed",
      initialSize: {cols:snapshot.cols, rows:snapshot.rows}, CPRFromActualVTState: text.includes("CPR_RESULT:1b5b373b313152"),
      childResizeConfirmed: text.includes("SIZE_RESULT:37x123"), UTF8Confirmed: text.includes("你好🌱"),
      SIGINTConfirmed: text.includes("SIGINT_RESULT:received"), exit: code,
      scope: "real managed PTY/Python raw CPR request with no renderer attached, resize ioctl, UTF-8 and SIGINT; no API calls or user data" };
    await writeFile(output, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    if (result.status !== "passed") process.exitCode = 1;
  } finally { manager.dispose(); }
})().catch(error => { manager.dispose(); console.error(error); process.exitCode = 1; });
