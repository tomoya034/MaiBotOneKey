import type { BrowserWindow } from "electron";

/** Serialize modes whose Cocoa transitions complete asynchronously. */
export class WindowOperationQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export function setNativeFullscreen(window: BrowserWindow, enabled: boolean, timeoutMs = 10000): Promise<void> {
  if (window.isDestroyed()) return Promise.reject(new Error("Window was destroyed"));
  if (window.isFullScreen() === enabled) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      window.removeListener("enter-full-screen", completed);
      window.removeListener("leave-full-screen", completed);
      window.removeListener("closed", destroyed);
    };
    const completed = (): void => { cleanup(); resolve(); };
    const destroyed = (): void => { cleanup(); reject(new Error("Window closed during fullscreen transition")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Native fullscreen transition timed out")); }, timeoutMs);
    if (enabled) window.once("enter-full-screen", completed);
    else window.once("leave-full-screen", completed);
    window.once("closed", destroyed);
    try { window.setFullScreen(enabled); } catch (error) { cleanup(); reject(error); }
  });
}
