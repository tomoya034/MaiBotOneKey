import type { BrowserWindow, IpcMainInvokeEvent, Session } from "electron";

export function sameRendererDocument(candidate: string, expected: string): boolean {
  try {
    const actual = new URL(candidate);
    const trusted = new URL(expected);
    actual.hash = trusted.hash = "";
    actual.search = trusted.search = "";
    return actual.href === trusted.href;
  } catch { return false; }
}

export function assertTrustedRenderer(event: IpcMainInvokeEvent, window: BrowserWindow | null, rendererUrl: string): void {
  if (!window || window.isDestroyed() || event.sender !== window.webContents ||
      !event.senderFrame || event.senderFrame !== window.webContents.mainFrame ||
      !sameRendererDocument(event.senderFrame.url, rendererUrl)) {
    throw new Error("Rejected IPC: only the launcher main document may control local resources");
  }
}

export function externalHttpUrl(value: unknown): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Invalid external URL");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error("Only HTTP(S) external links without embedded credentials are supported");
  }
  return url.href;
}

export function isAllowedGuestUrl(value: string, approvedUrls: string[]): boolean {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    return approvedUrls.some(approved => new URL(approved).origin === url.origin);
  } catch { return false; }
}

export function allowedGuestPermission(permission: string, origin: string, approvedUrls: string[]): boolean {
  // Copying rendered text is supported; reading the clipboard, media, location,
  // notifications, USB, serial and arbitrary filesystem access are not implicit.
  return permission === "clipboard-sanitized-write" && isAllowedGuestUrl(origin, approvedUrls);
}

export function hasManagedArchiveBoundary(service: { managed: boolean; command?: string[] } | undefined, entry: string): boolean {
  return Boolean(service?.managed && service.command?.includes(entry));
}

export function isLiveCoreArchiveWrite(url: string, method: string, coreUrl: string, hostCoordinated = false): boolean {
  if (method.toUpperCase() !== "POST" || !isAllowedGuestUrl(url, [coreUrl])) return false;
  try {
    const match = /^\/api\/(?:host\/bots\/[^/]+\/proxy\/api\/)?(?:webui\/)?data-transfer\/(import|export)\/?$/u.exec(decodeURIComponent(new URL(url).pathname));
    // In a managed Host, the server adapter returns a visible 423 for imports
    // and retains the official maintenance/lease protocol for exports.
    return Boolean(match && !hostCoordinated);
  } catch { return true; }
}

export function installCoreArchiveGuard(session: Session, coreUrl: () => string, hostCoordinated: () => boolean = () => false): void {
  session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    try {
      const origin = coreUrl();
      const archive = isLiveCoreArchiveWrite(details.url, details.method, origin);
      callback({ cancel: archive && isLiveCoreArchiveWrite(details.url, details.method, origin, hostCoordinated()) });
    } catch { callback({ cancel: true }); }
  });
}
