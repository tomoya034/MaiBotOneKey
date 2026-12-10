import {expect,test} from 'bun:test';
import {join} from 'node:path';
import {completeMacActivation,macActivationBots,macActivationProgress,type MacActivation} from '../../src/main/services/macos-activation';
import type {MaiBotWorkspace} from '../../src/main/services/maibot-deployment-state';
function fixture(){
 const events:string[]=[];let starts=0;
 const a:MacActivation={result:{changed:true,before:'1.3.18',after:'1.3.19'},resume:true,closing:()=>false,cancelled:()=>false,
  start:async()=>{starts++;events.push('start');},stop:async()=>{events.push('stop');},stopped:()=>false,
  check:async v=>{events.push('healthy:'+v);},validateData:async()=>{events.push('data');},confirm:async()=>{events.push('confirm');},
  rollback:async()=>{events.push('paired-rollback');},reload:()=>{events.push('reload');},diagnostic:()=>{}};
 return {a,events,starts:()=>starts};
}
test('activation confirms only after real health and data checks; a stopped service returns stopped',async()=>{
 const f=fixture();f.a.resume=false;await completeMacActivation(f.a);
 expect(f.events).toEqual(['start','healthy:1.3.19','data','confirm','stop']);
});
test('a post-switch process exit rolls back the matched transaction before starting and checking old Core',async()=>{
 const f=fixture();f.a.stopped=()=>f.starts()===1;
 await expect(completeMacActivation(f.a)).rejects.toThrow('已恢复旧环境');
 expect(f.events).toEqual(['start','stop','paired-rollback','reload','start','healthy:1.3.18']);
});
test('shutdown leaves an unconfirmed durable transaction for next-launch recovery; cancelled updates restore',async()=>{
 const f=fixture();f.a.closing=()=>true;await expect(completeMacActivation(f.a)).rejects.toThrow('App 正在关闭');
 expect(f.events).toEqual(['start']);
 const g=fixture();g.a.cancelled=()=>true;await expect(completeMacActivation(g.a)).rejects.toThrow('已取消');
 expect(g.events).toContain('paired-rollback');expect(g.events).not.toContain('confirm');
});
test('failed snapshot recovery blocks restart, and unchanged-version failure never claims rollback',async()=>{
 const f=fixture();f.a.stopped=()=>true;f.a.rollback=async()=>{throw Error('snapshot missing');};
 await expect(completeMacActivation(f.a)).rejects.toThrow('禁止启动未配对环境');expect(f.starts()).toBe(1);
 const g=fixture();g.a.resume=false;g.a.result.changed=false;g.a.stopped=()=>true;
 await expect(completeMacActivation(g.a)).rejects.toThrow('未切换 generation');expect(g.events).not.toContain('paired-rollback');
});

test('GUI publishes 100 percent completed only after live activation; final completion is not remapped to 96',()=>{
 const completed={phase:'completed' as const,percent:100,label:'done',updatedAt:1};
 expect(macActivationProgress(completed)).toMatchObject({phase:'validating',percent:96});
 expect(macActivationProgress(completed,true)).toBe(completed);
 const pending={...completed,phase:'switching' as const};expect(macActivationProgress(pending)).toBe(pending);
});

test('same-generation verification and recovery use the stopped registry, while a new generation uses its attested roster', () => {
  const root = join('TEST', 'workspace');
  const id = 'a'.repeat(32), added = 'b'.repeat(32);
  const workspace: MaiBotWorkspace = { schema: 1, kind: 'host-bots-v1', hostApi: 1, sdkVersion: '2.23.0',
    bots: [{ id, directory: `bots/${id}`, desiredState: 'running' }] };
  const before = { generation: 'old', bots: [
    { id, root: join(root, 'bots', id), desiredState: 'stopped' as const },
    { id: added, root: join(root, 'bots', added), desiredState: 'stopped' as const },
  ] };
  expect(macActivationBots(root, { generation: 'old', workspace }, before)).toEqual(before.bots);
  expect(macActivationBots(root, { generation: 'new', workspace }, before)).toEqual([
    { id, root: join(root, 'bots', id), desiredState: 'running' },
  ]);
});

test('activation failure keeps the last health cause and gives a next step after paired restore',async()=>{
 const f=fixture();f.a.resume=false;
 f.a.check=async()=>{throw Error('实际目录 Dashboard 不可用');};
 const now=Date.now;let time=0;Date.now=()=>time+=61000;
 let message='';
 try {await completeMacActivation(f.a);} catch(error) {message=String(error);}
 finally {Date.now=now;}
 expect(message).toContain('实际目录 Dashboard 不可用');
 expect(message).toContain('已恢复旧环境与配对资料快照');
 expect(message).toContain('处理方法：');
 expect(message).toContain('运行日志');
 expect(f.events).toContain('paired-rollback');
 expect(f.events).not.toContain('confirm');
});

test('a live Core exit retains the service exit reason and guidance without committing',async()=>{
 const f=fixture();f.a.stopped=()=>f.starts()===1;
 f.a.stoppedReason=()=>'Process exited unexpectedly: 1';
 let message='';try {await completeMacActivation(f.a);} catch(error) {message=String(error);}
 expect(message).toContain('Process exited unexpectedly: 1');
 expect(message).toContain('处理方法：');
 expect(f.events).toContain('healthy:1.3.18');
 expect(f.events).not.toContain('confirm');
});
