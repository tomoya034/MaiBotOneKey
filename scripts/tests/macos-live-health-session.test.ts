import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLiveCoreVerifier} from '../../src/main/services/macos-live-health';
import type {RuntimePaths} from '../../src/shared/contracts';

test('repeated unhealthy WebSocket probes reuse login and reauthenticate after session expiry',async()=>{
 const root=await mkdtemp(join(tmpdir(),'onekey-health-session-'));
 await mkdir(join(root,'data'));await mkdir(join(root,'plugins'));
 await writeFile(join(root,'data/webui.json'),JSON.stringify({access_token:'unit-fixture-only'}));
 let logins=0,expire=false,rateLimited=false;
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
  const path=new URL(request.url).pathname;
  if(path==='/')return new Response('<!doctype html><html></html>');
  if(path==='/api/webui/auth/verify'){
   logins++;if(rateLimited)return Response.json({error:'rate limited'},{status:429,headers:{'Retry-After':'60'}});
   return Response.json({valid:true},{headers:{'Set-Cookie':`maibot_session=unit-${logins}; HttpOnly`}});
  }
  if(path==='/api/webui/system/status'){
   if(expire){expire=false;return Response.json({error:'expired'},{status:401});}
   return Response.json({running:true,version:'1.3.19'});
  }
  if(path==='/api/webui/plugins/installed')return Response.json({plugins:[]});
  return new Response('unavailable',{status:503});
 }});
 const check=createLiveCoreVerifier({maibotRoot:root} as RuntimePaths,()=>server.url.href);
 try {
  for(let i=0;i<25;i++)await expect(check('1.3.19')).rejects.toThrow('WebSocket');
  expect(logins).toBe(1);
  expire=true;await expect(check('1.3.19')).rejects.toThrow();
  await expect(check('1.3.19')).rejects.toThrow('WebSocket');
  expect(logins).toBe(2);
  rateLimited=true;
  const limited=createLiveCoreVerifier({maibotRoot:root} as RuntimePaths,()=>server.url.href);
  for(let i=0;i<25;i++)await expect(limited('1.3.19')).rejects.toThrow('登入');
  expect(logins).toBe(3);
 } finally {server.stop(true);await rm(root,{recursive:true,force:true});}
});
