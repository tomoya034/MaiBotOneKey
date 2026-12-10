import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MacSafeUpdate, type MacUpdateHooks } from "../../src/main/services/macos-safe-update";
import { deploymentFile, readMaiBotDeployment, type MaiBotWorkspace } from "../../src/main/services/maibot-deployment-state";
import { inventoryMacState } from "../../src/main/services/macos-update-snapshot";
import { SINGLE_BOT_STATE, WORKSPACE_STATE } from "../../src/main/services/macos-workspace-layout";
import { InitManager } from "../../src/main/services/init-manager";
import type { RuntimePaths } from "../../src/shared/contracts";
import dashboardWheels from "../../resources/macos/dashboard/sanitized-wheels.json";
const native=process.platform==="darwin"?test:test.skip, roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

/** Real signed policy/native file leases, synthetic wheels and Core doubles.
 * These verify the existing transaction engine, never count as real Core/GUI.
 */
async function fixture(){
 const base=await mkdtemp(join(tmpdir(),'onekey-workspace-tx-'));roots.push(base);
 const root=join(base,'Core'),assets=join(base,'macos-update'),runtime=join(base,'runtime');await mkdir(assets);await mkdir(runtime);
 for(const name of SINGLE_BOT_STATE){await mkdir(join(root,name),{recursive:true});await writeFile(join(root,name,'retained'),name+'-old19');}
 const paths={maibotRoot:root,runtimeRoot:runtime,userDataRoot:join(base,'profile'),activeInstanceId:'TEST-only',instanceRegistryRoot:join(base,'launcher'),logsRoot:join(base,'logs')} as RuntimePaths;
 await mkdir(paths.userDataRoot);
 const before={schema:1,mode:'pypi',generation:'old19',packageVersion:'1.3.19',dashboardVersion:'1.9.13+onekey.alpha5',managerApi:1,sourceUrl:'https://pypi.org/simple',installedAt:42};
 await writeFile(deploymentFile(root),JSON.stringify(before));
 await mkdir(join(root,'.onekey/environments/old19/bin'),{recursive:true});await writeFile(join(root,'.onekey/environments/old19/maibot-python-env.json'),'{"version":1}');await writeFile(join(root,'.onekey/environments/old19/bin/python3'),'synthetic interpreter marker');
 const noticeResources=join(root,'.onekey/environments/old19/lib/python3.13/site-packages/src/_resources');await mkdir(noticeResources,{recursive:true});
 for(const name of ['EULA.md','PRIVACY.md'])await writeFile(join(noticeResources,name),'SYNTHETIC UNCHANGED NOTICE');
 await writeFile(join(root,'data/.onekey-runtime.json'),JSON.stringify({schema:1,generation:'old19',coreVersion:'1.3.19',dashboardVersion:before.dashboardVersion,managerApi:1,instanceId:paths.activeInstanceId}));
 const bytes=Buffer.from('SYNTHETIC PACKAGE; NO CORE IN THIS TEST'),digest=createHash('sha256').update(bytes).digest('hex'),keys=generateKeyPairSync('ed25519');
 await writeFile(join(assets,'policy-trust.json'),JSON.stringify({schema:1,policyId:'unit-test',authority:'unit-test-only',threshold:1,keys:{test:keys.publicKey.export({type:'spki',format:'pem'})},feed:null}));
 const now=Date.now(),policy={schema:2,policyId:'unit-test',authority:'unit-test-only',serial:1,managerApi:2,issuedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+86400000).toISOString(),targets:{'1.4.3':{coreSha256:digest,dashboard:'1.10.3',dashboardSha256:digest,pythonMinor:'3.13',channel:'stable',runtimeLayout:'host-bots-v1',sdkVersion:'2.22.1',approval:'isolated-test',testInstances:[{id:paths.activeInstanceId,root}],from:['1.3.19','1.4.3'],replacesPrivatePatch:{versions:[before.dashboardVersion],evidenceUrl:'https://example.test/SYNTHETIC-UNIT-REVIEW'}}},patch:{commit:'a'.repeat(40)}};
 const payload=Buffer.from(JSON.stringify(policy));await writeFile(join(assets,'compatibility.json'),JSON.stringify({schema:1,targets:{},patch:{}}));
 const counters={installs:0,checks:0,migrations:0,dashboardsAtResolution: [] as string[]};
 let dashboardVersion = "1.10.3";
 const workspace:MaiBotWorkspace={schema:1,kind:'host-bots-v1',hostApi:1,sdkVersion:'2.22.1',bots:[{id:'a'.repeat(32),directory:'.',desiredState:'running'}]};
 const hooks:MacUpdateHooks={freeBytes:async()=>50*1024**3,fetch:(async(url:any)=>{
  const dash=String(url).includes('maibot-dashboard'),filename=dash?'maibot_dashboard-1.10.3-py3-none-any.whl':'maibot-1.4.3-py3-none-any.whl';
  return String(url).endsWith('/json')?Response.json({urls:[{filename,url:'https://files.pythonhosted.org/'+filename,yanked:false,digests:{sha256:digest}}]}):new Response(bytes);
 }) as typeof fetch,python:p=>({getPythonPath:()=>'/usr/bin/python3',getPythonEnvRoot:()=>p.pythonEnvRoot,
  async ensurePythonEnvironment(){await mkdir(join(p.pythonEnvRoot,'bin'),{recursive:true});await writeFile(join(p.pythonEnvRoot,'maibot-python-env.json'),'{"version":1}');await writeFile(join(p.pythonEnvRoot,'bin/python3'),'synthetic interpreter marker');const docs=join(p.pythonEnvRoot,'lib/python3.13/site-packages/src/_resources');await mkdir(docs,{recursive:true});for(const name of ['EULA.md','PRIVACY.md'])await writeFile(join(docs,name),'SYNTHETIC UNCHANGED NOTICE');},
  async installMaiBot(_v:string,requirements:string[]){counters.installs++;counters.dashboardsAtResolution.push(dashboardVersion);expect(await readFile(requirements.find(name=>name.endsWith('workspace-sdk.txt'))!,'utf8')).toBe('maibot-plugin-sdk==2.22.1\n');return {sourceUrl:'https://pypi.org/simple'};},
  async execute(args:string[]){
   const wheel = dashboardWheels["1.10.3"];
   if (args.includes("--no-deps") && args.at(-1)?.endsWith(wheel.filename)) dashboardVersion = wheel.version;
   return args.includes("-c") && args.some(s=>s.includes("print(version('maibot-dashboard'))")) ? [dashboardVersion] : [];
  }
 }) as any,checkWorkspace:async()=>{counters.checks++;},verifyWorkspace:async p=>{
  counters.migrations++;for(const name of ['host','bots'])await mkdir(join(p.maibotRoot,name));
  await writeFile(join(p.maibotRoot,'host/config.toml'),'[webui]\nhosts=["127.0.0.1"]\nport=18743\n');await writeFile(join(p.maibotRoot,'host/webui.json'),'{"access_token":"SYNTHETIC-ONLY"}');await writeFile(join(p.maibotRoot,'host/registry.sqlite3'),'SQLite format 3\0');await writeFile(join(p.maibotRoot,'host/run.lock'),'0');
  await writeFile(join(p.maibotRoot,'data/retained'),'new-schema48-synthetic');await rm(join(p.maibotRoot,'data/.onekey-runtime.json'));
  return workspace;
 }};
 const manager=new MacSafeUpdate(paths,hooks);const envelope=Buffer.from(JSON.stringify({payload:payload.toString('base64'),signatures:[{keyId:'test',signature:sign(null,payload,keys.privateKey).toString('base64')}]}));
 // Explicit synthetic GUI actor: read the displayed state and invoke the SAME
 // digest-bound API. The real installer gate is never replaced or skipped.
 const actualInstall=manager.install.bind(manager),init=new InitManager(paths,"darwin");
 manager.install=(version,signal,progress,defer)=>{
  const actor=new AbortController();
  return actualInstall(version,AbortSignal.any([signal,actor.signal]),p=>{
   progress?.(p);
   if(p.requiresNoticeReview)void init.getAgreementState().then(s=>init.dismissAgreements(s.candidateNoticeDigest)).catch(error=>actor.abort(error));
  },defer);
 };
 const {MacCompatibilityPolicy}=await import('../../src/main/services/macos-compatibility-policy');await new MacCompatibilityPolicy(paths).accept(envelope);
 const original=await inventoryMacState(root,SINGLE_BOT_STATE);
 return {base,root,paths,before,manager,hooks,counters,original,workspace};
}

