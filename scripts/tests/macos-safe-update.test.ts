import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MacOfficialSources, MacSafeUpdate, type MacUpdateHooks } from "../../src/main/services/macos-safe-update";
import { persistenceProblem, recoverExistingEnvironment } from "../../src/main/services/deployment-recovery";
import { PythonDependencyManager } from "../../src/main/services/python-dependency-manager";
import { deploymentFile, readMaiBotDeployment } from "../../src/main/services/maibot-deployment-state";
import type { RuntimePaths } from "../../src/shared/contracts";
const roots: string[]=[];
afterEach(async()=>{for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});});
async function fixture(failure?: string) {
 const base=await mkdtemp(join(tmpdir(),'onekey-safe-'));roots.push(base);
 const root=join(base,'Core');const assets=join(base,'macos-update');
 await mkdir(join(base,'runtime'),{recursive:true});await mkdir(assets);
 for(const n of ['config','data','plugins']){await mkdir(join(root,n),{recursive:true});await writeFile(join(root,n,'marker'),n+'-original');}
 const before={schema:1,mode:'pypi',generation:'original-generation',packageVersion:'1.3.18',sourceUrl:'https://pypi.org/simple',installedAt:42};
 await writeFile(deploymentFile(root),JSON.stringify(before));await mkdir(join(root,'.onekey/environments/original-generation'),{recursive:true});
 const bytes=Buffer.from('TEST ONLY WHEEL');const hash=createHash('sha256').update(bytes).digest('hex');
 await writeFile(join(assets,'compatibility.json'),JSON.stringify({schema:1,targets:{'1.3.18':{coreSha256:hash,dashboard:'1.9.12'},'1.3.19':{coreSha256:hash,dashboard:'1.9.13',dashboardSha256:hash}},patch:{}}));
 const paths={installRoot:base,runtimeRoot:join(base,'runtime'),maibotRoot:root,activeInstanceId:'stable-instance',logsRoot:join(base,'logs')} as RuntimePaths;
 let version='1.3.19';
 const hooks: MacUpdateHooks={
  freeBytes:async()=>failure==='disk'?0:100*1024**3,
  fetch:(async(url:any)=>{
   if(failure==='network')throw Error('network disconnected');
   if(String(url).endsWith('/json')){
    const filename=String(url).includes('maibot-dashboard')?'maibot_dashboard-1.9.13-py3-none-any.whl':'maibot-1.3.19-py3-none-any.whl';
    return Response.json({urls:[{filename,url:'https://files.pythonhosted.org/'+filename,digests:{sha256:hash},yanked:false}]});
   }
   return new Response(failure==='checksum'?'corrupt':bytes);
  }) as typeof fetch,
  python:(p)=>({
   getPythonPath(){return '/usr/bin/python3';},
   getPythonEnvRoot(){return p.pythonEnvRoot;},
   async ensurePythonEnvironment(){await mkdir(p.pythonEnvRoot,{recursive:true});},
   async installMaiBot(v:string){version=v;if(failure==='plugin')throw Error('plugin dependency incompatible');return {sourceUrl:'https://pypi.org/simple'};},
   async execute(args:string[]){
    if(args.includes('-c'))return [failure==='dashboard'?'1.10.0':'1.9.13'];
    if(args.includes('init'))for(const n of ['config','data','plugins'])await mkdir(join(p.maibotRoot,n),{recursive:true});
    if(args.includes('check')&&failure==='python')throw Error('Unreviewed Python version');
    if(args.includes('boot')){await writeFile(join(p.maibotRoot,'data/marker'),'candidate-migrated');if(failure==='boot')throw Error('Core failed to start');}
    return [];
   },
  }) as any,
 };
 return {base,root,assets,paths,before,hooks,manager:new MacSafeUpdate(paths,hooks)};
}
for(const failure of ['network','checksum','disk','python','plugin','boot','dashboard'])test(`safe transaction ${failure} failure keeps exact old data and deployment`,async()=>{
 const {root,before,manager}=await fixture(failure);
 await expect(manager.install('1.3.19',new AbortController().signal)).rejects.toThrow();
 expect(readMaiBotDeployment(root)).toEqual(before);
 for(const n of ['config','data','plugins'])expect(await readFile(join(root,n,'marker'),'utf8')).toBe(n+'-original');
});
test('fresh-install errors explain low space without claiming an existing deployment was retained',async()=>{
 const f=await fixture('disk');
 await rm(f.root,{recursive:true});await mkdir(f.root);
 let progress:any;
 try {await f.manager.install('1.3.19',new AbortController().signal,p=>{progress=p;});throw Error('expected failure');}
 catch(error) {
  const text=String(error);
  expect(text).toContain('安装未完成，尚未建立可用部署');
  expect(text).toContain('磁盘剩余空间不足');
  expect(text).not.toContain('原环境与资料已保留');
  expect(text).toContain('技术详情：');
 }
 expect(progress.detail).not.toContain('技术详情：');
 expect(progress.errorDetails).toContain('技术详情：');
 expect(readMaiBotDeployment(f.root)).toBeUndefined();
});
test('unknown target, lost deployment and conflicting updates fail closed',async()=>{
 const {root,manager}=await fixture();
 await expect(manager.install('2.0.0',new AbortController().signal)).rejects.toThrow('尚未完成');
 await writeFile(join(root,'.onekey/update.lock'),JSON.stringify({pid:process.pid}));
 await expect(manager.recover()).rejects.toThrow('另一个更新');
 await rm(join(root,'.onekey/update.lock'));await rm(deploymentFile(root));
 await expect(manager.install('1.3.19',new AbortController().signal)).rejects.toThrow('部署记录缺失');
});
test('cancellation after migration never modifies live state; same version is a no-op',async()=>{
 const f=await fixture();const controller=new AbortController();
 f.hooks.checkpoint=(name)=>{if(name==='verified')controller.abort();};
 await expect(f.manager.install('1.3.19',controller.signal)).rejects.toThrow();
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
 delete f.hooks.checkpoint;
 await f.manager.install('1.3.19',new AbortController().signal);
 const state=readMaiBotDeployment(f.root);
 const result=await f.manager.install('1.3.19',new AbortController().signal);
 expect(result.changed).toBe(false);expect(readMaiBotDeployment(f.root)).toEqual(state);
});
for(const checkpoint of ['swapped-config','swapped-data','swapped-plugins','record-saved'])test(`failure at ${checkpoint} restores old program AND pre-migration data`,async()=>{
 const f=await fixture();f.hooks.checkpoint=(name)=>{if(name===checkpoint)throw Error('injected switch failure');};
 await expect(f.manager.install('1.3.19',new AbortController().signal)).rejects.toThrow();
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
 await f.manager.recover();expect(readMaiBotDeployment(f.root)).toEqual(f.before);
});
test('controlled rollback preserves post-update data separately and restores matched snapshot',async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal);
 const current=readMaiBotDeployment(f.root)!;
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('candidate-migrated');
 await writeFile(join(f.root,'data/new-chat'),'post-update-chat');
 await f.manager.rollback();expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
 const tx=join(f.root,'.onekey/transactions',current.generation);
 const saved=(await readdir(tx)).find(n=>n.startsWith('data-interrupted-'));
 expect(saved).toBeDefined();expect(await readFile(join(tx,saved!,'new-chat'),'utf8')).toBe('post-update-chat');
});
test('fresh process recovers a hard interruption after directory swap',async()=>{
 const f=await fixture();const id='crashed-generation';const dir=join(f.root,'.onekey/transactions',id);
 await mkdir(join(dir,'snapshot'),{recursive:true});
 for(const n of ['config','data','plugins'])await cp(join(f.root,n),join(dir,'snapshot',n),{recursive:true});
 await writeFile(join(dir,'journal.json'),JSON.stringify({schema:2,id,root:f.root,instanceId:f.paths.activeInstanceId,phase:'switching',before:f.before,present:['config','data','plugins']}));
 await writeFile(join(f.root,'data/marker'),'partially-migrated-data');
 await writeFile(join(f.root,'.onekey/update.lock'),JSON.stringify({pid:99999999}));
 // The journal and stale lease represent on-disk state after a killed process, not an exception path.
 const recovered = await new MacSafeUpdate(f.paths).recover();
 expect(recovered).toEqual([{transaction:id,interruptedPhase:'switching',outcome:'restored-pair',restoredCore:'1.3.18'}]);
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
 expect(await new MacSafeUpdate(f.paths).recover()).toEqual([]);expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
});
test('workspace recovery refuses an unavailable old snapshot before touching legacy data, even before host swap',async()=>{
 const f=await fixture(),id='future-workspace',dir=join(f.root,'.onekey/transactions',id);
 await mkdir(dir,{recursive:true});
 const journal={schema:3,dataFormat:'host-bots-v1',target:{coreVersion:'1.4.3',dashboardVersion:'1.10.3'},id,root:f.root,instanceId:f.paths.activeInstanceId,phase:'switching',before:f.before,present:['config','data','plugins'],workspaceBots:[{id:'a'.repeat(32),directory:'.',desiredState:'running'}]};
 const bytes=JSON.stringify(journal);await writeFile(join(dir,'journal.json'),bytes);
 await expect(f.manager.recover()).rejects.toThrow('快照缺失');
 expect(await readFile(join(dir,'journal.json'),'utf8')).toBe(bytes);
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 for(const name of ['config','data','plugins'])expect(await readFile(join(f.root,name,'marker'),'utf8')).toBe(name+'-original');
});
test('failed snapshot restoration blocks Core startup until a controlled recovery succeeds',async()=>{
 const f=await fixture();let transaction='';
 f.hooks.checkpoint=async(name)=>{if(name==='swapped-data'){
  transaction=(await readdir(join(f.root,'.onekey/transactions')))[0];
  await (await import('node:fs/promises')).rename(join(f.root,'.onekey/transactions',transaction,'snapshot/data'),join(f.root,'.onekey/transactions',transaction,'saved-data'));
  throw Error('injected switch failure with unavailable data snapshot');
 }};
 await expect(f.manager.install('1.3.19',new AbortController().signal)).rejects.toThrow();
 expect(persistenceProblem(f.root)).toContain('禁止启动 Core');
 await (await import('node:fs/promises')).rename(join(f.root,'.onekey/transactions',transaction,'saved-data'),join(f.root,'.onekey/transactions',transaction,'snapshot/data'));
 await f.manager.recover();expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
});

