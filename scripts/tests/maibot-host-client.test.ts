import { expect, test } from "bun:test";
import { MaiBotHostClient } from "../../src/main/services/maibot-host-client";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";

const endpoint = "http://127.0.0.1:18743", token = "SYNTHETIC-HOST-CLIENT-ONLY";
const loginResponse = () => Response.json({ valid: true }, { headers: { "Set-Cookie": "maibot_host_session_abcdef=synthetic-session; HttpOnly; Path=/" } });

test("unhealthy components reuse a single official host session instead of consuming the login rate limit", async () => {
  let logins = 0, requests = 0;
  const client = new MaiBotHostClient(() => endpoint, async () => token, (async (url, init) => {
    if (String(url).endsWith("/auth/verify")) { logins++; return loginResponse(); }
    requests++; expect(new Headers(init?.headers).get("Cookie")).toBe("maibot_host_session_abcdef=synthetic-session");
    return Response.json({ privateFailure: token }, { status: 503 });
  }) as typeof fetch);
  for (let count = 0; count < 25; count++) {
    const result = await client.call("/api/host/bots").catch(error => String(error));
    expect(result).toContain("HTTP 503"); expect(result).not.toContain(token);
  }
  expect(logins).toBe(1); expect(requests).toBe(25);
});

test("parallel host operations share one in-flight authentication and explicit official management headers", async () => {
  let release!: () => void, logins = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new MaiBotHostClient(() => endpoint, async () => token, (async (url, init) => {
    expect(init?.redirect).toBe("error");
    if (String(url).endsWith("/auth/verify")) { logins++; await gate; return loginResponse(); }
    const headers = new Headers(init?.headers);
    expect(headers.get("Origin")).toBe(endpoint); expect(headers.get("X-MaiBot-Host")).toBe("1");
    expect(String(url)).not.toContain(token); return Response.json({ ok: true });
  }) as typeof fetch);
  const a = client.call("/api/host/bots"), b = client.call("/api/host/bots/selection", "POST", { bot_id: "synthetic" });
  release(); expect(await a).toEqual({ ok: true }); expect(await b).toEqual({ ok: true }); expect(logins).toBe(1);
});

test("an expired session is reauthenticated without swallowing the failed component check", async () => {
  let logins = 0, expired = true;
  const client = new MaiBotHostClient(() => endpoint, async () => token, (async url => {
    if (String(url).endsWith("/auth/verify")) { logins++; return loginResponse(); }
    if (expired) { expired = false; return Response.json({}, { status: 401 }); }
    return Response.json({ ok: true });
  }) as typeof fetch);
  await expect(client.call("/api/host/bots")).rejects.toThrow("HTTP 401");
  expect(await client.call("/api/host/bots")).toEqual({ ok: true }); expect(logins).toBe(2);
});

test("a failed login honors Retry-After, and credential rotation gets its own retry identity", async () => {
  let clock = 100000, logins = 0, password = token;
  const client = new MaiBotHostClient(() => endpoint, async () => password, (async () => {
    logins++; return Response.json({ leak: password }, { status: 429, headers: { "Retry-After": "60" } });
  }) as typeof fetch, () => clock);
  await expect(client.call("/api/host/bots")).rejects.toThrow("HTTP 429");
  clock += 59000; await expect(client.call("/api/host/bots")).rejects.toThrow("等待重试"); expect(logins).toBe(1);
  clock += 1000; await expect(client.call("/api/host/bots")).rejects.toThrow("HTTP 429"); expect(logins).toBe(2);
  password = "SYNTHETIC-ROTATED-ONLY"; await expect(client.call("/api/host/bots")).rejects.toThrow("HTTP 429"); expect(logins).toBe(3);
});

test("activation retries preserve the sanitized login cause while respecting the retry gate", async () => {
  let clock = 100000, logins = 0;
  const client = new MaiBotHostClient(() => endpoint, async () => token, (async () => {
    logins++; return Response.json({ privateResponse: token }, { status: 401 });
  }) as typeof fetch, () => clock);
  await expect(client.call("/api/host/bots")).rejects.toThrow("HTTP 401");
  for (let i = 0; i < 5; i++) {
    clock += 500;
    const error = await client.call("/api/host/bots").catch(error => String(error));
    expect(error).toContain("HTTP 401");
    expect(error).toContain("等待重试");
    expect(error).not.toContain(token);
  }
  expect(logins).toBe(1);
});

