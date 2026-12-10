import { loopbackWebuiOrigin } from "./webui-session";
import WebSocket from "ws";

type HostSession = { identity: string; endpoint: string; token: string; cookie: string };
type HostIdentity = Omit<HostSession, "cookie">;
class HostAuthenticationError extends Error {}

/** Based on official OneKey0.9.1 maibot-host-client.ts (3470c17).
 * Keep the official host API and session cookie; constrain credentials to the
 * local instance, retain rate-limit state, and reject an instance switch while
 * authentication is in flight. This client is not an update manager.
 * Health callers must additionally verify the returned workspace/Bot identity;
 * a successful authenticated HTTP request is not proof of the intended Core.
 */
export class MaiBotHostClient {
  private session?: HostSession;
  private login?: { identity: string; promise: Promise<HostSession> };
  private identity = "";
  private retryLoginAfter = 0;
  private lastLoginFailure = "";

  constructor(
    private readonly endpoint: () => string,
    private readonly token: () => Promise<string | undefined>,
    private readonly request: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async scope(): Promise<HostIdentity> {
    const value = this.endpoint(), endpoint = loopbackWebuiOrigin(value);
    const url = endpoint ? new URL(value) : undefined;
    if (!endpoint || !url || url.pathname !== "/" || url.search || url.hash) throw new Error("宿主登入仅可连接当前实例的本机地址");
    const token = await this.token();
    if (this.endpoint() !== value) throw new Error("实例或登入设置已切换，请重试当前实例操作");
    if (typeof token !== "string" || !token) throw new Error("请先完成当前实例的 WebUI 初始化");
    const identity = JSON.stringify([endpoint, token]);
    if (identity !== this.identity) { this.identity = identity; this.session = undefined; this.retryLoginAfter = 0; this.lastLoginFailure = ""; }
    return { identity, endpoint, token };
  }

  private deferLogin(identity: string, retryAfter?: string | null): void {
    if (this.identity !== identity) return;
    const seconds = Number(retryAfter);
    const delay = retryAfter ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - this.now()) : 0;
    this.retryLoginAfter = this.now() + Math.max(15000, Math.min(120000, Number.isFinite(delay) ? delay : 0));
  }