test('recovery does not move any live tree when a later snapshot is missing',async()=>{
 const f=await fixture(),id='missing-last-tree',dir=join(f.root,'.onekey/transactions',id);
 await mkdir(join(dir,'snapshot'),{recursive:true});
 for(const name of ['config','data'])await cp(join(f.root,name),join(dir,'snapshot',name),{recursive:true});
 const journal={schema:2,id,root:f.root,instanceId:f.paths.activeInstanceId,phase:'switching',before:f.before,present:['config','data','plugins']};
 await writeFile(join(dir,'journal.json'),JSON.stringify(journal));
 for(const name of ['config','data','plugins'])await writeFile(join(f.root,name,'marker'),`${name}-current`);
 await expect(f.manager.recover()).rejects.toThrow();
 for(const name of ['config','data','plugins'])expect(await readFile(join(f.root,name,'marker'),'utf8')).toBe(`${name}-current`);
 expect(JSON.parse(await readFile(join(dir,'journal.json'),'utf8'))).toEqual(journal);
 expect((await readdir(dir)).some(name=>name.includes('-interrupted-'))).toBe(false);
});

test('transaction and lock symlinks cannot read or modify another project',async()=>{
 const f=await fixture(),outside=join(f.base,'independent');await mkdir(outside);
 const lease=join(outside,'lease.json'),original=JSON.stringify({pid:process.pid});await writeFile(lease,original);
 await symlink(lease,join(f.root,'.onekey/update.lock'));
 await expect(f.manager.recover()).rejects.toThrow('符号链接');
 expect(await readFile(lease,'utf8')).toBe(original);
 await rm(join(f.root,'.onekey/update.lock'));
 await symlink(outside,join(f.root,'.onekey/transactions'));
 await expect(f.manager.recover()).rejects.toThrow('独立资料夹');
 expect(await readdir(outside)).toEqual(['lease.json']);
 await rm(join(f.root,'.onekey/transactions'));await mkdir(join(f.root,'.onekey/transactions/dangling'),{recursive:true});
 await symlink(join(outside,'must-not-create'),join(f.root,'.onekey/transactions/dangling/journal.json'));
 await expect(f.manager.recover()).rejects.toThrow('独立档案');
 expect(existsSync(join(outside,'must-not-create'))).toBe(false);
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
});

