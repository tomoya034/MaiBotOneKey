import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { officialWheel, downloadOfficialWheel, importReferenceWheel } from "../../src/main/services/official-pypi-artifact";
import { explainMaiBotUpdateError } from "../../src/shared/maibot-update-error";
const data = Buffer.from("TEST official artifact"), hash = createHash("sha256").update(data).digest("hex");
const row = { filename: "maibot-1.4.3-py3-none-any.whl", url: "https://files.pythonhosted.org/packages/test.whl", yanked: false, digests: { sha256: hash } };
test("Core and Dashboard use official metadata, pinned bytes, and no redirects", async () => {
  const calls: Array<{url: string; redirect?: RequestRedirect}> = [];
  const request = (async (url: any, init?: RequestInit) => {
    calls.push({ url: String(url), redirect: init?.redirect });
    return String(url).endsWith("/json") ? Response.json({ urls: [row] }) : new Response(data);
  }) as typeof fetch;
  const artifact = await officialWheel("maibot", "1.4.3", hash, request);
  expect(await downloadOfficialWheel(artifact, request)).toEqual(data);
  expect(calls.every(c => c.redirect === "error")).toBe(true);
});
test("rejects wrong hash, yanked, wrong host, credentials and unstable version before installation", async () => {
  for (const patch of [{ digests: { sha256: "a".repeat(64) } }, { yanked: true }, { url: "https://files.pythonhosted.org.evil/test.whl" }, { url: "https://user:secret@files.pythonhosted.org/test.whl" }]) {
    const request = (async () => Response.json({ urls: [{ ...row, ...patch }] })) as typeof fetch;
    await expect(officialWheel("maibot", "1.4.3", hash, request)).rejects.toThrow();
  }
  await expect(officialWheel("maibot", "1.4.4rc1")).rejects.toThrow("正式版");
  await expect(downloadOfficialWheel({ ...row, sha256: hash }, (async () => new Response("corrupt")) as typeof fetch)).rejects.toThrow("SHA-256");
});

// A response can arrive successfully and then stall while its body is read.
// Fetch reports that deadline as AbortError, just like an explicit user cancel.
const stalledResponse = (async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream({
  start(controller) {
    init!.signal!.addEventListener("abort", () => controller.error(new DOMException("The operation was aborted", "AbortError")), { once: true });
  },
}))) as typeof fetch;

for (const stage of ["metadata", "wheel"] as const) {
  test(`official ${stage} body deadline is explained as timeout, not user cancellation`, async () => {
    const deadline = new AbortController();
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const pending = stage === "metadata"
        ? officialWheel("maibot", "1.4.3", hash, stalledResponse)
        : downloadOfficialWheel({ ...row, sha256: hash }, stalledResponse);
      deadline.abort(new DOMException("The operation timed out", "TimeoutError"));
      const error = await pending.catch(error => error);
      expect(error).toBeInstanceOf(Error);
      expect(explainMaiBotUpdateError(String(error))).toContain("下载或安装依赖超时");
      expect(explainMaiBotUpdateError(String(error))).not.toContain("更新已取消");
    } finally {
      timer.mockRestore();
    }
  });
}

test("explicit user cancellation of an official wheel body remains cancellation", async () => {
  const user = new AbortController();
  const pending = downloadOfficialWheel({ ...row, sha256: hash }, stalledResponse, user.signal);
  user.abort();
  const error = await pending.catch(error => error);
  expect(error.name).toBe("AbortError");
  expect(explainMaiBotUpdateError(String(error))).toContain("更新已取消");
});

test("import reuses retained wheels and reobtains missing references only in its own transaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "onekey-import-reference-"));
  const source = join(root, "source"), transaction = join(root, "transaction");
  const retained = join(source, row.filename), downloaded = join(transaction, row.filename);
  const calls: string[] = [];
  const request = (async (url: URL | string) => {
    calls.push(String(url));
    return String(url).endsWith("/json") ? Response.json({ urls: [row] }) : new Response(data);
  }) as typeof fetch;
  const reference = (signal = new AbortController().signal) =>
    importReferenceWheel("maibot", "1.4.3", hash, source, transaction, signal, request);
  try {
    await mkdir(source);
    await mkdir(transaction);
    await writeFile(retained, data);
    expect(await reference()).toBe(retained);
    expect(calls).toHaveLength(0);
    await rm(retained);
    expect(await reference()).toBe(downloaded);
    expect(await readFile(downloaded)).toEqual(data);
    expect(await readdir(source)).toEqual([]);
    await expect(reference()).rejects.toThrow("EEXIST");
    await symlink(downloaded, retained);
    await expect(reference()).rejects.toThrow("獨立檔案");
    await expect(reference(AbortSignal.abort())).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
