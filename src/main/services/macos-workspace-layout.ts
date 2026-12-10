import {lstat,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

export const SINGLE_BOT_STATE = ['config','data','plugins'] as const;
export const WORKSPACE_STATE = [...SINGLE_BOT_STATE,'host','bots'] as const;
export type MacSnapshotName = typeof WORKSPACE_STATE[number];
export type ManagedWorkspaceBot = {id:string;root:string;desiredState:'running'|'stopped'};
const execute=promisify(execFile);

/** Adapted from upstream OneKey0.9.1 maibot-workspace.ts registry listing.
 * Caller supplies a private complete stopped copy, including WAL/SHM. Never
 * open a protected snapshot in place merely because SQLite says mode=ro.
 */
export async function assertMacWorkspaceCandidate(root:string):Promise<void> {
  root=resolve(root);
  const transaction=dirname(root),transactions=dirname(transaction),onekey=dirname(transactions),live=dirname(onekey);
  if(basename(root)!=='candidate'||basename(transactions)!=='transactions'||basename(onekey)!=='.onekey'||!/^[a-zA-Z0-9-]{1,100}$/u.test(basename(transaction)))throw new Error('注册表检查仅可使用事务资料副本，禁止直接查询主要资料或保留快照。');
  for(const path of [live,onekey,transactions,transaction,root]){
    const info=await lstat(path);
    if(info.isSymbolicLink()||!info.isDirectory())throw new Error('事务副本目录被重定向，未访问外部资料。');
  }
}
export async function readManagedWorkspaceFromCopy(root:string,python:string):Promise<ManagedWorkspaceBot[]> {
  root=resolve(root);
  await assertMacWorkspaceCandidate(root);
  const host=join(root,'host'),database=join(host,'registry.sqlite3');
  for(const path of [host,database]){
    const info=await lstat(path);
    if(info.isSymbolicLink()||(path===host?!info.isDirectory():!info.isFile()))throw new Error('宿主注册表副本包含不支持的资料类型，未访问外部资料。');
  }
  for(const name of ['-wal','-shm']){
    try{
      const info=await lstat(database+name);
      if(info.isSymbolicLink()||!info.isFile())throw new Error('注册表 WAL／SHM 副本包含不支持的资料类型，未访问外部资料。');
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  const script=`# ONEKEY_WORKSPACE_REGISTRY_PROBE
import json,pathlib,sqlite3,sys
with sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True) as db:
 db.row_factory=sqlite3.Row
 schema=db.execute('pragma user_version').fetchone()[0]
 if schema!=1:raise ValueError('Unsupported host registry schema')
 rows=[dict(row) for row in db.execute('SELECT bot_id,directory,owned,initialization,desired_state FROM bots ORDER BY created_at,bot_id')]
 for row in rows:
  if row['owned'] not in (0,1):raise ValueError('Invalid Bot ownership')
  row['owned']=bool(row['owned'])
 print(json.dumps({'schema':schema,'bots':rows}))
`;
  const {stdout}=await execute(python,['-B','-I','-c',script,database],{cwd:root,timeout:10000,maxBuffer:1024*1024,encoding:'utf8'});
  const result=JSON.parse(stdout) as {schema:number;bots:unknown};
  return inspectManagedWorkspace(root,result.schema,result.bots);
}

/** Official OneKey's read-only live registry query, only for an attested active
 * workspace. Preserved snapshots/candidates use the explicit copy-only API.
 * A SQLite transaction reads schema+rows consistently; no Core opening/migration.
 */
export async function readActiveWorkspaceBots(root:string,python:string):Promise<ManagedWorkspaceBot[]> {
  const {readMaiBotDeployment}=await import('./maibot-deployment-state');
  const {macManagedLayoutProblem,workspaceDeployment}=await import('./macos-runtime-layout');
  const state=readMaiBotDeployment(root);
  if(!workspaceDeployment(state)||macManagedLayoutProblem(root,state)||root.includes('/.onekey/transactions/')||root.includes('/.onekey/snapshots/'))throw new Error('注册表不属于完整的现有宿主部署');
  const script=`import json,pathlib,sqlite3,sys\nwith sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True) as db:\n db.row_factory=sqlite3.Row\n db.execute('BEGIN')\n schema=db.execute('pragma user_version').fetchone()[0]\n rows=[dict(r) for r in db.execute('SELECT bot_id,directory,owned,initialization,desired_state FROM bots ORDER BY created_at,bot_id')]\n for r in rows:\n  if r['owned'] not in (0,1):raise ValueError('Invalid ownership')\n  r['owned']=bool(r['owned'])\n print(json.dumps({'schema':schema,'bots':rows}))`;
  const {stdout}=await execute(python,['-B','-I','-c',script,join(root,'host/registry.sqlite3')],{timeout:10000,maxBuffer:1024*1024,encoding:'utf8'});
  const value=JSON.parse(stdout);return inspectManagedWorkspace(root,value.schema,value.bots);
}

/** Data capability is compiled into the App; a signed policy cannot invent it. */
export function macSnapshotNames(version:string): readonly MacSnapshotName[] {
  const match=/^1\.(3|4)\.\d+$/u.exec(version);
  if(!match)throw new Error(`不支持的 Core 资料格式：${version}；请先更新 OneKey App。`);
  return match[1]==='4'?WORKSPACE_STATE:SINGLE_BOT_STATE;
}

/** Inspect rows from a private complete registry/WAL copy. Do not run Core's
 * workspace-opening CLI against live data just to inventory it: that migrates.
 * Only the adopted root and host-owned bots/<id> fall inside our five trees.
 */
export async function inspectManagedWorkspace(root:string,schema:number,rows:unknown):Promise<ManagedWorkspaceBot[]> {
  if(schema!==1)throw new Error('宿主注册表格式不受支持，未修改实例资料。');
  if(!Array.isArray(rows)||!rows.length||rows.length>1000)throw new Error('宿主注册表没有有效的 Bot 清单，未修改实例资料。');
  root=resolve(root);
  const rootInfo=await lstat(root);
  if(rootInfo.isSymbolicLink()||!rootInfo.isDirectory())throw new Error('工作区根目录不是独立资料夹，未访问外部资料。');
  const canonical=await realpath(root);
  const ids=new Set<string>(),locations=new Set<string>();
  const result:ManagedWorkspaceBot[]=[];
  for(const value of rows){
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('宿主注册表 Bot 记录无效。');
    const row=value as Record<string,unknown>;
    if(typeof row.bot_id!=='string'||!/^[a-f0-9]{32}$/u.test(row.bot_id)||typeof row.directory!=='string'||!row.directory||typeof row.owned!=='boolean')throw new Error('宿主注册表 Bot 身分或目录无效。');
    if(ids.has(row.bot_id))throw new Error('宿主注册表包含重复 Bot 身分。');
    ids.add(row.bot_id);
    const directory=resolve(root,row.directory),name=relative(root,directory);
    // Refuse lexical outsiders before even stat/realpath: do not touch NAS/uv.
    if(isAbsolute(name)||name==='..'||name.startsWith('..'+sep)||!['.',`bots/${row.bot_id}`].includes(row.directory))throw new Error('Bot 目录不在 OneKey 完整快照范围内，已停止更新；请先在官方工作区界面检查该目录。');
    if(name!==''&&!row.owned)throw new Error('此 Bot 不归宿主所有，已停止更新，未接管独立资料。');
    if(name===''&&row.owned)throw new Error('宿主根目录的 Bot 归属不符，未修改资料。');
    let path=root;
    for(const part of name?name.split(sep):[]){
      path=join(path,part);
      const info=await lstat(path);
      if(info.isSymbolicLink())throw new Error('Bot 目录包含符号链接，未访问外部资料。');
      if(!info.isDirectory())throw new Error('Bot 目录不是资料夹，未修改实例。');
    }
    const actual=await realpath(directory);
    if(actual!==join(canonical,name))throw new Error('Bot 目录被重定向，未修改实例。');
    if(locations.has(actual))throw new Error('宿主注册表包含重复 Bot 目录。');
    locations.add(actual);
    if(row.initialization!=='initialized')throw new Error('Bot 初始化尚未成功，请先修复再更新。');
    if(!['running','stopped'].includes(String(row.desired_state)))throw new Error('Bot 预期运行状态无法识别。');
    result.push({id:row.bot_id,root:directory,desiredState:row.desired_state as 'running'|'stopped'});
  }
  return result;
}