test('activation confirmation validates the same journal contract as startup recovery',async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal,undefined,true);
 const state=readMaiBotDeployment(f.root)!,file=join(f.root,'.onekey/transactions',state.generation,'journal.json');
 const original=JSON.parse(await readFile(file,'utf8'));
 for(const change of [{schema:3},{present:['config','data','data']},{instanceId:'foreign-instance'}]){
  const invalid={...original,...change};await writeFile(file,JSON.stringify(invalid));
  await expect(f.manager.confirmActivation()).rejects.toThrow('身分');
  expect(JSON.parse(await readFile(file,'utf8'))).toEqual(invalid);
 }
 const outside=join(f.base,'external-journal.json');await writeFile(outside,JSON.stringify(original));
 await rm(file);await symlink(outside,file);
 await expect(f.manager.confirmActivation()).rejects.toThrow('独立档案');
 expect(JSON.parse(await readFile(outside,'utf8'))).toEqual(original);
 expect(readMaiBotDeployment(f.root)).toEqual(state);
});

test('crash after pointer switch but before live activation restores paired old state on next launch',async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal,undefined,true);
 expect(persistenceProblem(f.root)).toContain('尚未完成');
 await new MacSafeUpdate(f.paths,f.hooks).recover();
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
});
test('live activation confirmation commits durably; activation failure can explicitly rollback',async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal,undefined,true);
 await f.manager.confirmActivation();expect(persistenceProblem(f.root) ?? "").not.toContain("尚未完成");
 const state=readMaiBotDeployment(f.root);await f.manager.recover();expect(readMaiBotDeployment(f.root)).toEqual(state);
 await f.manager.rollback();expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 const g=await fixture();await g.manager.install('1.3.19',new AbortController().signal,undefined,true);await g.manager.rollback();expect(readMaiBotDeployment(g.root)).toEqual(g.before);
});