native('existing manager performs a schema3 provisional switch, same-version no-op and complete paired return to19',async()=>{
 const f=await fixture();const result=await f.manager.install('1.4.3',new AbortController().signal);
 expect(result.after).toBe('1.4.3');const state=readMaiBotDeployment(f.root)!;expect(state.managerApi).toBe(2);expect(state.workspace).toEqual(f.workspace);
 const tx=join(f.root,'.onekey/transactions',state.generation),file=join(tx,'journal.json');let j=JSON.parse(await readFile(file,'utf8'));
 expect(j.schema).toBe(3);expect(j.phase).toBe('activating');expect(j.present).toEqual([...SINGLE_BOT_STATE]);expect(j.workspaceBots).toEqual(f.workspace.bots);
 await f.manager.confirmActivation();expect(JSON.parse(await readFile(file,'utf8')).phase).toBe('active');
 expect((await f.manager.install('1.4.3',new AbortController().signal)).changed).toBe(false);expect(f.counters.installs).toBe(1);expect(f.counters.migrations).toBe(1);
 expect((await readdir(join(f.root,'.onekey/environments'))).length).toBe(2);expect((await readdir(join(f.root,'.onekey/transactions'))).length).toBe(1);
 await writeFile(join(f.root,'data/new-message'),'new data must survive separately');await f.manager.rollback();
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);expect(await inventoryMacState(f.root,WORKSPACE_STATE)).toEqual(f.original);
 const interrupted=(await readdir(tx)).find(name=>name.startsWith('data-interrupted-'))!;expect(await readFile(join(tx,interrupted,'new-message'),'utf8')).toBe('new data must survive separately');
});

