import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertMacUpdatePath, MacCompatibilityPolicy } from "../../src/main/services/macos-compatibility-policy";
import type { RuntimePaths } from "../../src/shared/contracts";
const roots:string[]=[];
const now=Date.parse('2026-11-07T08:00:00Z');
afterEach(async()=>{for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});});
async function fixture(){
 const base=await mkdtemp(join(tmpdir(),'onekey-policy-'));roots.push(base);
 const assets=join(base,'macos-update');await mkdir(assets);await mkdir(join(base,'runtime'));
 const pair=generateKeyPairSync('ed25519');const pub=pair.publicKey.export({type:'spki',format:'pem'}).toString();
 await writeFile(join(assets,'policy-trust.json'),JSON.stringify({schema:1,policyId:'test',authority:'test-only',threshold:1,keys:{release:pub},feed:null}));
 await writeFile(join(assets,'compatibility.json'),JSON.stringify({schema:1,targets:{'1.3.19':{}},patch:{}}));
 const policy={schema:2,policyId:'test',authority:'test-only',serial:1,managerApi:1,issuedAt:'2026-11-07T00:00:00Z',expiresAt:'2026-12-07T00:00:00Z',targets:{'1.3.19':{coreSha256:'a'.repeat(64),dashboard:'1.9.13',dashboardSha256:'b'.repeat(64),pythonMinor:'3.13',channel:'stable',from:['fresh','1.3.18']}},patch:{}};
 const encode=(p:any,key=pair.privateKey)=>{const bytes=Buffer.from(JSON.stringify(p));return Buffer.from(JSON.stringify({payload:bytes.toString('base64'),signatures:[{keyId:'release',signature:sign(null,bytes,key).toString('base64')}]}));};
 const paths={runtimeRoot:join(base,'runtime'),instanceRegistryRoot:join(base,'registry'),maibotRoot:join(base,'Core')} as RuntimePaths;
 const client=new MacCompatibilityPolicy(paths,{now:()=>now});return {base,assets,paths,client,policy,encode};
}
test('a valid signature cannot authorize the unsupported Core1.4 workspace layout under manager API1', async () => {
 const f=await fixture();
 const policy={...f.policy,targets:{'1.4.3':{...f.policy.targets['1.3.19'],dashboard:'1.10.3'}}};
 await expect(f.client.accept(f.encode(policy))).rejects.toThrow('管理器');
 expect((await f.client.load()).status.source).toBe('bundled');
});
test('bundled policy targets cannot bypass the manager API1 data-layout boundary', async () => {
 const f=await fixture();
 const policy:any={schema:1,targets:{'1.4.3':{...f.policy.targets['1.3.19'],dashboard:'1.10.3'}},patch:{}};
 expect(()=>assertMacUpdatePath(policy,'1.4.3')).toThrow('管理器');
});
test('signed API2 isolated target is accepted only for its exact instance/root and keeps API1 policies readable',async()=>{
 const f=await fixture();f.paths.activeInstanceId='TEST-policy-instance';
 const target={...f.policy.targets['1.3.19'],dashboard:'1.10.3',from:['1.3.19'],runtimeLayout:'host-bots-v1',sdkVersion:'2.22.1',approval:'isolated-test',testInstances:[{id:f.paths.activeInstanceId,root:f.paths.maibotRoot}]};
 const p={...f.policy,managerApi:2,targets:{'1.4.3':target}};
 expect((await f.client.accept(f.encode(p))).serial).toBe(1);
 expect(assertMacUpdatePath(p as any,'1.4.3',{packageVersion:'1.3.19'},f.paths).dashboard).toBe('1.10.3');
 for(const identity of [{...f.paths,activeInstanceId:'MAIN'},{...f.paths,maibotRoot:join(f.base,'MainCore')}]) {
  expect(()=>assertMacUpdatePath(p as any,'1.4.3',{packageVersion:'1.3.19'},identity)).toThrow('TEST');
  await expect(new MacCompatibilityPolicy(identity,{now:()=>now}).accept(f.encode(p))).rejects.toThrow('不符');
 }
 expect((await f.client.load()).policy.managerApi).toBe(2);
});
test('valid API2 signature cannot omit runtime capability, SDK review, scope or authorize a future format',async()=>{
 const f=await fixture();f.paths.activeInstanceId='TEST';
 const target:any={...f.policy.targets['1.3.19'],dashboard:'1.10.3',from:['1.3.19'],runtimeLayout:'host-bots-v1',sdkVersion:'2.22.1',approval:'isolated-test',testInstances:[{id:'TEST',root:f.paths.maibotRoot}]};
 for(const patch of [{runtimeLayout:undefined},{sdkVersion:undefined},{approval:undefined},{testInstances:[]},{testInstances:[{id:'MAIN',root:f.paths.maibotRoot}]}])await expect(f.client.accept(f.encode({...f.policy,managerApi:2,targets:{'1.4.3':{...target,...patch}}}))).rejects.toThrow();
 await expect(f.client.accept(f.encode({...f.policy,managerApi:2,targets:{'1.5.0':target}}))).rejects.toThrow('资料格式');
 expect((await f.client.load()).status.source).toBe('bundled');
});
test('real Ed25519 signed policy persists separately from the App and loads without network',async()=>{
 const f=await fixture();expect((await f.client.load()).status.source).toBe('bundled');
 const status=await f.client.accept(f.encode(f.policy));expect(status.serial).toBe(1);
 const next=new MacCompatibilityPolicy(f.paths,{now:()=>now});expect((await next.load()).status.digest).toBe(status.digest);
 expect((await readFile(join(f.assets,'compatibility.json'),'utf8'))).toContain('"schema":1');
});
for(const mode of ['tamper','unknown-key','unsigned','expired','future','ttl','api','development','python','hash','authority','migration'])test(`signed policy rejects ${mode} without advancing accepted state`,async()=>{
 const f=await fixture();await f.client.accept(f.encode(f.policy));const original=await readFile(join(f.base,'registry/compatibility-policy/accepted.json'),'utf8');
 const p=structuredClone(f.policy);p.serial=2;let bytes:Buffer;
 if(mode==='expired')p.expiresAt='2026-11-06T00:00:00Z';
 if(mode==='future')p.issuedAt='2026-11-08T00:00:00Z';
 if(mode==='ttl')p.expiresAt='2028-01-01T00:00:00Z';
 if(mode==='api')p.managerApi=3;
 if(mode==='development')p.targets['1.3.19'].channel='dev';
 if(mode==='python')p.targets['1.3.19'].pythonMinor='3.14';
 if(mode==='hash')p.targets['1.3.19'].dashboardSha256='invalid';
 if(mode==='authority')p.authority='untrusted';
 if(mode==='migration')p.targets['1.3.19'].from=['anything'];
 bytes=f.encode(p,mode==='unknown-key'?generateKeyPairSync('ed25519').privateKey:undefined);
 if(mode==='tamper'){const e=JSON.parse(bytes.toString());e.payload=Buffer.from(JSON.stringify({...p,serial:99})).toString('base64');bytes=Buffer.from(JSON.stringify(e));}
 if(mode==='unsigned'){const e=JSON.parse(bytes.toString());e.signatures=[];bytes=Buffer.from(JSON.stringify(e));}
 await expect(f.client.accept(bytes)).rejects.toThrow();expect(await readFile(join(f.base,'registry/compatibility-policy/accepted.json'),'utf8')).toBe(original);
});
test('rollback, equivocation, cached payload tampering and clock rollback fail closed',async()=>{
 const f=await fixture();await f.client.accept(f.encode({...f.policy,serial:2}));
 await expect(f.client.accept(f.encode(f.policy))).rejects.toThrow('回退');
 await expect(f.client.accept(f.encode({...f.policy,serial:2,expiresAt:'2026-12-08T00:00:00Z'}))).rejects.toThrow('回退');
 await expect(new MacCompatibilityPolicy(f.paths,{now:()=>now-600000}).load()).rejects.toThrow('时间');
 const file=join(f.base,'registry/compatibility-policy/accepted.json');const stored=JSON.parse(await readFile(file,'utf8'));stored.digest=createHash('sha256').update('fake').digest('hex');await writeFile(file,JSON.stringify(stored));
 await expect(f.client.load()).rejects.toThrow('不符');
});
test('online transport is pinned HTTPS, rejects errors and oversize; no disabled-feed success claim',async()=>{
 const f=await fixture();await expect(f.client.refresh()).rejects.toThrow('尚未配置');
 const path=join(f.assets,'policy-trust.json'),trust=JSON.parse(await readFile(path,'utf8'));
 trust.feed='http://untrusted/policy';await writeFile(path,JSON.stringify(trust));
 await expect(f.client.refresh()).rejects.toThrow('HTTPS');
 trust.feed='https://example.test/compatibility.json';await writeFile(path,JSON.stringify(trust));
 const failed=new MacCompatibilityPolicy(f.paths,{now:()=>now,fetch:(async()=>new Response('failed',{status:503})) as typeof fetch});
 await expect(failed.refresh()).rejects.toThrow('503');
 const success=new MacCompatibilityPolicy(f.paths,{now:()=>now,fetch:(async(_url,options)=>{expect(options?.redirect).toBe('error');return new Response(f.encode(f.policy));}) as typeof fetch});
 expect((await success.refresh()).serial).toBe(1);
 await expect(f.client.accept(Buffer.alloc(1024*1024+1))).rejects.toThrow('1 MiB');
});

