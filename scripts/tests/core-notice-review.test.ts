import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { requestCoreNoticeReview, readCoreNoticeReview, preflightCoreNotices, readCandidateCoreNotices, waitForCoreNoticeReview, activeCoreNoticeReview, type CoreNotice } from "../../src/main/services/core-notice-review";
import { InitManager } from "../../src/main/services/init-manager";
import { MaiBotDeploymentManager } from "../../src/main/services/maibot-deployment-manager";
import type { RuntimePaths } from "../../src/shared/contracts";
const roots: string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const notices:CoreNotice[]=[{fileName:"EULA.md",content:"Official candidate usage notice"},{fileName:"PRIVACY.md",content:"Official candidate privacy notice"}];
const hashes=(docs:CoreNotice[])=>Object.fromEntries(docs.map(d=>[d.fileName,createHash("sha256").update(d.content).digest("hex")]));
async function fixture(){const root=await realpath(await mkdtemp(join(tmpdir(),"onekey-notices-")));roots.push(root);return root;}
test("fresh candidate displays its exact official text, requires the displayed digest, and invalidates changed content",async()=>{
  const root=await fixture(),data=join(root,"settings");await mkdir(data);
  await writeFile(join(data,"agreement.json"),'{"dismissedAt":1}');
  expect(await requestCoreNoticeReview(data,"1.4.3",notices,hashes(notices))).toBe(false);
  const paths={installRoot:root,maibotRoot:join(root,"Core"),userDataRoot:data,runtimeRoot:join(root,"runtime"),bundledModulesRoot:join(root,"bundled")} as RuntimePaths;
  const init=new InitManager(paths,"darwin"),state=await init.getAgreementState();
  expect(state.isDismissed).toBe(false);expect(state.documents.map(d=>d.content)).toEqual(notices.map(d=>d.content));
  await expect(init.dismissAgreements()).rejects.toThrow("未记录");
  expect((await init.dismissAgreements(state.candidateNoticeDigest)).state.isDismissed).toBe(true);
  expect(await requestCoreNoticeReview(data,"1.4.3",notices,hashes(notices))).toBe(true);
  const changed=notices.map(d=>({...d,content:d.content+" changed"}));
  expect(await requestCoreNoticeReview(data,"1.4.3",changed,hashes(changed))).toBe(false);
  await expect(init.dismissAgreements(state.candidateNoticeDigest)).rejects.toThrow("未记录");
  expect((await init.getAgreementState()).isDismissed).toBe(false);
});
test("candidate notice hash mismatch, oversized records and symlinked review files fail closed without altering outside data",async()=>{
  const root=await fixture();
  await expect(requestCoreNoticeReview(root,"1.4.3",notices,{...hashes(notices),"EULA.md":"0".repeat(64)})).rejects.toThrow("SHA");
  const file=join(root,"candidate-core-notices.json");await writeFile(file,"x".repeat(1024**2+1));
  await expect(readCoreNoticeReview(root)).rejects.toThrow("大小限制");await rm(file);
  const outside=join(root,"outside");await writeFile(outside,"retained");await symlink(outside,file);
  await expect(readCoreNoticeReview(root)).rejects.toThrow("独立文件");expect(await readFile(outside,"utf8")).toBe("retained");
});
test("fresh notice preflight uses only the wheel files before Core starts and refuses redirected resources",async()=>{
  const root=await fixture(),env=join(root,"env"),resources=join(env,"lib/python3.13/site-packages/src/_resources"),reference=join(root,"bundled"),profile=join(root,"profile");
  await mkdir(resources,{recursive:true});await mkdir(reference);await mkdir(profile);
  for(const d of notices){await writeFile(join(resources,d.fileName),d.content);await writeFile(join(reference,d.fileName),d.content);}
  const context={transactionId:"first-attempt",coreSha256:"a".repeat(64)},controller=new AbortController();
  let requests=0;
  // Even identical prior text cannot stand in for this transaction's review.
  const waiting=preflightCoreNotices(profile,env,"1.4.3",context,controller.signal,()=>{requests++;controller.abort();});
  await expect(waiting).rejects.toThrow();expect(requests).toBe(1);
  expect((await readCoreNoticeReview(profile))!.documents).toEqual(notices);
  await rm(join(resources,"EULA.md"));await symlink(join(reference,"EULA.md"),join(resources,"EULA.md"));
  await expect(readCandidateCoreNotices(env)).rejects.toThrow("独立文件");
});

