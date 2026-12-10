import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PythonDependencyManager } from "../../src/main/services/python-dependency-manager";
import type { RuntimePaths } from "../../src/shared/contracts";
test("a symlinked bundled seed produces a real writable copy and cannot mutate the seed",async()=>{
 const base=await mkdtemp(join(tmpdir(),'onekey-seed-copy-'));
 try {
  const seed=join(base,'real-seed'),runtime=join(base,'runtime'),env=join(base,'environment');
  await mkdir(join(seed,'bin'),{recursive:true});await mkdir(runtime);
  await writeFile(join(seed,'bin/python3.13'),'test portable executable',{mode:0o755});
  await writeFile(join(seed,'marker'),'immutable-seed');
  await symlink(seed,join(runtime,'python'));
  const python=new PythonDependencyManager({installRoot:base,runtimeRoot:runtime,pythonEnvRoot:env,userDataRoot:join(base,'profile'),maibotRoot:join(base,'Core')} as RuntimePaths,undefined,true);
  await python.ensurePythonEnvironment();
  expect((await lstat(env)).isSymbolicLink()).toBe(false);
  expect(await realpath(env)).not.toBe(await realpath(seed));
  await writeFile(join(env,'marker'),'candidate-installed-package');
  expect(await readFile(join(seed,'marker'),'utf8')).toBe('immutable-seed');
 } finally {await rm(base,{recursive:true,force:true});}
});