test('private Dashboard retirement requires explicit signed equivalence evidence; downgrade and unreviewed skips stay blocked',async()=>{
 const {assertMacUpdatePath}=await import('../../src/main/services/macos-compatibility-policy');
 const f=await fixture();
 const policy:any={...f.policy,targets:{'1.3.20':{...f.policy.targets['1.3.19'],dashboard:'1.9.14',from:['1.3.19']}}};
 const before={packageVersion:'1.3.19',dashboardVersion:'1.9.13+onekey.alpha5'};
 expect(()=>assertMacUpdatePath(policy,'1.3.20',before)).toThrow('等价修复');
 policy.targets['1.3.20'].replacesPrivatePatch={versions:[before.dashboardVersion],evidenceUrl:'https://example.test/review'};
 await f.client.accept(f.encode(policy));expect(assertMacUpdatePath(policy,'1.3.20',before).dashboard).toBe('1.9.14');
 expect(()=>assertMacUpdatePath(policy,'1.3.20',{packageVersion:'1.3.17'})).toThrow('迁移');
 const down:any={...f.policy,targets:{'1.3.18':{...f.policy.targets['1.3.19'],from:['1.3.19']}}};
 expect(()=>assertMacUpdatePath(down,'1.3.18',before)).toThrow('降级');
 policy.targets['1.3.20'].dashboard='1.9.13';await expect(f.client.accept(f.encode({...policy,serial:2}))).rejects.toThrow('审查证据');
});