  private async authenticate(scope: HostIdentity): Promise<HostSession> {
    try {
      const response = await this.request(new URL("/api/webui/auth/verify", scope.endpoint), {
        method: "POST", headers: { "Content-Type": "application/json", Origin: scope.endpoint },
        body: JSON.stringify({ token: scope.token }), redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) { this.deferLogin(scope.identity, response.headers.get("Retry-After")); throw new HostAuthenticationError(`宿主登入失败（HTTP ${response.status}），稍后重试`); }
      let result: unknown;
      try { result = await response.json(); } catch { throw new HostAuthenticationError("宿主登入回应无效"); }
      if (!result || typeof result !== "object" || (result as { valid?: unknown }).valid !== true) throw new HostAuthenticationError("宿主登入未通过，请检查 WebUI 登入设置");
      const cookie = response.headers.getSetCookie().map(value => value.split(";", 1)[0])
        .find(value => /^maibot_host_session_[a-f0-9]+=[^\s;,]+$/u.test(value));
      if (!cookie) throw new HostAuthenticationError("未收到官方宿主登入会话，请检查 Core 配对版本");
      const session = { ...scope, cookie };
      if (this.identity === scope.identity) { this.session = session; this.lastLoginFailure = ""; }
      return session;
    } catch (error) {
      if (this.retryLoginAfter <= this.now()) this.deferLogin(scope.identity);
      // Do not expose authentication response bodies or credential-bearing
      // request details in a GUI error or diagnostic event.
      const failure = error instanceof HostAuthenticationError ? error : new HostAuthenticationError("宿主登入请求未完成，请稍后重试");
      if (this.identity === scope.identity) this.lastLoginFailure = failure.message;
      throw failure;
    }
  }

  private async cookie(scope: HostIdentity): Promise<HostSession> {
    if (this.session?.identity === scope.identity) return this.session;
    if (this.login) {
      if (this.login.identity === scope.identity) return this.login.promise;
      await this.login.promise.catch(() => undefined);
      return this.cookie(scope);
    }
    if (this.now() < this.retryLoginAfter) throw new Error(`${this.lastLoginFailure ? this.lastLoginFailure + "；" : ""}宿主登入正在等待重试，避免重复触发限流`);
    const login = { identity: scope.identity, promise: this.authenticate(scope) };
    this.login = login;
    try { return await login.promise; } finally { if (this.login === login) this.login = undefined; }
  }

  private async operation(path: string, method: string): Promise<HostSession> {
    if (!path.startsWith("/api/") || path.includes("\\") || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("宿主请求路径或操作无效");
    let check: URL;
    try { check = new URL(path, "http://127.0.0.1"); } catch { throw new Error("宿主请求路径或操作无效"); }
    if (check.origin !== "http://127.0.0.1" || !check.pathname.startsWith("/api/") || check.hash) throw new Error("宿主请求路径或操作无效");
    const scope = await this.scope(), session = await this.cookie(scope);
    if ((await this.scope()).identity !== scope.identity) throw new Error("实例或登入设置已切换，请重试当前实例操作");
    return session;
  }

  async call(path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const session = await this.operation(path, method);
    const response = await this.request(new URL(path, session.endpoint), {
      method, headers: { Cookie: session.cookie, "Content-Type": "application/json", Origin: session.endpoint, "X-MaiBot-Host": "1" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401 && this.session?.identity === session.identity) this.session = undefined;
    if (!response.ok) throw new Error(`MaiBot 宿主 API 返回 HTTP ${response.status}，请检查主程序状态`);
    let result: unknown;
    try { result = await response.json(); } catch { throw new Error("MaiBot 宿主 API 回应无效"); }
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("MaiBot 宿主 API 回应格式无效");
    return result as Record<string, unknown>;
  }

  /** Main-process Electron cookie injection; never pass it to renderer/URLs.
   * Probe the shared session so a restarted Host's in-memory sessions are
   * renewed through the normal401 path rather than reusing a stale cookie.
   */
  async browserSessionCookie(): Promise<{name:string;value:string}> {
    try { await this.call("/api/webui/setup/status"); }
    catch(error) { if(!String(error).includes("HTTP 401"))throw error; await this.call("/api/webui/setup/status"); }
    const scope = await this.scope(), session = await this.cookie(scope), index = session.cookie.indexOf("=");
    return {name:session.cookie.slice(0,index),value:session.cookie.slice(index+1)};
  }

  /** Official Bot proxy WS, sharing the HTTP session. Readiness is only one
   * component of workspace health, never a process-liveness substitute. */
  async readyWebSocket(path: string): Promise<void> {
    const session = await this.operation(path, "GET"), url = new URL(path, session.endpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url, { headers: { Cookie: session.cookie, Origin: session.endpoint }, handshakeTimeout: 4000, maxPayload: 1024 * 1024 });
      const timer = setTimeout(() => finish(new Error("宿主 Bot WebSocket 就绪超时")), 5000);
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true; clearTimeout(timer); socket.terminate(); error ? reject(error) : resolve();
      };
      socket.on("message", bytes => {
        try { if (JSON.parse(bytes.toString()).event === "ready") finish(); }
        catch { finish(new Error("宿主 Bot WebSocket 回应无效")); }
      });
      socket.on("unexpected-response", (_request, response) => {
        if (response.statusCode === 401 && this.session?.identity === session.identity) this.session = undefined;
        response.resume(); finish(new Error(`宿主 Bot WebSocket 返回 HTTP ${response.statusCode}`));
      });
      socket.on("error", () => finish(new Error("宿主 Bot WebSocket 连线失败")));
      socket.on("close", () => { if (!finished) finish(new Error("宿主 Bot WebSocket 提前关闭")); });
    });
  }
}
