/** Publisher-only offline tool. The private key is never shipped in an App or source archive. */
import { createHash, createPublicKey, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
const [input,keyFile,output]=process.argv.slice(2);
if(!input || !keyFile || !output)throw new Error("Usage: bun sign-compatibility-policy.ts policy.json private-key.pem output.json");
const policy=JSON.parse(await readFile(input,"utf8"));
const root=JSON.parse(await readFile("resources/macos/policy-trust.json","utf8"));
const key=await readFile(keyFile);
const publicKey=createPublicKey(key).export({type:"spki",format:"pem"}).toString();
const keyId=createHash("sha256").update(publicKey).digest("hex");
if(root.keys[keyId]!==publicKey || policy.policyId!==root.policyId || policy.authority!==root.authority)throw new Error("Key or policy authority does not match the release trust root");
const bytes=Buffer.from(JSON.stringify(policy));
await writeFile(output,JSON.stringify({payload:bytes.toString("base64"),signatures:[{keyId,signature:sign(null,bytes,key).toString("base64")}]},null,2)+"\n",{mode:0o600,flag:"wx"});
console.log(JSON.stringify({serial:policy.serial,keyId,payloadSha256:createHash("sha256").update(bytes).digest("hex")}));
