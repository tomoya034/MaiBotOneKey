import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { SINGLE_BOT_STATE, WORKSPACE_STATE, type MacSnapshotName } from "./macos-workspace-layout";
import { withMacWorkspaceStopped } from "./macos-workspace-lease";

export type MacStateInventory = { bytes: number; hash: string; present: MacSnapshotName[] };

function assertNames(names: readonly MacSnapshotName[]): void {
  if (![SINGLE_BOT_STATE, WORKSPACE_STATE].some(known => JSON.stringify(known) === JSON.stringify(names))) {
    throw new Error("快照范围不是 App 支持的完整资料格式");
  }
}

async function optionalInfo(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
}

/** Only fixed owned paths are inspected. lstat notices dangling links without
 * following them; system aliases in ancestors such as /var are left alone. */
export async function assertMacTransactionDirectory(root: string, id?: string): Promise<void> {
  if (id !== undefined && !/^[a-zA-Z0-9-]{1,100}$/u.test(id)) throw new Error("更新事务名称无效");
  const parts = [root, join(root, ".onekey"), join(root, ".onekey", "transactions")];
  if (id !== undefined) parts.push(join(root, ".onekey", "transactions", id));
  for (const path of parts) {
    const info = await optionalInfo(path);
    if (!info) return;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`更新资料目录不是独立资料夹，未访问外部资料：${path}`);
  }
}

/** Shared byte inventory for the existing transaction manager. This describes
 * data capability; it does not grant a Core version or policy permission. */
export async function inventoryMacState(root: string, names: readonly MacSnapshotName[]): Promise<MacStateInventory> {
  assertNames(names);
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error("快照根目录不是独立资料夹");
  const hash = createHash("sha256");
  let bytes = 0;
  const present: MacSnapshotName[] = [];
  async function walk(path: string, relative: string): Promise<void> {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`资料包含符号链接，需先审查目标：${path}`);
    if (info.isDirectory()) {
      hash.update(JSON.stringify(["directory", relative]) + "\n");
      for (const name of (await readdir(path)).sort()) await walk(join(path, name), `${relative}/${name}`);
    } else if (info.isFile()) {
      hash.update(JSON.stringify(["file", relative, info.size]) + "\n");
      bytes += info.size;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!(await file.stat()).isFile()) throw new Error(`资料类型在检查期间发生变化：${path}`);
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      } finally { await file.close(); }
    } else throw new Error(`不支持的资料类型：${path}`);
  }
  for (const name of names) {
    const path = join(root, name), info = await optionalInfo(path);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`实例资料不是独立资料夹：${path}`);
    present.push(name);
    await walk(path, name);
  }
  return { bytes, hash: hash.digest("hex"), present };
}

/** Validate the entire snapshot before the first live rename. A missing host
 * credential tree or a symlink must not cause half of a rollback to be applied. */
