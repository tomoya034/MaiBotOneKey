import {afterEach,expect,test} from 'bun:test';
import {mkdtemp,mkdir,rm,writeFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {macManagedLayoutProblem,readMacHostEndpoint} from '../../src/main/services/macos-runtime-layout';
import {parseMaiBotWorkspace} from '../../src/main/services/maibot-deployment-state';
import type {MaiBotDeployment} from '../../src/main/services/maibot-deployment-state';
const roots:string[]=[];
afterEach(async()=>{for(const r of roots.splice(0))await rm(r,{recursive:true,force:true});});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'onekey-layout-'));roots.push(root);await mkdir(join(root,'host'));
 const workspace={schema:1,kind:'host-bots-v1',hostApi:1,sdkVersion:'2.22.1',bots:[{id:'a'.repeat(32),directory:'.',desiredState:'running'}]} as const;
 const state={schema:1,mode:'pypi',generation:'candidate14',packageVersion:'1.4.3',dashboardVersion:'1.10.3',managerApi:2,installedAt:1,workspace} as unknown as MaiBotDeployment;
 const pair={schema:1,generation:state.generation,coreVersion:state.packageVersion,dashboardVersion:state.dashboardVersion,managerApi:2,workspace};
 for(const [name,data] of Object.entries({'config.toml':'[webui]\nenabled=true\nhosts=["127.0.0.1"]\nport=18743\n','webui.json':'{}','registry.sqlite3':'SQLite format 3\0'}))await writeFile(join(root,'host',name),data);
 await writeFile(join(root,'host/.onekey-runtime.json'),JSON.stringify(pair));return{root,state,pair};
}
test('workspace capability requires matching generation, SDK and independently held registry',async()=>{
 const f=await fixture();expect(macManagedLayoutProblem(f.root,f.state)).toBeUndefined();
 await writeFile(join(f.root,'host/.onekey-runtime.json'),JSON.stringify({...f.pair,generation:'other'}));expect(macManagedLayoutProblem(f.root,f.state)).toContain('不配对');
 await writeFile(join(f.root,'host/.onekey-runtime.json'),JSON.stringify({...f.pair,workspace:{...f.pair.workspace,sdkVersion:'2.23.0'}}));expect(macManagedLayoutProblem(f.root,f.state)).toContain('不配对');
 await writeFile(join(f.root,'host/.onekey-runtime.json'),JSON.stringify(f.pair));await rm(join(f.root,'host/registry.sqlite3'));await symlink('/nonexistent-foreign-project',join(f.root,'host/registry.sqlite3'));expect(macManagedLayoutProblem(f.root,f.state)).toContain('外部链接');
});
test('a version string alone cannot adopt Host files and a moved-root marker always blocks start',async()=>{
 const f=await fixture();expect(macManagedLayoutProblem(f.root,{...f.state,managerApi:1,workspace:undefined})).toBeDefined();
 await symlink('/nonexistent-old-workspace',join(f.root,'MOVED_TO_WORKSPACE.txt'));expect(macManagedLayoutProblem(f.root,f.state)).toContain('已移往');
});
test('Host endpoint follows actual config and refuses external-only or malformed listeners',async()=>{
 const f=await fixture();expect(readMacHostEndpoint(f.root).url).toBe('http://127.0.0.1:18743');
 await writeFile(join(f.root,'host/config.toml'),'[webui]\nhosts=["192.0.2.1"]\nport=18743');expect(()=>readMacHostEndpoint(f.root)).toThrow('本机');
 await writeFile(join(f.root,'host/config.toml'),'[webui]\nhosts=["::1"]\nport=0');expect(()=>readMacHostEndpoint(f.root)).toThrow('无效');
});


test("workspace schema declaration preserves old records and binds the data pair", async () => {
 const f=await fixture();
 expect(parseMaiBotWorkspace(f.state.workspace).dataSchema).toBeUndefined();
 for (const invalid of [0, -1, 1.5, "63", Number.MAX_SAFE_INTEGER, null]) {
  expect(() => parseMaiBotWorkspace({...f.state.workspace, dataSchema:invalid})).toThrow("资料版本");
 }
 const state={...f.state, workspace:{...f.state.workspace!,dataSchema:63}};
 expect(macManagedLayoutProblem(f.root,state)).toContain("不配对");
 await writeFile(join(f.root,'host/.onekey-runtime.json'),JSON.stringify({...f.pair,workspace:state.workspace}));
 expect(macManagedLayoutProblem(f.root,state)).toBeUndefined();
 expect(macManagedLayoutProblem(f.root,f.state)).toContain("不配对");
});
