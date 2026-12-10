import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, symlink } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InitManager } from "../../src/main/services/init-manager";
import type { RuntimePaths } from "../../src/shared/contracts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "OneKey backup rollback "));
  const core = join(root, "MaiBot");
  const data = join(core, "data"); const config = join(core, "config");
  await mkdir(data, { recursive: true }); await mkdir(config);
  await writeFile(join(data, "fixture.txt"), "original data");
  await writeFile(join(config, "fixture.toml"), "original config");
  const manager = new InitManager({ maibotRoot: core, userDataRoot: join(root, "launcher"), bundledModulesRoot: join(root, "templates") } as RuntimePaths);
  return { root, core, data, config, manager, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("OneKey backup round trip retains data/config and preserves pre-import directories", async () => {
  const f = await fixture();
  try {
    const archive = join(f.root, "roundtrip.tar.gz");
    await f.manager.exportMaiBotBackup(archive, "fixture");
    await writeFile(join(f.data, "fixture.txt"), "before restore data");
    await writeFile(join(f.config, "fixture.toml"), "before restore config");
    const result = await f.manager.importMaiBotBackup(archive);
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
    expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("original config");
    expect(await readFile(join(result.backupDataDir!, "fixture.txt"), "utf8")).toBe("before restore data");
    expect(await readFile(join(result.backupConfigDir!, "fixture.toml"), "utf8")).toBe("before restore config");
  } finally { await f.cleanup(); }
});

test("import failure before retiring config must not delete that untouched config", async () => {
  const f = await fixture();
  try {
    const archive = join(f.root, "input.tar.gz");
    await f.manager.exportMaiBotBackup(archive, "fixture");
    await writeFile(join(f.data, "fixture.txt"), "current data");
    await writeFile(join(f.config, "fixture.toml"), "current config");
    await expect(f.manager.importMaiBotBackup(archive, progress => {
      if (progress.phase === "restoring" && progress.currentPath === f.data) throw new Error("injected copy failure");
    })).rejects.toThrow("injected copy failure");
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("current data");
    expect(existsSync(join(f.config, "fixture.toml"))).toBe(true);
    expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("current config");
  } finally { await f.cleanup(); }
});

test("failure before any directory retirement must retain both original directories", async () => {
  const f = await fixture();
  try {
    const archive = join(f.root, "input.tar.gz"); await f.manager.exportMaiBotBackup(archive, "fixture");
    await expect(f.manager.importMaiBotBackup(archive, progress => {
      if (progress.phase === "backing-up") throw new Error("injected retirement failure");
    })).rejects.toThrow("injected retirement failure");
    expect(existsSync(join(f.data, "fixture.txt"))).toBe(true);
    expect(existsSync(join(f.config, "fixture.toml"))).toBe(true);
  } finally { await f.cleanup(); }
});

test("cancelled export must keep an existing backup and remove only its staging file", async () => {
  const f = await fixture();
  try {
    const archive = join(f.root, "existing.tar.gz"); await writeFile(archive, "previous usable backup");
    const controller = new AbortController();
    await expect(f.manager.exportMaiBotBackup(archive, "fixture", progress => {
      if (progress.phase === "packing") controller.abort();
    }, controller.signal)).rejects.toThrow();
    expect(existsSync(archive)).toBe(true);
    expect(await readFile(archive, "utf8")).toBe("previous usable backup");
    expect((await readdir(f.root)).filter(name => name.includes(".partial-"))).toEqual([]);
  } finally { await f.cleanup(); }
});

test("export rejects source-tree, symlink-alias and App Bundle destinations before writing", async () => {
  const f = await fixture();
  try {
    const bundle = join(f.root, "Test.app"); await mkdir(bundle);
    const alias = join(f.root, "data-alias"); await symlink(f.data, alias, process.platform === "win32" ? "junction" : "dir");
    const manager = new InitManager({ maibotRoot: f.core, userDataRoot: join(f.root, "launcher"), bundledModulesRoot: join(f.root, "templates"), appBundleRoot: bundle } as RuntimePaths);
    for (const destination of [join(f.data, "backup.tar.gz"), join(f.config, "nested", "backup.tar.gz"), join(alias, "backup.tar.gz"), join(bundle, "Contents", "backup.tar.gz")]) {
      await expect(manager.exportMaiBotBackup(destination, "fixture")).rejects.toThrow("App Bundle");
      expect(existsSync(destination)).toBe(false);
    }
    expect(existsSync(join(f.config, "nested"))).toBe(false);
    expect(existsSync(join(bundle, "Contents"))).toBe(false);
  } finally { await f.cleanup(); }
});

// Construct hostile USTAR input independently from the production writer.
function archive(entries: Array<{ name: string; data?: string; type?: string; link?: string; declaredSize?: number }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? ""); const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100); header.write("0000600\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116);
    header.write((entry.declaredSize ?? data.length).toString(8).padStart(11, "0") + "\0", 124); header.write("00000000000\0", 136);
    header.fill(32, 148, 156); header.write(entry.type ?? "0", 156); if (entry.link) header.write(entry.link, 157, 100);
    header.write("ustar\0", 257); header.write("00", 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
    chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

test("path traversal and unsupported links are rejected before replacing originals", async () => {
  const f = await fixture();
  try {
    const good = await f.manager.exportMaiBotBackup(join(f.root, "good.tar.gz"), "fixture");
    for (const bad of [
      { name: "maibot/data/../../outside.txt", data: "escape" },
      { name: "maibot/data/link", type: "2", link: "/tmp/outside" },
      { name: "maibot/data/link", type: "1", link: "maibot/config/fixture.toml" },
    ]) {
      const file = join(f.root, "hostile.tar.gz");
      await writeFile(file, archive([{ name: "manifest.json", data: JSON.stringify(good.manifest) }, { name: "maibot/data", type: "5" }, bad]));
      await expect(f.manager.importMaiBotBackup(file)).rejects.toThrow();
      expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
      expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("original config");
    }
    expect(existsSync(join(f.root, "outside.txt"))).toBe(false);
  } finally { await f.cleanup(); }
});

test("a wrong-format manifest cannot replace OneKey data/config", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "wrong.tar.gz");
    await writeFile(file, archive([{ name: "manifest.json", data: JSON.stringify({ format: "maibot-core-data", formatVersion: 1, includedEntries: ["data"] }) }, { name: "maibot/data", type: "5" }]));
    await expect(f.manager.importMaiBotBackup(file)).rejects.toThrow("格式");
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
    expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("original config");
  } finally { await f.cleanup(); }
});

