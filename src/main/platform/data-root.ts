import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";

function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = resolve(path, "..");
  return parent === path ? path : resolve(canonical(parent), relative(parent, path));
}

/** Explicit QA override only; the upstream persistent registry remains the default. */
export function externalDataRoot(value: string, bundleRoot: string): string {
  const root = resolve(value);
  const diff = relative(canonical(resolve(bundleRoot)), canonical(root));
  if (!isAbsolute(value) || root === parse(root).root || (!isAbsolute(diff) && diff !== ".." && !diff.startsWith(`..${sep}`))) {
    throw new Error("MAIBOT_ONEKEY_DATA_ROOT must be absolute, non-root and outside the app bundle");
  }
  return root;
}
