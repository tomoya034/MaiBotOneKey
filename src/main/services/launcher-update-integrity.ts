import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { LauncherUpdateDownloadProgress, RuntimePaths } from "../../shared/contracts";
import { getLauncherUpdateDownloadRoot } from "./launcher-update-cleanup";
import { isOfficialLauncherDownloadUrl, withDownloadFallback } from "./launcher-update-mirror";

const SHA256_HEX = /^[a-f0-9]{64}$/iu;
const GITHUB_SHA256 = /^sha256:([a-f0-9]{64})$/iu;

export function readLauncherUpdateSha256(asset: { digest?: unknown; sha256?: unknown }): string {
  const { digest, sha256 } = asset;
  if (digest == null && sha256 == null) throw new Error("安装包缺少 SHA-256 校验值");

  const github = typeof digest === "string" ? GITHUB_SHA256.exec(digest)?.[1].toLowerCase() : undefined;
  const cnb = typeof sha256 === "string" && SHA256_HEX.test(sha256) ? sha256.toLowerCase() : undefined;
  const expected = github ?? cnb;
  if (!expected || (digest != null && !github) || (sha256 != null && !cnb)) throw new Error("安装包 SHA-256 格式无效");
  if (github && cnb && github !== cnb) throw new Error("安装包 SHA-256 校验值不一致");
  return expected;
}

export async function publishVerifiedLauncherDownload(
  partialPath: string,
  installerPath: string,
  receivedSha256: string,
  expectedSha256: string,
): Promise<void> {
  if (receivedSha256 !== expectedSha256) throw new Error("安装包 SHA-256 校验失败");
  await rename(partialPath, installerPath);
}

type LauncherDownload = {
  assetName?: string;
  assetSize?: number;
  installerName: string;
  downloadUrl?: string;
  fallbackDownloadUrl?: string;
  digest?: unknown;
  sha256?: unknown;
};

export async function downloadLauncherUpdate(
  paths: RuntimePaths,
  update: LauncherDownload,
  onProgress?: (progress: LauncherUpdateDownloadProgress) => void,
  fetcher: typeof fetch = fetch,
) {
  if (!update.downloadUrl || !update.assetName) throw new Error("没有可下载的安装包");
  const urls = [update.downloadUrl, update.fallbackDownloadUrl].filter((url): url is string => Boolean(url));
  if (!urls.every(isOfficialLauncherDownloadUrl)) throw new Error("安装包只允许从 CNB 或 GitHub 官方仓库下载");
  const expectedSha256 = readLauncherUpdateSha256(update);
  const root = getLauncherUpdateDownloadRoot(paths);
  await mkdir(root, { recursive: true });
  const installerPath = join(root, update.installerName);

  return withDownloadFallback(urls, async (url) => {
    const controller = new AbortController();
    let timeout = setTimeout(() => controller.abort(), 15_000);
    const partialPath = `${installerPath}.${randomUUID()}.download`;
    let handle;
    try {
      const response = await fetcher(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`安装包下载失败: HTTP ${response.status}`);
      if (!response.body) throw new Error("安装包下载失败：服务器没有返回可读取的内容");
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), 30_000);

      const contentLength = Number(response.headers.get("content-length"));
      const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : update.assetSize;
      const hash = createHash("sha256");
      let receivedBytes = 0;
      let lastProgressAt = 0;
      const emitProgress = (phase: LauncherUpdateDownloadProgress["phase"], force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < 120) return;
        lastProgressAt = now;
        onProgress?.({
          phase,
          assetName: update.assetName,
          receivedBytes,
          totalBytes,
          percent: totalBytes ? Math.min(100, Math.round((receivedBytes / totalBytes) * 1000) / 10) : undefined,
        });
      };

      handle = await open(partialPath, "wx");
      emitProgress("downloading", true);
      await pipeline(
        Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            timeout.refresh();
            hash.update(chunk);
            receivedBytes += chunk.length;
            try {
              emitProgress("downloading", receivedBytes === totalBytes);
              callback(null, chunk);
            } catch (error) {
              callback(error as Error);
            }
          },
        }),
        handle.createWriteStream(),
        { signal: controller.signal },
      );
      if (update.assetSize && receivedBytes !== update.assetSize) {
        throw new Error(`安装包大小校验失败: ${receivedBytes} / ${update.assetSize}`);
      }
      await publishVerifiedLauncherDownload(partialPath, installerPath, hash.digest("hex"), expectedSha256);
      emitProgress("starting", true);
      return { installerPath, receivedBytes, totalBytes };
    } finally {
      clearTimeout(timeout);
      controller.abort();
      if (handle) {
        await handle.close().catch(() => undefined);
        await rm(partialPath, { force: true }).catch(() => undefined);
      }
    }
  });
}