test('an interrupted initial install is GUI retryable only when a journal proves no preexisting live data',async()=>{
 const f=await fixture();await rm(deploymentFile(f.root));for(const n of ['config','data','plugins'])await rm(join(f.root,n),{recursive:true});
 expect(persistenceProblem(f.root)).toContain('部署记录缺失');
 const id='failed-first-install';await mkdir(join(f.root,'.onekey/transactions',id),{recursive:true});
 await writeFile(join(f.root,'.onekey/transactions',id,'journal.json'),JSON.stringify({schema:2,id,root:f.root,instanceId:f.paths.activeInstanceId,phase:'failed',present:[]}));
 expect(persistenceProblem(f.root)).toBeUndefined();
 await mkdir(join(f.root,'data'));await writeFile(join(f.root,'data/chat.db'),'retained-chat');
 expect(persistenceProblem(f.root)).toContain('部署记录缺失');
});

test('data-generation pairing rejects accidental program/data mixing after a lost record',async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal);
 const file=join(f.root,'data/.onekey-runtime.json');const paired=JSON.parse(await readFile(file,'utf8'));
 expect(paired.coreVersion).toBe('1.3.19');expect(paired.generation).toBe(readMaiBotDeployment(f.root)!.generation);
 await writeFile(file,JSON.stringify({...paired,generation:'different-generation'}));
 expect(persistenceProblem(f.root)).toContain('generation 不符');
});

