import {afterEach,expect,test} from 'bun:test';
import {mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {inspectManagedWorkspace,macSnapshotNames,readManagedWorkspaceFromCopy} from '../../src/main/services/macos-workspace-layout';
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const id='a'.repeat(32),other='b'.repeat(32);
const bot=(bot_id=id,directory='.',owned=false)=>({bot_id,name:'TEST',directory,owned,initialization:'initialized',desired_state:'running'});
async function fixture(){const root=await mkdtemp(join(tmpdir(),'onekey-host-layout-'));roots.push(root);for(const n of ['config','data','plugins','host','bots'])await mkdir(join(root,n));return root;}
test('snapshot format explicitly includes host and all managed bots; unknown formats cannot be enabled by a version string',()=>{
 expect(macSnapshotNames('1.3.19')).toEqual(['config','data','plugins']);
 expect(macSnapshotNames('1.4.3')).toEqual(['config','data','plugins','host','bots']);
 for(const v of ['1.5.0','2.0.0','1.4.3.dev1','not-a-version'])expect(()=>macSnapshotNames(v)).toThrow();
});
test('an adopted root and an owned nested Bot are both completely covered by the workspace snapshot',async()=>{
 const root=await fixture();await mkdir(join(root,'bots',other));
 const plan=await inspectManagedWorkspace(root,1,[bot(),bot(other,'bots/'+other,true)]);
 expect(plan.map(b=>b.root)).toEqual([root,join(root,'bots',other)]);
 expect(plan.map(b=>b.desiredState)).toEqual(['running','running']);
});
test('external or nonstandard bot paths are rejected before filesystem access',async()=>{
 const root=await fixture();
 for(const directory of ['/definitely-not-owned/NAS/bot','../../elsewhere','other-local-bot'])await expect(inspectManagedWorkspace(root,1,[bot(id,directory)])).rejects.toThrow('目录');
});
test('symlinks and non-owned nested bots cannot pull independent data into a transaction',async()=>{
 const root=await fixture(),outside=await fixture();await symlink(outside,join(root,'bots',other));
 await expect(inspectManagedWorkspace(root,1,[bot(other,'bots/'+other,true)])).rejects.toThrow('符号链接');
 await rm(join(root,'bots',other));await mkdir(join(root,'bots',other));
 await expect(inspectManagedWorkspace(root,1,[bot(other,'bots/'+other,false)])).rejects.toThrow('不归');
});
test('future registry schema, duplicate identities and unfinished bots fail closed',async()=>{
 const root=await fixture();
 await expect(inspectManagedWorkspace(root,2,[bot()])).rejects.toThrow('注册表');
 await expect(inspectManagedWorkspace(root,1,[bot(),bot()])).rejects.toThrow('重复');
 await expect(inspectManagedWorkspace(root,1,[{...bot(),initialization:'failed'}])).rejects.toThrow('初始化');
});
test('registry probing refuses a live root or preserved snapshot before invoking Python',async()=>{
 const root=await fixture();
 await expect(readManagedWorkspaceFromCopy(root,'/must-not-run')).rejects.toThrow('事务资料副本');
 const path=join(root,'.onekey/transactions/test/snapshot');await mkdir(path,{recursive:true});
 await expect(readManagedWorkspaceFromCopy(path,'/must-not-run')).rejects.toThrow('事务资料副本');
});
test('registry sidecar and candidate symlinks are refused before invoking Python',async()=>{
 const root=await fixture(),candidate=join(root,'.onekey/transactions/test/candidate');
 await mkdir(join(candidate,'host'),{recursive:true});await writeFile(join(candidate,'host/registry.sqlite3'),'TEST');
 await symlink('/must-not-read',join(candidate,'host/registry.sqlite3-wal'));
 await expect(readManagedWorkspaceFromCopy(candidate,'/must-not-run')).rejects.toThrow('WAL');
 await rm(candidate,{recursive:true});await symlink(root,candidate);
 await expect(readManagedWorkspaceFromCopy(candidate,'/must-not-run')).rejects.toThrow('重定向');
 await expect(inspectManagedWorkspace(candidate,1,[bot()])).rejects.toThrow('独立资料夹');
});
