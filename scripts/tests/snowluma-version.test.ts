import { expect, test } from "bun:test";
import { isSnowLumaUpgradeAvailable } from "../../src/shared/snowluma-version";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSnowLumaVersion } from "../../src/main/services/snowluma-version";

test("SnowLuma upgrade compares numeric versions and prereleases without suggesting downgrades", () => {
  expect(isSnowLumaUpgradeAvailable("1.14.22", "2.0.3")).toBe(true);
  expect(isSnowLumaUpgradeAvailable("2.0.9", "2.0.10")).toBe(true);
  expect(isSnowLumaUpgradeAvailable("v2.0.3", "2.0.3+build")).toBe(false);
  expect(isSnowLumaUpgradeAvailable("2.0.4", "2.0.3")).toBe(false);
  expect(isSnowLumaUpgradeAvailable("2.0.3-dev.9", "2.0.3-dev.10")).toBe(true);
  expect(isSnowLumaUpgradeAvailable("2.0.3-dev.10", "2.0.3")).toBe(true);
  expect(isSnowLumaUpgradeAvailable("2.0.3", "2.0.3-dev.10")).toBe(false);
  expect(isSnowLumaUpgradeAvailable(undefined, "2.0.3")).toBe(false);
  expect(isSnowLumaUpgradeAvailable("2.0.3", "unknown")).toBe(false);
});

test("existing-client version reading retains missing and invalid manifest behavior", async () => {
  const root = await mkdtemp(join(tmpdir(), "maibot-snowluma-version-"));
  try {
    expect(await readSnowLumaVersion(join(root, "missing"))).toBeUndefined();
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "1.14.22" }));
    expect(await readSnowLumaVersion(root)).toBe("1.14.22");
    await writeFile(join(root, "package.json"), "invalid json");
    expect(await readSnowLumaVersion(root)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});
