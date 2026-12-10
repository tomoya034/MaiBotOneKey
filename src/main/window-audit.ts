import type { BrowserWindow } from "electron";
import { screen } from "electron";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Opt-in local QA evidence, outside the bundle; never enabled by normal launch. */
export function installWindowAudit(window: BrowserWindow, logsRoot: string): void {
  if (process.env.MAIBOT_ONEKEY_WINDOW_AUDIT !== "1") return;
  const root = join(logsRoot, "window-audit");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let sequence = 0;
  let capturing = false;
  const record = (event: string): void => {
    if (window.isDestroyed()) return;
    const index = ++sequence;
    appendFileSync(join(root, "native-events.jsonl"), JSON.stringify({ index, event, at: new Date().toISOString(),
      bounds: window.getBounds(), normalBounds: window.getNormalBounds(),
      isFullScreen: window.isFullScreen(), isSimpleFullScreen: window.isSimpleFullScreen(),
      isMaximized: window.isMaximized(), isMinimized: window.isMinimized(),
      displays: screen.getAllDisplays().map(d => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor })) }) + "\n");
    // The tester enables captures only on non-sensitive pages. Removing this
    // flag stops screenshots without changing the application or user settings.
    if (!capturing && existsSync(join(root, "capture.flag"))) {
      capturing = true;
      // Cocoa completion can precede the guest's compositor frame. Record the
      // native event immediately, then capture the actual settled UI separately.
      setTimeout(() => {
        if (window.isDestroyed() || !existsSync(join(root, "capture.flag"))) { capturing = false; return; }
        void window.webContents.capturePage().then(image => writeFile(join(root, `${String(index).padStart(4, "0")}-${event}.png`), image.toPNG(), { mode: 0o600 }))
          .catch(() => undefined).finally(() => { capturing = false; });
      }, 350);
    }
  };
  const events: NodeJS.EventEmitter = window;
  for (const event of ["ready-to-show", "enter-full-screen", "leave-full-screen", "resize", "move", "focus", "blur", "minimize", "restore"])
    events.on(event, () => record(event));
}
