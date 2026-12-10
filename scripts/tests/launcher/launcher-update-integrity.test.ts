import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadLauncherUpdate,
  publishVerifiedLauncherDownload,
  readLauncherUpdateSha256,
} from "../../../src/main/services/launcher-update-integrity";

import { parseMirrorManifest } from "../../../src/main/services/launcher-update-mirror";
import type { RuntimePaths } from "../../../src/shared/contracts";

const checksum = "ab".repeat(32);
let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

test("reads a GitHub Release digest and preserves the CNB SHA-256 field", () => {
  expect(readLauncherUpdateSha256({ digest: "sha256:" + checksum.toUpperCase() })).toBe(checksum);
  expect(readLauncherUpdateSha256({ sha256: checksum })).toBe(checksum);
  expect(readLauncherUpdateSha256({ digest: "sha256:" + checksum, sha256: checksum })).toBe(checksum);
});

test("distinguishes missing and malformed asset digests", () => {
  expect(() => readLauncherUpdateSha256({})).toThrow("缺少");
  expect(() => readLauncherUpdateSha256({ digest: null })).toThrow("缺少");
  for (const digest of ["", false, "sha512:" + checksum, "sha256:abc", checksum]) {
    expect(() => readLauncherUpdateSha256({ digest })).toThrow("格式");
  }
  expect(() => readLauncherUpdateSha256({ digest: "invalid", sha256: checksum })).toThrow("格式");
  expect(() => readLauncherUpdateSha256({ sha256: "invalid" })).toThrow("格式");
  expect(() => readLauncherUpdateSha256({ digest: "sha256:" + checksum, sha256: "c".repeat(64) }))
    .toThrow("不一致");
});

test("only publishes a download if its bytes match the Release digest", async () => {
  root = await mkdtemp(join(tmpdir(), "onekey-download-"));
  const partial = join(root, "asset.download");
  const installer = join(root, "asset.dmg");
  const expectedBytes = Buffer.from("expected installer");
  const expected = createHash("sha256").update(expectedBytes).digest("hex");
  const release = { digest: "sha256:" + expected };
  const wrongBytes = Buffer.from("unexpected binary");
  await writeFile(installer, "previous installer");
  await writeFile(partial, wrongBytes);
  await expect(publishVerifiedLauncherDownload(
    partial, installer, createHash("sha256").update(wrongBytes).digest("hex"), readLauncherUpdateSha256(release),
  )).rejects.toThrow("校验失败");
  expect(await readFile(installer, "utf8")).toBe("previous installer");
  await writeFile(partial, expectedBytes);
  await publishVerifiedLauncherDownload(
    partial, installer, createHash("sha256").update(expectedBytes).digest("hex"), readLauncherUpdateSha256(release),
  );
  expect(await readFile(installer)).toEqual(expectedBytes);
});

const assetsRoot = "https://github.com/Mai-with-u/MaiBotOneKey/releases/download/0.9.4/";
const mirrorRoot = "https://cnb.cool/Mai-with-u/MaiBotOneKey/-/releases/download/0.9.4/";
const bytes = Buffer.from("verified installer payload");
const digest = createHash("sha256").update(bytes).digest("hex");

test.each(["MaiBot-OK-win.exe", "MaiBot-OneKey-mac.dmg"])(
  "streams and verifies %s before replacing an existing installer",
  async (assetName) => {
    root = await mkdtemp(join(tmpdir(), "onekey-download-"));
    const paths = { userDataRoot: root } as RuntimePaths;
    const assets = join(root, "updates");
    const installerPath = join(assets, assetName);
    await mkdir(assets);
    await writeFile(installerPath, "previous working installer");
    const update = { installerName: assetName, assetName, assetSize: bytes.length,
      downloadUrl: assetsRoot + assetName, digest: "sha256:" + digest };
    const phases: string[] = [];
    const record = (event: { phase: string }) => phases.push(event.phase);
    const fetchWrong = async () => new Response(Buffer.alloc(bytes.length, 0));
    await expect(downloadLauncherUpdate(paths, update, record, fetchWrong as typeof fetch)).rejects.toThrow("校验失败");
    expect(await readFile(installerPath, "utf8")).toBe("previous working installer");
    expect(phases).not.toContain("starting");
    expect(await readdir(assets)).toEqual([assetName]);
    const fetchRight = async () => new Response(bytes);
    expect((await downloadLauncherUpdate(paths, update, record, fetchRight as typeof fetch)).installerPath).toBe(installerPath);
    expect(await readFile(installerPath)).toEqual(bytes);
    expect(phases).toContain("starting");
  },
);

test("uses the same CNB hash when a corrupt mirror attempt falls back to GitHub", async () => {
  root = await mkdtemp(join(tmpdir(), "onekey-download-"));
  const assetName = "MaiBot-OK-win.exe";
  const manifest = parseMirrorManifest({
    schema: 1, latestTag: "0.9.4", releases: [{
      tag_name: "0.9.4", name: "0.9.4", body: "", assets: [{ name: assetName, size: bytes.length, sha256: digest }],
    }],
  });
  const [asset] = manifest.latest.assets;
  const urls: string[] = [];
  const fetcher = async (url: string) => {
    urls.push(url);
    return new Response(urls.length === 1 ? Buffer.alloc(bytes.length) : bytes);
  };
  const paths = { userDataRoot: root } as RuntimePaths;
  const path = await downloadLauncherUpdate(paths, {
    installerName: assetName, assetName, assetSize: asset.size, sha256: asset.sha256,
    downloadUrl: asset.browser_download_url, fallbackDownloadUrl: asset.fallback_download_url,
  }, undefined, fetcher as typeof fetch);
  expect(urls).toEqual([mirrorRoot + assetName, assetsRoot + assetName]);
  expect(await readFile(path.installerPath)).toEqual(bytes);
  expect(await readdir(join(root, "updates"))).toEqual([assetName]);
});