test("unreadable input after preflight rejects cleanly and retains originals", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "disappearing.tar.gz"); await f.manager.exportMaiBotBackup(file, "fixture");
    await expect(f.manager.importMaiBotBackup(file, progress => {
      if (progress.phase === "extracting" && existsSync(file)) unlinkSync(file);
    })).rejects.toThrow();
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
    expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("original config");
  } finally { await f.cleanup(); }
});

test("malformed checksum and oversized PAX reject without allocating the declared payload", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "invalid.tar.gz");
    const invalid = gunzipSync(archive([{ name: "manifest.json", data: "{}" }])); invalid[0] ^= 1;
    await writeFile(file, gzipSync(invalid));
    await expect(f.manager.importMaiBotBackup(file)).rejects.toThrow("校验和");
    await writeFile(file, archive([{ name: "PaxHeader", type: "x", declaredSize: 2_097_152 }]));
    await expect(f.manager.importMaiBotBackup(file)).rejects.toThrow("扩展头");
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
  } finally { await f.cleanup(); }
});

test("cancel during data restore restores current data and leaves untouched config intact", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "cancel.tar.gz"); await f.manager.exportMaiBotBackup(file, "fixture");
    await writeFile(join(f.data, "fixture.txt"), "current data"); await writeFile(join(f.config, "fixture.toml"), "current config");
    const controller = new AbortController();
    await expect(f.manager.importMaiBotBackup(file, progress => {
      if (progress.phase === "restoring" && progress.currentPath?.endsWith("fixture.txt")) controller.abort();
    }, controller.signal)).rejects.toThrow();
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("current data");
    expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("current config");
  } finally { await f.cleanup(); }
});

test("failed final archive replacement preserves its target and cleans the owned staging directory", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "directory.tar.gz"); await mkdir(file); await writeFile(join(file, "keep.txt"), "keep");
    await expect(f.manager.exportMaiBotBackup(file, "fixture")).rejects.toThrow();
    expect(await readFile(join(file, "keep.txt"), "utf8")).toBe("keep");
    expect((await readdir(f.root)).filter(name => name.includes(".partial-"))).toEqual([]);
  } finally { await f.cleanup(); }
});

