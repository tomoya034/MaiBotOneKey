import type { BrowserWindow } from "electron";
import { ipcMain } from "electron";
import type {
  PtyInputRequest,
  PtyBufferSnapshot,
  PtyResizeRequest,
  PtySessionSnapshot,
  PtyStartRequest,
  PtyStopRequest,
} from "../../shared/contracts";
import { PtySessionManager } from "../pty/pty-session-manager";
import { assertTrustedRenderer } from "../security-policy";

interface RegisterPtyIpcOptions {
  manager: PtySessionManager;
  getMainWindow: () => BrowserWindow | null;
  rendererUrl: string;
}

function isMissingSession(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("PTY session not found:");
}

export function registerPtyIpc({ manager, getMainWindow, rendererUrl }: RegisterPtyIpcOptions): void {
  const handle: typeof ipcMain.handle = (channel, listener) => ipcMain.handle(channel, (event, ...args) => {
    assertTrustedRenderer(event, getMainWindow(), rendererUrl);
    return listener(event, ...args);
  });
  const sendToRenderer = (channel: string, payload: unknown): void => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) {
      return;
    }

    window.webContents.send(channel, payload);
  };

  manager.on("data", (event) => sendToRenderer("pty:data", event));
  manager.on("exit", (event) => sendToRenderer("pty:exit", event));
  manager.on("error", (event) => sendToRenderer("pty:error", event));
  manager.on("snapshot", (snapshot) => sendToRenderer("pty:snapshot", snapshot));

  handle("pty:start", (_event, request: PtyStartRequest): PtySessionSnapshot => {
    return manager.start(request);
  });

  handle("pty:input", (_event, request: PtyInputRequest): void => {
    manager.input(request);
  });

  handle("pty:resize", (_event, request: PtyResizeRequest): void => {
    try {
      manager.resize(request);
    } catch (error) {
      if (!isMissingSession(error)) {
        throw error;
      }
    }
  });

  handle("pty:stop", (_event, request: PtyStopRequest): void => {
    manager.stop(request);
  });

  handle("pty:kill", (_event, sessionId: string): void => {
    manager.kill(sessionId);
  });

  handle("pty:close", (_event, sessionId: string): void => {
    manager.close(sessionId);
  });

  handle("pty:clear", (_event, sessionId: string): void => {
    manager.clear(sessionId);
  });

  handle("pty:list", (): PtySessionSnapshot[] => {
    return manager.list();
  });

  handle("pty:getBuffer", (_event, sessionId: string): PtyBufferSnapshot | null => {
    try {
      return manager.getBuffer(sessionId);
    } catch (error) {
      if (!isMissingSession(error)) {
        throw error;
      }
      return null;
    }
  });
}
