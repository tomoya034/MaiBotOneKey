import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
let bootSession: Promise<string | undefined> | undefined;

export function macBootSession(): Promise<string | undefined> {
  return bootSession ??= process.platform === "darwin"
    ? execute("/usr/sbin/sysctl",["-n","kern.bootsessionuuid"],{timeout:2000}).then(r=>r.stdout.trim()||undefined).catch(()=>undefined)
    : Promise.resolve(undefined);
}
export async function macProcessStartedAfter(pid:number, createdAt:number):Promise<boolean> {
  if(process.platform!=="darwin")return false;
  try {
    const result=await execute("/bin/ps",["-p",String(pid),"-o","lstart="],{timeout:2000,env:{...process.env,LC_ALL:"C",TZ:"UTC"}});
    const birth=Date.parse(result.stdout.trim()+" UTC");
    return Number.isFinite(birth) && birth > createdAt;
  } catch { return false; } // Unknown identity never steals a live lease.
}

export interface MacOwnedProcess {pid:number;parent:number;identity:string;zombie:boolean}
async function processTable():Promise<MacOwnedProcess[]> {
  const {stdout}=await execute("/bin/ps",["-axww","-o","pid=,ppid=,lstart=,stat=,comm="],{timeout:5000,maxBuffer:8*1024*1024,env:{...process.env,LC_ALL:"C"}});
  return stdout.split("\n").flatMap(line=>{
    const m=/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.+)$/u.exec(line);
    return m?[{pid:Number(m[1]),parent:Number(m[2]),identity:m[3].replace(/\s+/gu," ")+" "+m[5],zombie:m[4].includes("Z")}]:[];
  });
}
/** Capture only descendants of a currently managed child. No name-based signal
 * authority; this metadata is used solely to wait for those identities to exit.
 */
export async function macOwnedProcessTree(pid:number):Promise<MacOwnedProcess[]> {
  const rows=await processTable(),ids=new Set([pid]); let changed=true;
  while(changed){changed=false;for(const p of rows)if(ids.has(p.parent)&&!ids.has(p.pid)){ids.add(p.pid);changed=true;}}
  return rows.filter(p=>ids.has(p.pid));
}
export async function waitMacOwnedProcessesStopped(owned:readonly MacOwnedProcess[],timeout=95000):Promise<void> {
  if(!owned.length)return;
  const deadline=Date.now()+timeout;
  do {
    const current=await processTable();
    if(!owned.some(p=>current.some(c=>!c.zombie&&c.pid===p.pid&&c.identity===p.identity)))return;
    await new Promise(resolve=>setTimeout(resolve,200));
  }while(Date.now()<deadline);
  throw new Error("受控Core子程序尚未全数退出；禁止搬动或恢复资料");
}
export async function assertMacManagedListener(pid:number,port:number,startedAt?:number):Promise<void> {
  if(!Number.isInteger(pid)||pid<2||!Number.isInteger(port)||port<1||port>65535)throw new Error("没有可验证的受控Core监听者");
  if(startedAt&&await macProcessStartedAfter(pid,startedAt))throw new Error("Core PID已被重新使用，未传送凭证");
  const tree=await macOwnedProcessTree(pid),root=tree.find(p=>p.pid===pid);
  if(!root||root.zombie||root.parent!==process.pid)throw new Error("Core启动身分不归当前App持有，未传送凭证");
  const {stdout}=await execute("/usr/sbin/lsof",["-nP",`-iTCP:${port}`,"-sTCP:LISTEN","-Fp"],{timeout:5000});
  const owners=stdout.split("\n").filter(line=>/^p\d+$/u.test(line)).map(line=>Number(line.slice(1)));
  if(!owners.length||owners.some(owner=>!tree.some(p=>p.pid===owner&&!p.zombie)))throw new Error("HTTP监听者不属于受控Core程序树，未传送凭证");
}