test("existing19 exposes a transaction-bound official review and the SAME attempt waits for the displayed receipt",async()=>{
  const base=await fixture(),root=join(base,"Core"),profile=join(base,"profile"),id="candidate143",instanceId="isolated-test";
  await mkdir(profile);await mkdir(join(root,".onekey/transactions",id),{recursive:true});
  const before={schema:1,mode:"pypi",generation:"old19",packageVersion:"1.3.19",dashboardVersion:"1.9.13+onekey.alpha5",managerApi:1,installedAt:1,sourceUrl:"https://pypi.org/simple"};
  const journal={schema:3,id,root,instanceId,phase:"preparing",before,present:["config","data","plugins"],dataFormat:"host-bots-v1",target:{coreVersion:"1.4.3",dashboardVersion:"1.10.3"}};
  await writeFile(join(root,".onekey-deployment.json"),JSON.stringify(before));await writeFile(join(root,"retained-data"),"old rows and credentials retained");
  const journalFile=join(root,".onekey/transactions",id,"journal.json");await writeFile(journalFile,JSON.stringify(journal));
  await writeFile(join(profile,"agreement.json"),JSON.stringify({dismissedAt:1,candidateNoticeDigest:"obsolete"}));
  const paths={installRoot:base,maibotRoot:root,userDataRoot:profile,runtimeRoot:join(base,"runtime"),bundledModulesRoot:join(base,"bundled"),activeInstanceId:instanceId} as RuntimePaths;
  const init=new InitManager(paths,"darwin");init.setDeploymentManager(new MaiBotDeploymentManager(paths));
  const context={transactionId:id,instanceId,coreSha256:"a".repeat(64)},controller=new AbortController();
  let notify!:()=>void,settled=false;const pending=new Promise<void>(resolve=>{notify=resolve;});
  const gate=waitForCoreNoticeReview(profile,"1.4.3",notices,context,controller.signal,notify).then(()=>{settled=true;});await pending;
  const state=await init.getAgreementState();expect(state.isDismissed).toBe(false);expect(state.candidateSource?.coreSha256).toBe(context.coreSha256);expect(state.documents.map(d=>d.content)).toEqual(notices.map(d=>d.content));expect(settled).toBe(false);
  await expect(init.dismissAgreements("obsolete")).rejects.toThrow("未记录");expect(settled).toBe(false);
  await init.dismissAgreements(state.candidateNoticeDigest);await gate;expect(settled).toBe(true);
  expect(JSON.parse(await readFile(join(root,".onekey-deployment.json"),"utf8"))).toEqual(before);expect(await readFile(join(root,"retained-data"),"utf8")).toBe("old rows and credentials retained");
  const approved=await readFile(join(profile,"agreement.json"),"utf8");
  expect(await requestCoreNoticeReview(profile,"1.4.3",notices,hashes(notices),{...context,coreSha256:"b".repeat(64)})).toBe(false);
  const newer=await init.getAgreementState();expect(newer.candidateNoticeDigest).not.toBe(state.candidateNoticeDigest);await expect(init.dismissAgreements(state.candidateNoticeDigest)).rejects.toThrow("未记录");
  await writeFile(journalFile,JSON.stringify({...journal,phase:"failed"}));expect(await activeCoreNoticeReview(paths)).toBeUndefined();
  await expect(init.dismissAgreements(newer.candidateNoticeDigest)).rejects.toThrow("未记录");expect(await readFile(join(profile,"agreement.json"),"utf8")).toBe(approved);
});

test("cancelled review records no consent and a new transaction cannot reuse the same-content receipt",async()=>{
  const root=await fixture(),oldContext={transactionId:"previous-attempt",coreSha256:"a".repeat(64)},context={...oldContext,transactionId:"new-attempt"};
  await requestCoreNoticeReview(root,"1.4.3",notices,hashes(notices),oldContext);const previous=(await readCoreNoticeReview(root))!;
  await writeFile(join(root,"agreement.json"),JSON.stringify({dismissedAt:1,candidateNoticeDigest:previous.digest}));
  const before=await readFile(join(root,"agreement.json"),"utf8"),controller=new AbortController();let asked=false;
  const waiting=waitForCoreNoticeReview(root,"1.4.3",notices,context,controller.signal,()=>{asked=true;controller.abort();});
  await expect(waiting).rejects.toThrow();expect(asked).toBe(true);expect(await readFile(join(root,"agreement.json"),"utf8")).toBe(before);expect((await readCoreNoticeReview(root))!.digest).not.toBe(previous.digest);
});
