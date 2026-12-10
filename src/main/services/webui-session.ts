import type { Session } from "electron";

// Starlette parses Cookie values with Python's SimpleCookie, which unquotes
// backslash/octal escapes but does not URL-decode percent escapes.
export function webuiSessionCookie(token: string): string {
  // Core 1.3.19 percent-encodes the entire credential only when it contains
  // non-ASCII characters (Python quote(safe="")). ASCII percent signs stay literal.
  const cookieToken = /[^\x00-\x7f]/u.test(token)
    ? encodeURIComponent(token).replace(/[!'()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    : token;
  const escaped = cookieToken.replace(/[\x00-\x20\x7f-\xff"\\;,]/gu, (character) => {
    if (character === '"' || character === "\\") return `\\${character}`;
    return `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`;
  });
  return `maibot_session="${escaped}"`;
}

export function loopbackWebuiOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    if (url.hostname !== "localhost" && url.hostname !== "[::1]" &&
        !/^127(?:\.\d{1,3}){3}$/u.test(url.hostname)) return;
    return url.origin;
  } catch { return; }
}

// Keep credentials out of renderer snapshots, external links and URL history.
// A serialized update also handles instance switches and restored credentials.
export function createWebuiSessionSync(getSession: () => Pick<Session, "cookies">,
  read: () => Promise<{ url: string; token?: string; cookie?: {name:string;value:string} }>): () => Promise<void> {
  let tail = Promise.resolve();
  let lastOrigin: string | undefined;
  let lastToken: string | undefined;
  let lastCookie: string | undefined = "";
  return () => {
    const operation = tail.then(async () => {
      const { url, token, cookie } = await read();
      const origin = loopbackWebuiOrigin(url);
      if (!origin || !token || (lastOrigin === origin && lastToken === token && lastCookie === JSON.stringify(cookie))) return;
      await getSession().cookies.set({ url: origin, name: cookie?.name ?? "maibot_session",
        value: cookie?.value ?? webuiSessionCookie(token).slice("maibot_session=".length),
        path: "/", httpOnly: true, secure: origin.startsWith("https:"), sameSite: "lax" });
      lastOrigin = origin; lastToken = token;
      lastCookie = JSON.stringify(cookie);
    });
    tail = operation.catch(() => undefined);
    return operation;
  };
}
