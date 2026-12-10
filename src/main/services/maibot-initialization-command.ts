/** Shared official initialization selection, extracted without changing its
 * behavior from Mai-with-u/MaiBotOneKey 34d895e, deployment manager.
 * Core owns creation/adoption and registry formats on every platform.
 */
export function initializationCommand(version: string, root: string): string[] {
  const [major, minor] = version.split(".").map(Number);
  const command = major > 1 || (major === 1 && minor >= 4) ? ["host", "list"] : ["init"];
  return ["-I", "-m", "src.cli.tool", ...command, "--directory", root];
}
