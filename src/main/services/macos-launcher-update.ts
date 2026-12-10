import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { AutoUpdater } from "electron";
import type { LauncherUpdateInfo } from "../../shared/contracts";

const execute = promisify(execFile);
const numericVersion = /^\d+\.\d+\.\d+$/;
export interface MacUpdateIdentity { feed: string; version: string }
type NativeUpdater = Pick<AutoUpdater, "on" | "removeListener" | "setFeedURL" | "checkForUpdates">;
interface MacUpdateCandidate { info: LauncherUpdateInfo; manifest?: object }

function httpsUrl(value: unknown): URL {
  if (typeof value !== "string") throw new Error("启动器更新地址缺失。");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("启动器更新仅接受无登录凭证的 HTTPS 地址。");
  return url;
}

/** Trust only metadata in the strictly verified, signed running App. */
export async function inspectMacUpdateIdentity(bundle: string | undefined, version: string, signal?: AbortSignal): Promise<MacUpdateIdentity | undefined> {
  if (!bundle) return;
  if (!isAbsolute(bundle) || !bundle.endsWith(".app")) throw new Error("无法确认启动器 App 位置。");
  const { stdout } = await execute("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(bundle, "Contents/Info.plist")], { timeout: 10_000, signal });
  const info = JSON.parse(stdout);
  if (info.OneKeyUpdateMode === undefined && info.OneKeyUpdateFeedURL === undefined) return;
  const feed = httpsUrl(info.OneKeyUpdateFeedURL);
  const team = info.OneKeyUpdateTeamID;
  if (info.OneKeyUpdateMode !== "signed-auto" || !/^[A-Z0-9]{10}$/.test(team ?? "") || feed.search
    || info.CFBundleIdentifier !== "org.maibot.onekey.macos.alpha" || info.ElectronSquirrelPreventDowngrades !== true
    || !numericVersion.test(version) || info.CFBundleVersion !== version || info.CFBundleShortVersionString !== version
    || info.LSEnvironment?.MAIBOT_ONEKEY_DATA_ROOT) throw new Error("启动器自动更新的签署版本或发行配置不完整。");
  await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { timeout: 15_000, signal });
  const signature = await execute("/usr/bin/codesign", ["-dv", "--verbose=4", bundle], { timeout: 10_000, signal });
  const metadata = signature.stdout + signature.stderr;
  if (!metadata.includes("Authority=Developer ID Application:") || !metadata.split("\n").includes("TeamIdentifier=" + team)
    || !metadata.includes("(runtime)")) throw new Error("启动器自动更新需要发行者的 Developer ID 与 Hardened Runtime 签署。");
  return { feed: feed.href, version };
}

/** Official Squirrel static JSON; pin one checked full-ZIP entry for native use. */
export function macUpdateCandidate(identity: MacUpdateIdentity, body: unknown): MacUpdateCandidate {
  const manifest = body as { currentRelease?: unknown; releases?: Array<{ version?: unknown; updateTo?: Record<string, unknown> }> } | null;
  const latest = manifest?.currentRelease;
  if (typeof latest !== "string" || !numericVersion.test(latest) || !numericVersion.test(identity.version)) throw new Error("启动器更新版本格式无效。");
  const left = latest.split(".").map(BigInt), right = identity.version.split(".").map(BigInt);
  const available = left.some((part, index) => part > right[index] && left.slice(0, index).every((p, i) => p === right[i]));
  const info: LauncherUpdateInfo = { currentVersion: identity.version, latestVersion: latest, latestTag: "v" + latest,
    available, installMode: "native-quit", checkedAt: Date.now(), source: "macOS 签署更新 · " + new URL(identity.feed).host };
  if (!available) return { info };
  const matches = Array.isArray(manifest?.releases) ? manifest.releases.filter(entry => entry?.version === latest) : [];
  const update = matches.length === 1 ? matches[0].updateTo : undefined;
  const url = httpsUrl(update?.url);
  if (!update || (update.version !== undefined && update.version !== latest) || typeof update.sha256 !== "string"
    || !/^[a-f\d]{64}$/i.test(update.sha256) || !Number.isSafeInteger(update.size) || Number(update.size) <= 0) {
    throw new Error("启动器更新缺少唯一版本、SHA-256 或完整安装包大小。");
  }
  info.downloadVersion = latest; info.downloadTag = "v" + latest;
  info.releaseName = typeof update.name === "string" ? update.name.slice(0, 256) : latest;
  info.releaseNotes = typeof update.notes === "string" ? update.notes.slice(0, 65_536) : undefined;
  info.assetName = url.pathname.split("/").pop(); info.assetSize = Number(update.size);
  return { info, manifest: { currentRelease: latest, releases: [{ version: latest,
    updateTo: { version: latest, name: info.releaseName, notes: info.releaseNotes,
      url: url.href, sha256: update.sha256, size: update.size } }] } };
}