test.skipIf(process.platform!=='darwin')('a rebooted machine cannot mistake a reused live PID for the previous update owner',async()=>{
 const f=await fixture();await writeFile(join(f.root,'.onekey/update.lock'),JSON.stringify({pid:process.pid,bootSessionId:'deliberately-previous-boot',createdAt:Date.now()-1000}));
 await f.manager.recover();
 expect((await readdir(join(f.root,'.onekey'))).some(n=>n.startsWith('update.lock.stale-'))).toBe(true);
});

test('Finder metadata in the transaction folder does not block recovery; unknown files fail closed',async()=>{
 const f=await fixture();await mkdir(join(f.root,'.onekey/transactions'),{recursive:true});
 await writeFile(join(f.root,'.onekey/transactions/.DS_Store'),'Finder metadata');
 await f.manager.recover();expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 await writeFile(join(f.root,'.onekey/transactions/unknown-entry'),'unreviewed');
 await expect(f.manager.recover()).rejects.toThrow('未经识别');
});

test('Mac source UI, reset and dependency installer expose the same official source and preserve legacy settings',async()=>{
 const f=await fixture();const paths={...f.paths,userDataRoot:f.base};const stored=join(f.base,'source-settings.json');
 const legacy=JSON.stringify({python:[{id:'tuna',label:'legacy mirror',url:'https://example.test/simple'}]});await writeFile(stored,legacy);
 const sources=new MacOfficialSources(paths);expect(sources.getSettings().python).toEqual(sources.getPythonSources());
 expect(sources.getDefaultSettings().python[0].id).toBe('pypi');
 await sources.resetSettings();await expect(sources.saveSettings({python:[{id:'tuna',label:'mirror',url:'https://example.test/simple'}]})).rejects.toThrow('官方 PyPI');
 expect(await readFile(stored,'utf8')).toBe(legacy);
});

test('API1 cannot install over an already adopted host workspace even when its deployment still says Core 1.3',async()=>{
 const f=await fixture();
 await mkdir(join(f.root,'host'));await writeFile(join(f.root,'host/config.toml'),'host-owned-setting');
 await expect(f.manager.install('1.3.19',new AbortController().signal)).rejects.toThrow('宿主工作区');
 expect(await readFile(deploymentFile(f.root),'utf8')).toBe(JSON.stringify(f.before));
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
 expect(existsSync(join(f.root,'.onekey/transactions'))).toBe(false);
});

test('API1 leaves interrupted journals and live data untouched when host state is outside its snapshot contract',async()=>{
 const f=await fixture();const id='host-workspace-interruption',dir=join(f.root,'.onekey/transactions',id);
 await mkdir(join(dir,'snapshot'),{recursive:true});
 for(const n of ['config','data','plugins'])await cp(join(f.root,n),join(dir,'snapshot',n),{recursive:true});
 const journal=JSON.stringify({schema:2,id,root:f.root,instanceId:f.paths.activeInstanceId,phase:'switching',before:f.before,present:['config','data','plugins']});
 await writeFile(join(dir,'journal.json'),journal);
 await mkdir(join(f.root,'host'));await writeFile(join(f.root,'host/registry.sqlite3'),'host-registry-sentinel');
 await writeFile(join(f.root,'data/marker'),'current-workspace-data');
 await expect(f.manager.recover()).rejects.toThrow('宿主工作区');
 expect(await readFile(join(dir,'journal.json'),'utf8')).toBe(journal);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('current-workspace-data');
 expect(await readFile(join(f.root,'host/registry.sqlite3'),'utf8')).toBe('host-registry-sentinel');
});