native("bundled clean Dashboard is installed before the dependency resolver and preserves the legacy rollback", async () => {
 const f = await fixture();
 const policy = JSON.parse(await readFile("resources/macos/compatibility.json", "utf8"));
 const wheel = dashboardWheels["1.10.3"];
 const assets = join(f.base, "macos-update");
 policy.targets["1.4.3"].coreSha256 = createHash("sha256").update("SYNTHETIC PACKAGE; NO CORE IN THIS TEST").digest("hex");
 await writeFile(join(assets, "compatibility.json"), JSON.stringify(policy));
 await mkdir(join(assets, "dashboard"));
 await copyFile(join("resources/macos/dashboard", wheel.filename), join(assets, "dashboard", wheel.filename));
 const previous = f.hooks.fetch!;
 f.hooks.fetch = (async (url, init) => {
   expect(String(url)).not.toContain("maibot-dashboard");
   return previous(url, init);
 }) as typeof fetch;
 await f.manager.install("1.4.3", new AbortController().signal);
 await f.manager.confirmActivation();
 expect(readMaiBotDeployment(f.root)?.dashboardVersion).toBe(wheel.version);
 expect(f.counters.dashboardsAtResolution).toEqual([wheel.version]);
 const pair = JSON.parse(await readFile(join(f.root, "host/.onekey-runtime.json"), "utf8"));
 expect(pair.dashboardVersion).toBe(wheel.version);
 expect((await f.manager.install("1.4.3", new AbortController().signal)).changed).toBe(false);
 await f.manager.rollback();
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);
 expect(await inventoryMacState(f.root, WORKSPACE_STATE)).toEqual(f.original);
});
for(const phase of ['snapshot','verified','swapped-config','swapped-data','swapped-plugins','swapped-host','swapped-bots','record-saved'])native(`workspace transaction failure at ${phase} retains or restores exact old19 data and code`,async()=>{
 const f=await fixture();f.hooks.checkpoint=name=>{if(name===phase)throw Error('SYNTHETIC fault '+phase);};
 await expect(f.manager.install('1.4.3',new AbortController().signal)).rejects.toThrow('SYNTHETIC fault');
 expect(readMaiBotDeployment(f.root)).toEqual(f.before);expect(await inventoryMacState(f.root,WORKSPACE_STATE)).toEqual(f.original);
});
native('a missing required snapshot tree leaves the current14 pair and journal untouched',async()=>{
 const f=await fixture();await f.manager.install('1.4.3',new AbortController().signal);await f.manager.confirmActivation();
 const state=readMaiBotDeployment(f.root)!,tx=join(f.root,'.onekey/transactions',state.generation);await rm(join(tx,'snapshot/plugins'),{recursive:true});
 const original=await inventoryMacState(f.root,WORKSPACE_STATE),journal=await readFile(join(tx,'journal.json'),'utf8');
 await expect(f.manager.rollback()).rejects.toThrow('不完整');expect(readMaiBotDeployment(f.root)).toEqual(state);expect(await inventoryMacState(f.root,WORKSPACE_STATE)).toEqual(original);expect(await readFile(join(tx,'journal.json'),'utf8')).toBe(journal);
});
native('interrupted restoration stays recovering and a new engine completes from the original three-tree snapshot',async()=>{
 const f=await fixture();await f.manager.install('1.4.3',new AbortController().signal);await f.manager.confirmActivation();
 const id=readMaiBotDeployment(f.root)!.generation;f.hooks.checkpoint=name=>{if(name==='restored-data')throw Error('SYNTHETIC restoration I/O failure');};
 await expect(f.manager.rollback()).rejects.toThrow('restoration I/O');expect(JSON.parse(await readFile(join(f.root,'.onekey/transactions',id,'journal.json'),'utf8')).phase).toBe('recovering');
 delete f.hooks.checkpoint;await new MacSafeUpdate(f.paths,f.hooks).recover();expect(readMaiBotDeployment(f.root)).toEqual(f.before);expect(await inventoryMacState(f.root,WORKSPACE_STATE)).toEqual(f.original);
});