export async function validateMacSnapshot(root: string, id: string, present: readonly string[], names: readonly MacSnapshotName[]): Promise<void> {
  assertNames(names);
  if (new Set(present).size !== present.length || present.some(name => !names.includes(name as MacSnapshotName))) throw new Error("快照清单包含重复或范围外项目");
  await assertMacTransactionDirectory(root, id);
  const snapshot = join(root, ".onekey", "transactions", id, "snapshot");
  const info = await optionalInfo(snapshot);
  if (!info) { if (!present.length) return; throw new Error("配对资料快照缺失，未修改现有资料"); }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("配对资料快照不是独立资料夹");
  for (const entry of await readdir(snapshot, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" && entry.isFile()) continue;
    if (!present.includes(entry.name)) throw new Error("配对快照包含清单外资料，未修改现有资料");
  }
  const actual = await inventoryMacState(snapshot, names);
  if (present.length !== actual.present.length || present.some(name => !actual.present.includes(name as MacSnapshotName))) throw new Error("配对资料快照不完整，未修改现有资料");
}

/** File operations of the existing manager's paired restore, shared by its
 * fixed data formats. This grants no version/policy permission and never edits
 * the deployment pointer. The caller owns the lease and durable journal phase.
 * Re-entry reconstructs from the original snapshot, retaining interrupted data.
 */
export interface MacSnapshotRestoreHooks {
  validated?: () => Promise<void>;
  restored?: (name: MacSnapshotName) => Promise<void>;
  /** Write the paired deployment pointer/journal while stop leases are held. */
  complete?: () => Promise<void>;
  /** Workspace activation must hold the official live AND prepared Host/Bot
   * leases across every rename. The existing API1 manager still has its own
   * service/update lease and calls the default three-tree file operation.
   */
  withPrepared?: (preparedRoot: string, swap: (assertHeld: () => void) => Promise<void>) => Promise<void>;
}
export async function restoreMacSnapshot(root: string, id: string, present: readonly string[], names: readonly MacSnapshotName[], hooks: MacSnapshotRestoreHooks = {}): Promise<void> {
  await validateMacSnapshot(root, id, present, names);
  await inventoryMacState(root, names);
  const transaction = join(root, ".onekey", "transactions", id);
  const expected = present.length ? await inventoryMacState(join(transaction, "snapshot"), names) : undefined;
  const preparedRoot = join(transaction, `restore-${randomUUID()}`);
  await mkdir(preparedRoot, { mode: 0o700 });
  try {
    // Prepare the whole replacement before the first rename. Its copied lease
    // inodes can then be held as they move into place; leasing only the retired
    // Host would leave the restored Host unlocked during the pointer commit.
    for (const name of names) if (present.includes(name)) await cp(join(transaction, "snapshot", name), join(preparedRoot, name), { recursive: true, errorOnExist: true, force: false });
    if (expected && (await inventoryMacState(preparedRoot, names)).hash !== expected.hash) throw new Error("配对快照在准备期间发生变化，未修改现有资料");
    const swap = async (assertHeld: () => void) => {
      assertHeld();
      // Recheck after an asynchronous stop/lease wait, before changing the
      // durable phase or any live directory. No preserved snapshot is edited.
      await validateMacSnapshot(root, id, present, names);
      if (expected && (await inventoryMacState(join(transaction, "snapshot"), names)).hash !== expected.hash) throw new Error("配对快照在等待停机期间发生变化，未修改现有资料");
      await inventoryMacState(root, names);
      await hooks.validated?.();
      for (const name of names) {
        assertHeld();
        const live = join(root, name);
        if (await optionalInfo(live)) await rename(live, join(transaction, `${name}-interrupted-${randomUUID()}`));
        assertHeld();
        if (present.includes(name)) await rename(join(preparedRoot, name), live);
        await hooks.restored?.(name);
      }
      assertHeld();
      await hooks.complete?.();
      assertHeld();
    };
    if (hooks.withPrepared) await hooks.withPrepared(preparedRoot, swap);
    else await swap(() => {});
  } finally {
    // Only unused copies created by this call. Original snapshots, interrupted
    // live data and all restored trees remain available after a failed attempt.
    await rm(preparedRoot, { recursive: true, force: true });
  }
}

/** The existing manager's workspace file-restore operation, not an alternate
 * updater. A caller must first validate its schema3 journal/version/policy.
 * All Bot leases and both old/new Host inodes remain held through the paired
 * pointer commit; the preserved snapshot is never opened as a live database.
 * API1 does not call this or gain workspace installation permission.
 */
export async function restoreStoppedMacWorkspace(root: string, id: string, present: readonly string[], python: string,
  hooks: Omit<MacSnapshotRestoreHooks, "withPrepared"> & { signal?: AbortSignal; waitMs?: number } = {}): Promise<void> {
  await restoreMacSnapshot(root, id, present, WORKSPACE_STATE, {
    validated: hooks.validated, restored: hooks.restored, complete: hooks.complete,
    withPrepared: (prepared, swap) => withMacWorkspaceStopped([root, prepared], python, lease => swap(() => lease.assertHeld()), { signal: hooks.signal, waitMs: hooks.waitMs }),
  });
}