export class MacLauncherUpdater {
  private cancelPending?: () => void;
  private downloading = false;
  constructor(private readonly options: {
    identity(signal?: AbortSignal): Promise<MacUpdateIdentity | undefined>;
    fetch: typeof fetch;
    native: NativeUpdater;
    cacheRoot: string;
  }) {
    // Native downloads have no JS cancellation API. During quit a late error
    // must not become an unhandled EventEmitter error after releasing our lease.
    options.native.on("error", () => {});
  }

  private async candidate(signal?: AbortSignal): Promise<MacUpdateCandidate | undefined> {
    const identity = await this.options.identity(signal);
    if (!identity) return;
    const response = await this.options.fetch(identity.feed, { redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`启动器更新源返回 HTTP ${response.status}`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("启动器更新源没有内容。");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        size += value.length; if (size > 1_048_576) throw new Error("启动器更新元数据过大。");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return macUpdateCandidate(identity, JSON.parse(Buffer.concat(chunks).toString("utf8")));
  }

  async check(): Promise<LauncherUpdateInfo | undefined> { return (await this.candidate())?.info; }

  /** Caller holds the existing stopped-runtime exclusive lease through staging. */
  async download(onDownloading: () => void): Promise<LauncherUpdateInfo> {
    if (this.downloading) throw new Error("启动器更新正在进行。");
    this.downloading = true;
    const abort = new AbortController();
    this.cancelPending = () => abort.abort();
    let directory: string | undefined;
    try {
      const candidate = await this.candidate(abort.signal);
      abort.signal.throwIfAborted();
      if (!candidate?.manifest) throw new Error("没有可用的签署启动器更新。");
      await mkdir(this.options.cacheRoot, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(this.options.cacheRoot, "mac-squirrel-"));
      await chmod(directory, 0o700);
      const pinned = join(directory, "RELEASES.json");
      await writeFile(pinned, JSON.stringify(candidate.manifest), { mode: 0o600, flag: "wx" });
      abort.signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const native = this.options.native;
        const finish = (error?: Error) => {
          native.removeListener("error", failed); native.removeListener("update-not-available", unavailable);
          native.removeListener("update-downloaded", downloaded); native.removeListener("update-available", downloading);
          abort.signal.removeEventListener("abort", cancelled);
          error ? reject(error) : resolve();
        };
        const failed = (error: Error) => finish(new Error(`原生启动器更新失败：${error.message}`));
        const unavailable = () => finish(new Error("原生更新未返回可安装版本，请重新检查。"));
        const downloaded = () => finish();
        const downloading = () => { try { onDownloading(); } catch { /* Presentation cannot invalidate staging. */ } };
        const cancelled = () => finish(new Error("启动器正在退出，已结束等待原生下载。"));
        native.on("error", failed); native.on("update-not-available", unavailable);
        native.on("update-downloaded", downloaded); native.on("update-available", downloading);
        abort.signal.addEventListener("abort", cancelled, { once: true });
        try {
          native.setFeedURL({ url: pathToFileURL(pinned).href, serverType: "json" });
          native.checkForUpdates();
        } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      });
      return candidate.info;
    } finally {
      this.cancelPending = undefined; this.downloading = false;
      // A cleanup failure cannot turn a natively staged update into a retryable
      // failure with an open runtime gate. Startup cleanup can retire this file.
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  cancelForQuit(): void { this.cancelPending?.(); }
}