test('observing an accepted policy advances its clock floor without changing the signed policy',async()=>{
 const f=await fixture();const accepted=await f.client.accept(f.encode(f.policy));
 const later=now+24*60*60*1000;
 const reopened=new MacCompatibilityPolicy(f.paths,{now:()=>later});
 expect((await reopened.load()).status.digest).toBe(accepted.digest);
 const stored=JSON.parse(await readFile(join(f.base,'registry/compatibility-policy/accepted.json'),'utf8'));
 expect(stored.lastSeen).toBe(later);
 expect(stored.serial).toBe(1);
 const rolledBack=new MacCompatibilityPolicy(f.paths,{now:()=>now+60*60*1000});
 await expect(rolledBack.load()).rejects.toThrow('时间回退');
});

test('concurrent cache observation and policy acceptance cannot restore an older serial',async()=>{
 const f=await fixture();await f.client.accept(f.encode(f.policy));
 const later=now+24*60*60*1000;
 const observer=new MacCompatibilityPolicy(f.paths,{now:()=>later});
 const publisher=new MacCompatibilityPolicy(f.paths,{now:()=>later});
 await Promise.all([observer.load(),publisher.accept(f.encode({...f.policy,serial:2}))]);
 const stored=JSON.parse(await readFile(join(f.base,'registry/compatibility-policy/accepted.json'),'utf8'));
 expect(stored.serial).toBe(2);expect(stored.lastSeen).toBe(later);
 expect((await observer.load()).status.serial).toBe(2);
});
