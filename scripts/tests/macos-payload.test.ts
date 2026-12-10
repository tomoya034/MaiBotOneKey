import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import dashboardWheels from "../../resources/macos/dashboard/sanitized-wheels.json";
const require = createRequire(import.meta.url);
const config = require("../release/macos/config.cjs");

test("Mac profile has its own payload allowlist and does not extend Windows/global resources", () => {
  expect(config.extends).toBeNull();
  expect(config.extraResources.map((item: { to: string }) => item.to)).toEqual([
    "macos-update/policy-trust.json", "macos-update/compatibility.json", "macos-update/verify-instance.py", "macos-update/verify-workspace.py", "macos-update/scan-dashboard-wheel.py", "macos-update/import-data.py", "macos-update/host-entry.py", "macos-update/dashboard",
    "maibot", "icon.png", "tray-icon.png", "app-icons", "runtime/python", "runtime/git", "runtime/git-runtime.json", "runtime/manifest.json", "runtime/node-pty-native.json", "runtime/electron-runtime.json", "LICENSE-OneKey.txt", "THIRD_PARTY_NOTICES.md", "PixelifySans-OFL.txt",
  ]);
  expect(config.extraResources.some((item: { from: string }) => /napcat|SnowLuma|bundled-plugins/u.test(item.from))).toBe(false);
  expect(config.extraResources.find((item: {to:string}) => item.to === "macos-update/dashboard").filter).toEqual([
    "sanitized-wheels.json", "provenance.json", ...Object.values(dashboardWheels).map(wheel => wheel.filename),
  ]);
  expect(config.mac.identity).toBe("-");
  expect(config.mac.notarize).toBe(false);
  expect(JSON.parse(readFileSync("package.json", "utf8")).build.win.target).toBe("nsis");
});
