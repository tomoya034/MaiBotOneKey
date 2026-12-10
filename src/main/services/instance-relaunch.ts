import { dirname, isAbsolute, join, normalize } from "node:path";
import { INSTANCE_RELAUNCH_ARG } from "./development-instances";

/** Relaunch the exact installed Mac bundle through Launch Services after the
 * old process exits. Electron 38's default relauncher spawns the executable
 * directly; this bypasses the bundle launch lifecycle used by Finder/Dock.
 * This is an internal GUI restart, not evidence of a native icon click.
 */
export function instanceRelaunchOptions(input: {
  platform: NodeJS.Platform;
  packaged: boolean;
  bundleRoot?: string;
  execPath: string;
  argv: string[];
}): { execPath?: string; args: string[] } {
  if (input.platform === "darwin" && input.packaged) {
    const root = input.bundleRoot && normalize(input.bundleRoot);
    if (!root || !isAbsolute(root) || !root.endsWith(".app") || dirname(normalize(input.execPath)) !== join(root, "Contents", "MacOS")) {
      throw new Error("无法验证当前 App Bundle，已取消自动重启；现有实例与资料仍保留。");
    }
    // Fixed executable + argument vector: no shell, Bundle ID lookup, PATH
    // lookup, inherited Chromium switches, or arbitrary launch target.
    return { execPath: "/usr/bin/open", args: ["-n", root, "--args", INSTANCE_RELAUNCH_ARG] };
  }
  return { args: [...input.argv.slice(1).filter(arg => arg !== INSTANCE_RELAUNCH_ARG), INSTANCE_RELAUNCH_ARG] };
}