function paxRecord(key: string, value: string): string {
  const payload = `${key}=${value}\n`;
  let length = Buffer.byteLength(payload) + 3;
  while (Buffer.byteLength(`${length} ${payload}`) !== length) length = Buffer.byteLength(`${length} ${payload}`);
  return `${length} ${payload}`;
}

test("portable backup reads byte-counted Unicode PAX paths with a second metadata record", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "unicode.tar.gz");
    const path = "maibot/data/中文 空格/session.txt";
    const manifest = { format: "maibot-onekey-backup", formatVersion: 1, includedEntries: ["maibot/data"] };
    await writeFile(file, archive([
      { name: "manifest.json", data: JSON.stringify(manifest) },
      { name: "PaxHeader", type: "x", data: paxRecord("path", path) + paxRecord("mtime", "123.5") },
      { name: "fallback.txt", data: "portable UTF-8 data" },
    ]));
    await f.manager.importMaiBotBackup(file);
    expect(await readFile(join(f.data, "中文 空格/session.txt"), "utf8")).toBe("portable UTF-8 data");
  } finally { await f.cleanup(); }
});

test("portable backup refuses duplicate, case-folded, Unicode-normalized and absolute aliases", async () => {
  const f = await fixture();
  try {
    const manifest = { format: "maibot-onekey-backup", formatVersion: 1, includedEntries: ["maibot/data"] };
    const variants = [
      ["maibot/data/a.txt", "maibot/data/a.txt"],
      ["maibot/data/A.txt", "maibot/data/a.txt"],
      ["maibot/data/é.txt", "maibot/data/e\u0301.txt"],
      ["/maibot/data/a.txt"], ["\\maibot\\data\\a.txt"],
      ["maibot/data/a.txt:stream"], ["maibot/data/dir ", "maibot/data/dir/b.txt"],
    ];
    for (const names of variants) {
      const file = join(f.root, "aliases.tar.gz");
      await writeFile(file, archive([{ name: "manifest.json", data: JSON.stringify(manifest) }, ...names.map(name => ({ name, data: "must not replace live data" }))]));
      await expect(f.manager.importMaiBotBackup(file)).rejects.toThrow();
      expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
      expect(await readFile(join(f.config, "fixture.toml"), "utf8")).toBe("original config");
    }
  } finally { await f.cleanup(); }
});

test("portable backup rejects an oversized ordinary entry before reading its declared payload", async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "large.tar.gz");
    await writeFile(file, archive([{ name: "maibot/data/huge.db", declaredSize: 32 * 1024 ** 3 + 512 }]));
    await expect(f.manager.importMaiBotBackup(file)).rejects.toThrow("解包上限");
    expect(await readFile(join(f.data, "fixture.txt"), "utf8")).toBe("original data");
  } finally { await f.cleanup(); }
});

test("raw SQLite import refuses source or target sidecars before modifying either database", async () => {
  const f = await fixture();
  try {
    const source = join(f.root, "source.db"), target = join(f.data, "MaiBot.db");
    await writeFile(source, "source database"); await writeFile(target, "target database");
    for (const file of [source + "-wal", source + "-shm", source + "-journal", target + "-wal", target + "-shm", target + "-journal"]) {
      await writeFile(file, "must be preserved");
      await expect(f.manager.importMaiBotDatabase(source)).rejects.toThrow("SQLite");
      expect(await readFile(source, "utf8")).toBe("source database");
      expect(await readFile(target, "utf8")).toBe("target database");
      expect(await readFile(file, "utf8")).toBe("must be preserved");
      await rm(file);
    }
  } finally { await f.cleanup(); }
});

test("raw DB schema mismatch is rejected before backing up or replacing a target", async () => {
  const f = await fixture();
  try {
    // Header-only negative fixture, deliberately not a real SQLite database.
    const header = (version: number) => { const b = Buffer.alloc(100); b.write("SQLite format 3\0"); b.writeUInt32BE(version, 60); return b; };
    const source = join(f.root, "newer.db"), target = join(f.data, "MaiBot.db");
    await writeFile(source, header(48)); await writeFile(target, header(46));
    await expect(f.manager.importMaiBotDatabase(source)).rejects.toThrow("schema");
    expect(await readFile(target)).toEqual(header(46));
    expect((await readdir(f.data)).filter(name => name.includes(".bak."))).toEqual([]);
  } finally { await f.cleanup(); }
});
