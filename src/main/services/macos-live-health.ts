import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";
import type { RuntimePaths } from "../../shared/contracts";

/** Check the actual installed instance, not just any HTML process occupying its port. */
export async function verifyLiveCore(paths: RuntimePaths, endpoint: string, expectedVersion: string): Promise<void> {
  await createLiveCoreVerifier(paths,()=>endpoint)(expectedVersion);
}

/** One activation owns one authenticated session. Repeated component failures
 * must not consume Core's login rate limit or hide their original cause. */
export function createLiveCoreVerifier(paths: RuntimePaths, readEndpoint: () => string): (version: string) => Promise<void> {
 let session: {endpoint:string;token:string;cookie:string} | undefined;
 let lastIdentity = "", retryLoginAfter = 0;
 return async (expectedVersion: string): Promise<void> => {
  const endpoint = readEndpoint();
  const request = (path: string, options: RequestInit = {}) => fetch(new URL(path, endpoint), { ...options, signal: AbortSignal.timeout(4000) });
  const root = await request("/");
  if (!root.ok || !(await root.text()).toLowerCase().includes("<!doctype html")) throw new Error("实际目录 Dashboard 不可用");
  const auth = JSON.parse(await readFile(join(paths.maibotRoot,"data/webui.json"),"utf8")) as { access_token: string };
  const identity = JSON.stringify([endpoint,auth.access_token]);
  if (identity!==lastIdentity) {lastIdentity=identity;retryLoginAfter=0;session=undefined;}
  if (!session || session.endpoint!==endpoint || session.token!==auth.access_token) {
    if (Date.now()<retryLoginAfter) throw new Error("实际目录登入暂未通过，等待重试以避免触发限流");
    const login = await request("/api/webui/auth/verify", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:auth.access_token})});
    if (!login.ok || !(await login.json() as {valid:boolean}).valid) {
      const header=login.headers.get("Retry-After"), seconds=Number(header);
      const delay=header ? (Number.isFinite(seconds) ? seconds*1000 : Date.parse(header)-Date.now()) : 0;
      retryLoginAfter=Date.now()+Math.max(15000,Math.min(120000,Number.isFinite(delay)?delay:0));
      throw new Error("实际目录登入验证失败");
    }
    const cookie = login.headers.getSetCookie().map(c => c.split(";",1)[0]).join("; ");
    if (!cookie) throw new Error("实际目录登入未返回会话");
    session = {endpoint,token:auth.access_token,cookie};
  }
  const cookie = session.cookie;
  const status = await request("/api/webui/system/status", {headers:{Cookie:cookie}});
  if (status.status===401) {session=undefined;throw new Error("实际目录登入会话已失效，将重新验证");}
  const info = await status.json() as { running: boolean; version: string };
  if (!status.ok || !info.running || info.version !== expectedVersion) throw new Error("实际 Core 版本或运行状态不符");
  const plugins = await request("/api/webui/plugins/installed", {headers:{Cookie:cookie}});
  if (plugins.status===401) {session=undefined;throw new Error("实际目录登入会话已失效，将重新验证");}
  if (!plugins.ok) throw new Error("实际插件状态不可用");
  const installed = new Map(((await plugins.json()) as {plugins:Array<{id:string;enabled?:boolean;load_status:string}>}).plugins.map(p=>[p.id,p]));
  for (const folder of await readdir(join(paths.maibotRoot,"plugins"),{withFileTypes:true})) {
    if (!folder.isDirectory() || folder.name.startsWith(".") || folder.name.startsWith("__")) continue;
    const manifest=JSON.parse(await readFile(join(paths.maibotRoot,"plugins",folder.name,"_manifest.json"),"utf8")) as {id:string};
    const plugin=installed.get(manifest.id);
    if (!plugin || ["failed","error","incompatible"].includes(plugin.load_status) || (plugin.enabled!==false && plugin.load_status!=="success")) throw new Error(`实际插件未健康载入：${manifest.id}`);
  }
  await new Promise<void>((resolve,reject) => {
    const url = new URL("/api/webui/ws",endpoint);url.protocol=url.protocol==="https:"?"wss:":"ws:";
    const socket = new WebSocket(url,{headers:{Cookie:cookie},handshakeTimeout:4000});
    const timer = setTimeout(()=>finish(new Error("实际 Core WebSocket 就绪超时")),5000);
    let finished=false;
    const finish=(error?:Error)=>{if(finished)return;finished=true;clearTimeout(timer);socket.terminate();error?reject(error):resolve();};
    socket.on("message",bytes=>{try {if(JSON.parse(bytes.toString()).event==="ready")finish();}catch {finish(new Error("WebSocket 响应无效"));}});
    socket.on("error",()=>finish(new Error("实际 Core WebSocket 连线失败")));
    socket.on("close",()=>{if(!finished)finish(new Error("实际 Core WebSocket 提前关闭"));});
  });
 };
}
