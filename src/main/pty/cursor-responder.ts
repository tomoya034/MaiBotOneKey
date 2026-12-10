import { Terminal } from "@xterm/headless";
import { Unicode11Addon } from "@xterm/addon-unicode11";

/** A real VT cursor state for Mac services whose renderer may be hidden. */
export class CursorResponder {
  private readonly terminal: Terminal;
  private tail = Promise.resolve();
  private closed = false;

  constructor(cols: number, rows: number, reply: (data: string) => void) {
    this.terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    this.terminal.loadAddon(new Unicode11Addon());
    this.terminal.unicode.activeVersion = "11";
    this.terminal.onData(data => {
      // Only CPR is owned by this responder. It comes from the actual VT state,
      // not a fabricated 1;1 response or a query replayed by the UI.
      if (!this.closed && /^\x1b\[\??\d+;\d+R$/u.test(data)) reply(data);
    });
  }

  write(data: string, cols: number, rows: number): void {
    this.tail = this.tail.then(async () => {
      if (this.closed) return;
      if (this.terminal.cols !== cols || this.terminal.rows !== rows) this.terminal.resize(cols, rows);
      await new Promise<void>(resolve => this.terminal.write(data, resolve));
    });
  }

  flush(): Promise<void> { return this.tail; }
  dispose(): void {
    this.closed = true;
    void this.tail.finally(() => this.terminal.dispose());
  }
}