test('a workspace created during candidate validation blocks the later switch',async()=>{
 const f=await fixture();
 f.hooks.checkpoint=async(name)=>{if(name==='verified'){
  await mkdir(join(f.root,'host'));await writeFile(join(f.root,'host/config.toml'),'new-workspace');
 }};
 await expect(f.manager.install('1.3.19',new AbortController().signal)).rejects.toThrow('宿主工作区');
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('data-original');
 expect(await readFile(join(f.root,'host/config.toml'),'utf8')).toBe('new-workspace');
});

test.skipIf(process.platform!=='darwin')('repairing a lost deployment retains the proven active transaction and paired rollback',async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal);
 const state=readMaiBotDeployment(f.root)!;
 for(const name of ['bot_config.toml','model_config.toml'])await writeFile(join(f.root,'config',name),'test-only');
 await writeFile(join(f.root,'.onekey/environments',state.generation,'maibot-python-env.json'),JSON.stringify({version:1,createdAt:42}));
 await rm(deploymentFile(f.root));
 const execute=spyOn(PythonDependencyManager.prototype,'execute').mockImplementation(async(args)=>args.includes('-c')?['1.3.19']:[]);
 try {
  await recoverExistingEnvironment(f.paths,state.generation);
  const repaired=readMaiBotDeployment(f.root)!;
  expect(repaired.previous).toEqual({mode:'pypi',generation:f.before.generation,packageVersion:f.before.packageVersion});
  expect(repaired.updateTransaction).toBe(state.generation);
 } finally {execute.mockRestore();}
});

for(const failure of ['journal-identity','snapshot-missing','snapshot-symlink','pairing-identity'])test.skipIf(process.platform!=='darwin')(`repair refuses ${failure} instead of silently discarding a rollback chain`,async()=>{
 const f=await fixture();await f.manager.install('1.3.19',new AbortController().signal);
 const state=readMaiBotDeployment(f.root)!;
 for(const name of ['bot_config.toml','model_config.toml'])await writeFile(join(f.root,'config',name),'test-only');
 await writeFile(join(f.root,'.onekey/environments',state.generation,'maibot-python-env.json'),JSON.stringify({version:1}));
 const tx=join(f.root,'.onekey/transactions',state.generation),jf=join(tx,'journal.json');
 if(failure==='journal-identity'){const j=JSON.parse(await readFile(jf,'utf8'));j.instanceId='other-instance';await writeFile(jf,JSON.stringify(j));}
 if(failure==='snapshot-missing')await rm(join(tx,'snapshot/data'),{recursive:true});
 if(failure==='snapshot-symlink'){await rm(join(tx,'snapshot/data'),{recursive:true});await symlink(join(f.root,'data'),join(tx,'snapshot/data'));}
 if(failure==='pairing-identity'){const file=join(f.root,'data/.onekey-runtime.json'),p=JSON.parse(await readFile(file,'utf8'));p.instanceId='other-instance';await writeFile(file,JSON.stringify(p));}
 await rm(deploymentFile(f.root));
 const execute=spyOn(PythonDependencyManager.prototype,'execute').mockImplementation(async(args)=>args.includes('-c')?['1.3.19']:[]);
 try {await expect(recoverExistingEnvironment(f.paths,state.generation)).rejects.toThrow();}
 finally {execute.mockRestore();}
 expect(existsSync(deploymentFile(f.root))).toBe(false);
 expect(existsSync(join(f.root,'.onekey/recovery-backups'))).toBe(false);
 expect(await readFile(join(f.root,'data/marker'),'utf8')).toBe('candidate-migrated');
});