native('same-version validation rejects a policy schema mismatch without rewriting the healthy pair', async () => {
 const f=await fixture();
 await f.manager.install('1.4.3',new AbortController().signal);
 await f.manager.confirmActivation();
 const state=readMaiBotDeployment(f.root)!;
 const tx=join(f.root,'.onekey/transactions',state.generation);
 const wheel=await readFile(join(tx,'maibot-1.4.3-py3-none-any.whl'));
 const policy=JSON.parse(await readFile(join(import.meta.dir,'../../resources/macos/compatibility.json'),'utf8'));
 policy.targets['1.4.3'].coreSha256=createHash('sha256').update(wheel).digest('hex');
 policy.targets['1.4.3'].dataSchema=63;
 await writeFile(join(f.base,'macos-update/compatibility.json'),JSON.stringify(policy));
 const pair=await readFile(join(f.root,'host/.onekey-runtime.json'));
 const original=await inventoryMacState(f.root,WORKSPACE_STATE);
 await expect(f.manager.install('1.4.3',new AbortController().signal)).rejects.toThrow('资料版本');
 expect(readMaiBotDeployment(f.root)).toEqual(state);
 expect(await readFile(join(f.root,'host/.onekey-runtime.json'))).toEqual(pair);
 expect(await inventoryMacState(f.root,WORKSPACE_STATE)).toEqual(original);
 expect(f.counters.installs).toBe(1);
});