test("foreign destinations and API path escapes are rejected before any credential read or request", async () => {
  let tokens = 0, requests = 0;
  const read = async () => { tokens++; return token; }, request = (async () => { requests++; return loginResponse(); }) as typeof fetch;
  for (const value of ["https://example.test", "http://127.0.0.1:18743/path", "http://user:password@127.0.0.1:18743/"]) {
    await expect(new MaiBotHostClient(() => value, read, request).call("/api/host/bots")).rejects.toThrow("本机地址");
  }
  const client = new MaiBotHostClient(() => endpoint, read, request);
  for (const path of ["https://example.test/api/host/bots", "//example.test/api/host/bots", "/api/../secret", "/api/%2e%2e/secret", "/api/host\\outside", "http://:malformed-private-value"]) await expect(client.call(path)).rejects.toThrow("路径");
  expect(tokens).toBe(0); expect(requests).toBe(0);
});

test("an instance switch during authentication cannot send a management operation to either wrong instance", async () => {
  let current = endpoint, release!: () => void, operations = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new MaiBotHostClient(() => current, async () => token, (async url => {
    if (String(url).endsWith("/auth/verify")) { await gate; return loginResponse(); }
    operations++; return Response.json({ ok: true });
  }) as typeof fetch);
  const call = client.call("/api/host/bots", "POST", { name: "synthetic" });
  await Promise.resolve(); await Promise.resolve(); current = "http://127.0.0.1:18744"; release();
  await expect(call).rejects.toThrow("已切换"); expect(operations).toBe(0);
});

test("an endpoint switch while the credential is being read refuses before any authentication request", async () => {
  let current = endpoint, release!: () => void, requests = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new MaiBotHostClient(() => current, async () => { await gate; return token; }, (async () => { requests++; return loginResponse(); }) as typeof fetch);
  const call = client.call("/api/host/bots"); current = "http://127.0.0.1:18744"; release();
  await expect(call).rejects.toThrow("已切换"); expect(requests).toBe(0);
});

test("legacy or missing cookies and malformed login bodies do not become accepted host sessions", async () => {
  for (const response of [Response.json({ valid: true }, { headers: { "Set-Cookie": "maibot_session=legacy; HttpOnly" } }), new Response("SYNTHETIC-PRIVATE-RESPONSE")]) {
    let requests = 0;
    const client = new MaiBotHostClient(() => endpoint, async () => token, (async () => { requests++; return response; }) as typeof fetch);
    const error = await client.call("/api/host/bots").catch(error => String(error));
    expect(error).not.toContain("SYNTHETIC-PRIVATE-RESPONSE"); expect(requests).toBe(1);
    await expect(client.call("/api/host/bots")).rejects.toThrow("等待重试"); expect(requests).toBe(1);
  }
});

test("browser cookies renew after a Host restart invalidates its previous session", async () => {
  let logins=0, probes=0;
  const client=new MaiBotHostClient(()=>endpoint,async()=>token,(async(url)=>{
    if(String(url).endsWith('/auth/verify')){logins++;return Response.json({valid:true},{headers:{'Set-Cookie':`maibot_host_session_abcdef=synthetic-${logins}; HttpOnly`}});}
    probes++;return probes===2?new Response('',{status:401}):Response.json({configured:true});
  }) as typeof fetch);
  expect(await client.browserSessionCookie()).toEqual({name:'maibot_host_session_abcdef',value:'synthetic-1'});
  expect(await client.browserSessionCookie()).toEqual({name:'maibot_host_session_abcdef',value:'synthetic-2'});
  expect(logins).toBe(2);expect(probes).toBe(3);
});

test("real local WS probes reuse the HTTP host cookie across rejection and require the official ready event", async () => {
  const server = createServer(), sockets = new WebSocketServer({ noServer: true });
  let refuse = true, logins = 0, upgrades = 0;
  server.on("upgrade", (request, socket, head) => {
    upgrades++;
    expect(request.headers.cookie).toBe("maibot_host_session_abcdef=synthetic-session");
    expect(request.url).toBe("/api/host/bots/" + "a".repeat(32) + "/proxy/api/webui/ws");
    if (refuse) { socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"); return; }
    sockets.handleUpgrade(request, socket, head, ws => { ws.send(JSON.stringify({ event: "ready" })); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new MaiBotHostClient(() => origin, async () => token, (async () => { logins++; return loginResponse(); }) as typeof fetch);
  const path = "/api/host/bots/" + "a".repeat(32) + "/proxy/api/webui/ws";
  try {
    for (let count = 0; count < 5; count++) await expect(client.readyWebSocket(path)).rejects.toThrow("HTTP 403");
    refuse = false; await client.readyWebSocket(path);
    expect(logins).toBe(1); expect(upgrades).toBe(6);
  } finally {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
