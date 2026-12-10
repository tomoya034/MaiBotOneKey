import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertMacWorkspaceCandidate, type ManagedWorkspaceBot } from "./macos-workspace-layout";
import { writeUpdateJson } from "./update-json";

type MigrationBackupEntry = { path: string; backup: string | null };

/** Upstream Core1.4.3 workspace_migration.py records absolute paths in its own
 * config backup manifests. Rewrite only that reviewed format before a candidate
 * is moved; never replace arbitrary strings in user config or plugin files.
 * Historical paths already naming the final root are valid and unchanged.
 */
export function planWorkspaceBackupRelocation(candidate: string, target: string, bots: readonly ManagedWorkspaceBot[], input: unknown): MigrationBackupEntry[] {
  candidate = resolve(candidate); target = resolve(target);
  if (candidate === target || !Array.isArray(input) || !input.length || input.length > 5000) throw new Error("工作区迁移备份格式无效，未修改清单");
  const botPaths = bots.map(bot => relative(candidate, bot.root));
  if (!bots.length || botPaths.some((path, index) => !/^[a-f0-9]{32}$/u.test(bots[index].id) || (path !== "" && path !== join("bots", bots[index].id)))) throw new Error("Bot 不在工作区快照范围内");
  const seen = new Set<string>();
  return input.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "backup,path") throw new Error("工作区迁移备份字段尚未受支持");
    const entry = value as MigrationBackupEntry;
    if (typeof entry.path !== "string" || /[\u0000-\u001f\u007f]/u.test(entry.path) || !isAbsolute(entry.path) || resolve(entry.path) !== entry.path || (entry.backup !== null && entry.backup !== `${index}.toml`)) throw new Error("工作区迁移备份路径无效");
    let name = relative(candidate, entry.path);
    if (isAbsolute(name) || name === ".." || name.startsWith(".." + sep)) name = relative(target, entry.path);
    const hostConfig = [join("host", "config.toml"), join("host", "model_catalog.toml")].includes(name);
    const botConfig = botPaths.some(bot => {
      const path = relative(join(bot, "config"), name);
      return ["bot_config.toml", "model_config.toml"].includes(path) || /^versions\/model\/[^/\\]+\.toml$/u.test(path);
    });
    if (isAbsolute(name) || name === ".." || name.startsWith(".." + sep) || (!hostConfig && !botConfig) || seen.has(name)) throw new Error("迁移备份引用未经审查或重复的资料路径，已停止切换");
    seen.add(name);
    return { path: join(target, name), backup: entry.backup };
  });
}

async function optionalInfo(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
}

/** Call before invoking Core on an existing workspace copy. Core's pending
 * config journal contains absolute write destinations; replaying a copied
 * journal could otherwise change the live root. Pending official ZIP imports
 * must likewise finish/recover in the original Core before copying its data.
 * Never guess or rewrite either transaction's contents here.
 */
export async function assertNoPendingWorkspaceConfig(root: string): Promise<void> {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error("工作区根目录不是独立资料夹");
  const host = join(root, "host"), info = await optionalInfo(host);
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("宿主资料目录不是独立资料夹");
  if (await optionalInfo(join(host, "model-config-transaction.json"))) throw new Error("宿主仍有未完成的配置事务，已停止更新；请先由原环境完成恢复。不会在副本中重播指向原资料的写入。");
  const assertImportFinished = async (bot: string): Promise<void> => {
    for (const path of [join(bot, "temp"), join(bot, "temp", "data-import")]) {
      const info = await optionalInfo(path);
      if (!info) return;
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Bot 导入恢复目录被重定向，未开始更新或复制资料。");
    }
    if (await optionalInfo(join(bot, "temp", "data-import", "transaction.json"))) {
      throw new Error("Bot 仍有进行中或未恢复的官方 ZIP 导入事务，已停止更新或复制资料；请等待导入完成，若曾中断则先启动原 Core 恢复。");
    }
  };
  // A Host can drain by force after the stop deadline. Never snapshot its
  // partially applied import and let a different Core replay the old journal.
  await assertImportFinished(root); // retained in-place legacy Bot
  const bots = join(root, "bots"), botsInfo = await optionalInfo(bots);
  if (!botsInfo) return;
  if (botsInfo.isSymbolicLink() || !botsInfo.isDirectory()) throw new Error("Bot 目录被重定向，未开始更新或复制资料。");
  const entries = await readdir(bots);
  if (entries.length > 10000) throw new Error("Bot 目录数量超过安全检查范围，未开始更新或复制资料。");
  for (const id of entries.filter(name => /^[a-f0-9]{32}$/u.test(name))) {
    const bot = join(bots, id), info = await lstat(bot);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Bot 目录被重定向，未开始更新或复制资料。");
    await assertImportFinished(bot);
  }
}

export async function relocateWorkspaceMigrationBackups(candidate: string, target: string, bots: readonly ManagedWorkspaceBot[]): Promise<number> {
  await assertMacWorkspaceCandidate(candidate);
  await assertNoPendingWorkspaceConfig(candidate);
  const targetInfo = await lstat(target);
  if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) throw new Error("工作区目标不是独立资料夹");
  const logicalCandidate = resolve(candidate);
  candidate = await realpath(candidate); target = await realpath(target);
  bots = bots.map(bot => ({ ...bot, root: join(candidate, relative(logicalCandidate, resolve(bot.root))) }));
  const backups = join(candidate, "host", "backups"), info = await optionalInfo(backups);
  if (!info) return 0;
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("宿主迁移备份目录被重定向");
  const plans: Array<{ path: string; entries: MigrationBackupEntry[] }> = [];
  for (const name of (await readdir(backups)).sort()) {
    // Other upstream backup formats are preserved, never interpreted or edited.
    if (!name.startsWith("workspace-migration-")) continue;
    if (!/^workspace-migration-[a-f0-9]{32}$/u.test(name)) throw new Error("宿主迁移备份目录格式不受支持");
    const directory = join(backups, name), directoryInfo = await lstat(directory);
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) throw new Error("宿主迁移备份目录被重定向");
    const path = join(directory, "manifest.json"), manifestInfo = await lstat(path);
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile() || manifestInfo.size > 1024 * 1024) throw new Error("宿主迁移备份清单无效");
    const entries = planWorkspaceBackupRelocation(candidate, target, bots, JSON.parse(await readFile(path, "utf8")));
    for (const entry of entries) if (entry.backup !== null) {
      const backupInfo = await lstat(join(directory, entry.backup));
      if (backupInfo.isSymbolicLink() || !backupInfo.isFile()) throw new Error("宿主迁移备份内容缺失或被重定向");
    }
    plans.push({ path, entries });
  }
  // Validate every manifest and backup file before writing any of them. Each
  // atomic rewrite is idempotent if validation is interrupted between files.
  for (const plan of plans) await writeUpdateJson(plan.path, plan.entries);
  return plans.length;
}
