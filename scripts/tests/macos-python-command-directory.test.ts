import {afterEach,expect,test} from 'bun:test';
import {mkdtemp,mkdir,readdir,readFile,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PythonDependencyManager} from '../../src/main/services/python-dependency-manager';
import type {RuntimePaths} from '../../src/shared/contracts';
const roots:string[]=[];afterEach(async()=>{for(const r of roots.splice(0))await rm(r,{recursive:true,force:true});});
async function fixture(){const root=await realpath(await mkdtemp(join(tmpdir(),'onekey-python-cwd-')));roots.push(root);const app=join(root,'TEST.app'),install=join(app,'Contents/MacOS'),core=join(root,'TEST-Core'),profile=join(root,'TEST-profile');await mkdir(install,{recursive:true});await mkdir(profile);return{install,core,profile,paths:{appBundleRoot:app,installRoot:install,maibotRoot:core,userDataRoot:profile} as RuntimePaths};}
const native=process.platform==='darwin'?test:test.skip;
native('real Python import-time relative logs stay in the instance and never enter the sealed App',async()=>{
 const f=await fixture();await mkdir(f.core);const p=new PythonDependencyManager(f.paths);p.getPythonPath=()=>'/usr/bin/python3';
 const result=await p.execute(['-I','-c','import os,json,pathlib;pathlib.Path("logs").mkdir();pathlib.Path("logs/import.log").write_text("synthetic import log");print(json.dumps([os.getcwd(),os.environ["MAIBOT_INSTANCE_DIR"]]))']);
 expect(JSON.parse(result.join('\n'))).toEqual([f.core,f.core]);expect(await readdir(f.install)).toEqual([]);expect(await readFile(join(f.core,'logs/import.log'),'utf8')).toBe('synthetic import log');
});
native('pre-install probes use the external profile until the instance exists',async()=>{
 const f=await fixture(),p=new PythonDependencyManager(f.paths);p.getPythonPath=()=>'/usr/bin/python3';const result=await p.execute(['-I','-c','import os;print(os.getcwd())']);expect(result.join('\n')).toBe(f.profile);expect(await readdir(f.install)).toEqual([]);
});
native('an instance inside the App is rejected before a Python command can write anything',async()=>{
 const f=await fixture();f.paths.maibotRoot=f.install;const p=new PythonDependencyManager(f.paths);p.getPythonPath=()=>'/usr/bin/python3';await expect(p.execute(['-I','-c','raise RuntimeError("must not run")'])).rejects.toThrow('outside the app bundle');expect(await readdir(f.install)).toEqual([]);
});
