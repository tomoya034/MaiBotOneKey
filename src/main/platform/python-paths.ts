import { join } from "node:path";

/** Selection only, never conversion: a copied Windows venv is not a Mac
 * runtime. Keep Windows' existing search order behind this platform boundary.
 */
export function pythonCandidates(root: string, versionedUnix: readonly string[] = [], platform: NodeJS.Platform = process.platform): string[] {
  const tail = [join(root, "python"), join(root, "bin", "python3"), join(root, "bin", "python")];
  const unix = [...versionedUnix.filter(path => !/\.exe$/iu.test(path)), ...tail];
  return platform === "win32"
    ? [join(root, "python.exe"), join(root, "Scripts", "python.exe"), join(root, "bin", "python.exe"), ...versionedUnix, ...tail]
    : unix;
}
