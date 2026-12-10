/** Keep repeated native quit requests behind the same asynchronous teardown. */
export class GracefulQuit {
  requested = false;
  private settled = false;

  constructor(
    private readonly cleanup: () => Promise<void>,
    private readonly quit: () => void,
    private readonly reportError: (error: unknown) => void,
  ) {}

  request(onReady = this.quit): void {
    if (this.requested) return;
    this.requested = true;
    // Invoke synchronously so cleanup closes the runtime gate before another
    // IPC or watchdog callback can start work in this event-loop turn.
    void (async () => {
      try { await this.cleanup(); }
      catch (error) {
        onReady = this.quit;
        this.reportError(error);
      } finally {
        this.settled = true;
        onReady();
      }
    })();
  }

  beforeQuit(event: { preventDefault(): void }): boolean {
    if (this.settled) return true;
    event.preventDefault();
    this.request();
    return false;
  }
}
