import { lstatSync } from "node:fs";
import { join } from "node:path";

/** API1 owns only config/data/plugins. A stale or lost deployment record must
 * never make host credentials, a Bot registry, or moved Bot data look disposable.
 * lstat deliberately notices dangling links without inspecting their targets.
 */
export function macSingleBotLayoutProblem(root: string): string | undefined {
  for (const name of ["host", "bots", "MOVED_TO_WORKSPACE.txt"]) {
    const path = join(root, name);
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    return `发现宿主工作区资料，当前 App 无法完整备份或恢复此格式，已阻止启动、更新与修复。请保留整个目录，使用支持此工作区的 OneKey App。\n工作区标记：${path}`;
  }
  return undefined;
}

export function assertMacSingleBotLayout(root: string): void {
  const problem = macSingleBotLayoutProblem(root);
  if (problem) throw new Error(problem);
}
