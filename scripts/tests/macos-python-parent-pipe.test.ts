import {expect,test} from 'bun:test';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {macPythonParentPipeArgs} from '../../src/main/services/macos-python-parent-pipe';
const native=process.platform==='darwin'?test:test.skip;
function alive(pid:number){try{return !execFileSync('/bin/ps',['-p',String(pid),'-o','stat='],{encoding:'utf8'}).trim().startsWith('Z');}catch{return false;}}
native('isolated update guard preserves normal output and a failing command exit code',async()=>{
 const p=spawn('/usr/bin/python3',macPythonParentPipeArgs(['-I','-c','import sys;print("synthetic-output",flush=True);sys.exit(7)']),{detached:true});let output='';p.stdout.on('data',b=>output+=b);
 const [code]=await once(p,'close');expect(code).toBe(7);expect(output.trim()).toBe('synthetic-output');
});
native('actual parent SIGKILL closes the guard pipe and stops its Python command without Core signals',async()=>{
 const args=macPythonParentPipeArgs(['-I','-c','import os,json,time;print(json.dumps([os.getpid()]),flush=True);time.sleep(300)']);
 const worker=`const {spawn}=require('node:child_process');const p=spawn('/usr/bin/python3',${JSON.stringify(args)},{detached:true,stdio:['pipe','inherit','inherit']});console.log(JSON.stringify({guard:p.pid}));setInterval(()=>{},1000);`;
 const parent=spawn(process.execPath,['-e',worker]);let buffer='',stderr='',guard=0,child=0;parent.stderr.on('data',b=>stderr+=b);
 const ready=new Promise<void>((resolve,reject)=>{parent.stdout.on('data',b=>{buffer+=b;for(const line of buffer.split('\n'))try{const value=JSON.parse(line);if(Array.isArray(value))child=value[0];else guard=value.guard??guard;}catch{}if(guard&&child)resolve();});parent.once('error',reject);});
 try{
  await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(Error('Guard fixture timed out: '+buffer+' / '+stderr)),4000))]);
  expect(alive(guard)).toBe(true);expect(alive(child)).toBe(true);parent.kill('SIGKILL');await once(parent,'exit');
  const deadline=Date.now()+5000;while((alive(guard)||alive(child))&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
  expect(alive(guard)).toBe(false);expect(alive(child)).toBe(false);
 }finally{if(parent.exitCode===null&&parent.signalCode===null)parent.kill('SIGKILL');if(guard&&alive(guard))process.kill(-guard,'SIGKILL');}
},10000);
