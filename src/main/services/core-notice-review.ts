import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimePaths } from "../../shared/contracts";
import { validGeneration } from "./maibot-deployment-state";
import { parseMacUpdateJournal } from "./macos-update-journal";
import { assertMacTransactionDirectory } from "./macos-update-snapshot";
import { writeUpdateJson } from "./update-json";

export interface CoreNotice { fileName: "EULA.md" | "PRIVACY.md"; content: string }
export interface CoreNoticeContext { transactionId: string; instanceId?: string; coreSha256: string }
interface Review { schema: 1 | 2; version: string; documents: CoreNotice[]; digest: string; context?: CoreNoticeContext }
const file = (root: string) => join(root, "candidate-core-notices.json");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
async function json(path: string): Promise<any> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 1024 ** 2) throw new Error("候选须知记录不是有大小限制的独立文件");
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
}
function validate(version: string, documents: CoreNotice[], context?: CoreNoticeContext): string {
  if (!/^1\.4\.\d+$/u.test(version) || !Array.isArray(documents) || documents.length !== 2 ||
      documents.some((d, i) => d.fileName !== ["EULA.md", "PRIVACY.md"][i] || typeof d.content !== "string" || !d.content || Buffer.byteLength(d.content) > 512 * 1024)) throw new Error("候选官方须知内容无效");
  if (context && (!validGeneration(context.transactionId) || !/^[a-f0-9]{64}$/u.test(context.coreSha256) ||
      (context.instanceId !== undefined && (typeof context.instanceId !== "string" || !context.instanceId || context.instanceId.length > 128)))) throw new Error("候选须知交易或套件来源无效");
  return sha(JSON.stringify({ version, documents, ...(context ? { context } : {}) }));
}
export async function readCoreNoticeReview(root: string): Promise<Review | undefined> {
  const value = await json(file(root));
  if (value === undefined) return;
  if (![1, 2].includes(value.schema) || (value.schema === 2) !== Boolean(value.context) || value.digest !== validate(value.version, value.documents, value.context)) throw new Error("候选须知完整性不符");
  return value;
}
/** Interrupted/cancelled transactions cannot leave an obsolete consent screen
 * or reuse a receipt for another instance/update attempt. No Core is invoked. */
export async function activeCoreNoticeReview(paths: RuntimePaths): Promise<Review | undefined> {
  const review = await readCoreNoticeReview(paths.userDataRoot);
  if (!review?.context) return review;
  const { transactionId, instanceId } = review.context;
  if (instanceId !== paths.activeInstanceId) throw new Error("候选须知实例身分不符");
  await assertMacTransactionDirectory(paths.maibotRoot, transactionId);
  const value = await json(join(paths.maibotRoot, ".onekey/transactions", transactionId, "journal.json"));
  if (!value) return;
  const journal = parseMacUpdateJournal(value, transactionId, paths.maibotRoot, paths.activeInstanceId, 2);
  if (journal.schema !== 3 || journal.target.coreVersion !== review.version) throw new Error("候选须知与更新目标不符");
  return journal.phase === "preparing" ? review : undefined;
}
export async function coreNoticeReviewed(root: string, digest: string): Promise<boolean> {
  return (await json(join(root, "agreement.json")))?.candidateNoticeDigest === digest;
}
/** Candidate bytes were checked against the verified official Core's reported
 * hashes. This only requests review through the existing GUI; it never records
 * consent or alters active Core/data. A legacy dismissal is not a new review.
 */
export async function requestCoreNoticeReview(root: string, version: string, documents: CoreNotice[], expected: Record<string, string>, context?: CoreNoticeContext): Promise<boolean> {
  const digest = validate(version, documents, context);
  if (documents.some(d => sha(d.content) !== expected[d.fileName])) throw new Error("候选官方须知与Core资源SHA不符");
  const prior = await readCoreNoticeReview(root);
  if (prior?.digest !== digest) await writeUpdateJson(file(root), { schema: context ? 2 : 1, version, documents, digest, ...(context ? { context } : {}) });
  return coreNoticeReviewed(root, digest);
}
/** Pause the SAME install attempt before dependencies/init. Only the existing
 * GUI receipt can release this gate. Cancellation never records consent. */
export async function waitForCoreNoticeReview(root: string, version: string, documents: CoreNotice[], context: CoreNoticeContext,
  signal: AbortSignal, pending: () => void): Promise<void> {
  signal.throwIfAborted();
  const expected = Object.fromEntries(documents.map(d => [d.fileName, sha(d.content)]));
  const digest = validate(version, documents, context);
  if (await requestCoreNoticeReview(root, version, documents, expected, context)) return;
  pending();
  while (true) {
    signal.throwIfAborted();
    if ((await readCoreNoticeReview(root))?.digest !== digest) throw new Error("候选须知内容或交易已变更，原确认不能用于继续安装");
    if (await coreNoticeReviewed(root, digest)) return;
    await delay(250, undefined, { signal });
  }
}

export async function readCandidateCoreNotices(environment: string): Promise<CoreNotice[]> {
  if (!isAbsolute(environment)) throw new Error("候选环境路径无效");
  let path = environment;
  for (const part of ["", "lib", "python3.13", "site-packages", "src", "_resources"]) {
    path = join(path, part); const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("候选须知资源不是独立文件");
  }
  return readCoreNoticesDirectory(path);
}
async function readCoreNoticesDirectory(directory: string): Promise<CoreNotice[]> {
  const info = await lstat(directory);
  if (!isAbsolute(directory) || info.isSymbolicLink() || !info.isDirectory()) throw new Error("须知目录无效");
  const documents: CoreNotice[] = [];
  for (const fileName of ["EULA.md", "PRIVACY.md"] as const) {
    const path = join(directory, fileName), info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > 512 * 1024) throw new Error("候选须知资源不是独立文件");
    documents.push({ fileName, content: await readFile(path, "utf8") });
  }
  return documents;
}
/** SHA-verified wheel only; both fresh and existing instances use this gate
 * before dependencies or candidate initialization. No second install attempt. */
export async function preflightCoreNotices(root: string, environment: string, version: string,
  context: CoreNoticeContext, signal: AbortSignal, pending: () => void): Promise<void> {
  const documents = await readCandidateCoreNotices(environment);
  // Equal old resource bytes do not prove the user reviewed this candidate.
  await waitForCoreNoticeReview(root, version, documents, context, signal, pending);
}
