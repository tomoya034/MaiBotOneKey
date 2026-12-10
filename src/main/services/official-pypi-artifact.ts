import { createHash } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface OfficialWheel { filename: string; url: string; sha256: string }
async function limited(response: Response, max: number): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error(`官方 PyPI 下载失败：HTTP ${response.status}`);
  const chunks: Uint8Array[] = []; let bytes = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    if ((bytes += chunk.byteLength) > max) throw new Error("官方 PyPI 产物超过安全大小限制");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function officialBytes(url: string, max: number, timeoutMs: number,
  request: typeof fetch, signal?: AbortSignal): Promise<Buffer> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await limited(await request(url, {
      redirect: "error", signal: AbortSignal.any([...(signal ? [signal] : []), deadline]),
    }), max);
  } catch (error) {
    // Once headers arrive, a body deadline can surface as generic AbortError.
    // Keep the source of the abort so the GUI does not call a timeout a user cancel.
    if (deadline.aborted && !signal?.aborted) {
      throw new Error(`官方 PyPI 下载超时（timeout，${timeoutMs / 1000} 秒），请检查网络后重试`, { cause: error });
    }
    throw error;
  }
}

/** One metadata/download path for candidate Core and Dashboard wheels. */
export async function officialWheel(name: "maibot" | "maibot-dashboard", version: string, expected?: string,
  request: typeof fetch = fetch, signal?: AbortSignal): Promise<OfficialWheel> {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("只支持明确的官方正式版");
  const metadata = JSON.parse((await officialBytes(`https://pypi.org/pypi/${name}/${version}/json`,
    2 * 1024 ** 2, 30000, request, signal)).toString()) as { urls: Array<{ filename: string; url: string; yanked: boolean; digests: { sha256: string } }> };
  const filename = `${name.replaceAll("-", "_")}-${version}-py3-none-any.whl`;
  const wheel = metadata.urls?.find(f => f.filename === filename && !f.yanked && /^[a-f0-9]{64}$/u.test(f.digests?.sha256));
  if (!wheel || (expected && wheel.digests.sha256 !== expected) || new URL(wheel.url).origin !== "https://files.pythonhosted.org" || new URL(wheel.url).username || new URL(wheel.url).password) throw new Error("官方 wheel 来源或 SHA-256 与相容组合不符");
  return { filename, url: wheel.url, sha256: wheel.digests.sha256 };
}

export async function downloadOfficialWheel(wheel: OfficialWheel, request: typeof fetch = fetch, signal?: AbortSignal): Promise<Buffer> {
  if (new URL(wheel.url).origin !== "https://files.pythonhosted.org") throw new Error("产物来源不是官方 PyPI");
  // Official Core143's 10 MB wheel took 166s on a verified slow connection.
  // Allow healthy slow transfers while retaining a hard total deadline and size cap.
  const data = await officialBytes(wheel.url, 128 * 1024 ** 2, 300000, request, signal);
  if (createHash("sha256").update(data).digest("hex") !== wheel.sha256) throw new Error("官方 wheel SHA-256 校验失败");
  return data;
}

/** Reference for import-data.py, which verifies both the wheel and installed files.
 * A normal update keeps its wheel; an older imported generation may have none. */
export async function importReferenceWheel(name: "maibot" | "maibot-dashboard", version: string, sha256: string,
  sourceDir: string, transactionDir: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<string> {
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[a-f0-9]{64}$/u.test(sha256)) throw new Error("匯入缺少已審查的官方 wheel 版本或 SHA-256");
  signal.throwIfAborted();
  const filename = `${name.replaceAll("-", "_")}-${version}-py3-none-any.whl`;
  const retained = join(sourceDir, filename);
  try {
    if (!(await lstat(retained)).isFile()) throw new Error("保留的官方 wheel 不是獨立檔案");
    return retained;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const wheel = await officialWheel(name, version, sha256, request, signal);
  const bytes = await downloadOfficialWheel(wheel, request, signal);
  const path = join(transactionDir, wheel.filename);
  await writeFile(path, bytes, { mode: 0o600, flag: "wx", signal });
  return path;
}
