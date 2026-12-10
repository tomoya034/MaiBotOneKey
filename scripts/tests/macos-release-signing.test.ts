import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const signer = require("../release/macos/sign-release.cjs");
const qaSigner = require("../release/macos/sign-qa.cjs");
const plist = require("plist");
const app = join(tmpdir(), "Synthetic-signing.app");
const profile = resolve("scripts/release/macos/config-release.cjs");
const fixture = { CSC_NAME: "Synthetic Publisher", APPLE_TEAM_ID: "A1B2C3D4E5" };

test("internal Beta RC keeps the product identity and uses a separate manual-update build", () => {
  const alpha = require("../release/macos/config.cjs");
  const beta = require("../release/macos/config-beta-rc.cjs");
  expect(beta.appId).toBe(alpha.appId);
  expect(beta.extraMetadata.version).toBe("0.1.0-beta.6");
  expect(beta.directories.output).not.toBe(alpha.directories.output);
  expect(beta.mac).toMatchObject({ identity: "-", hardenedRuntime: false, notarize: false,
    extendInfo: { CFBundleShortVersionString: beta.buildVersion } });
  expect(beta.mac.extendInfo).not.toHaveProperty("OneKeyUpdateFeedURL");
  expect(beta.mac.extendInfo).not.toHaveProperty("LSEnvironment");
  expect(beta.publish).toBeNull();
});

function loadProfile(env: Record<string, string>) {
  const script = `try {
    const c = require(${JSON.stringify(profile)});
    console.log(JSON.stringify({ force: c.forceCodeSigning, hardened: c.mac.hardenedRuntime,
      type: c.mac.type, notarize: c.mac.notarize, publish: c.publish, signer: typeof c.mac.sign }));
  } catch (e) { console.log(JSON.stringify({ error: e.message })); process.exitCode = 2; }`;
  // No inherited Apple identity, credential, certificate or keychain variables.
  const result = spawnSync(process.execPath, ["-e", script], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, result: JSON.parse(result.stdout) };
}

test("release profile refuses missing identity, ad-hoc identity and missing notarization before building", () => {
  expect(loadProfile({}).code).toBe(2);
  expect(loadProfile({ ...fixture, CSC_NAME: "-", APPLE_KEYCHAIN_PROFILE: "synthetic-profile" }).code).toBe(2);
  expect(loadProfile({ ...fixture, CSC_NAME: "Developer ID Application:", APPLE_KEYCHAIN_PROFILE: "synthetic-profile" }).code).toBe(2);
  expect(loadProfile({ ...fixture, CSC_NAME: "Developer ID Application: -", APPLE_KEYCHAIN_PROFILE: "synthetic-profile" }).code).toBe(2);
  expect(loadProfile({ ...fixture, APPLE_TEAM_ID: "invalid", APPLE_KEYCHAIN_PROFILE: "synthetic-profile" }).code).toBe(2);
  expect(loadProfile(fixture).result.error).toContain("notarization credentials");
});

test("signed candidate uses one numeric updater version and opts into native downgrade prevention", () => {
  const script = `const c = require(${JSON.stringify(profile)});
    console.log(JSON.stringify({ version: c.extraMetadata.version, build: c.buildVersion,
      short: c.mac.extendInfo.CFBundleShortVersionString,
      preventDowngrades: c.mac.extendInfo.ElectronSquirrelPreventDowngrades }));`;
  const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8",
    env: { PATH: process.env.PATH, ...fixture, APPLE_KEYCHAIN_PROFILE: "synthetic-profile" } });
  expect(child.status).toBe(0);
  const candidate = JSON.parse(child.stdout);
  expect(candidate.build).toMatch(/^\d+\.\d+\.\d+$/);
  expect(candidate.version).toBe(candidate.build);
  expect(candidate.short).toBe(candidate.build);
  expect(candidate.preventDowngrades).toBe(true);
});

test("only an explicit credential-free HTTPS feed is pinned into a signed candidate", () => {
  const script = `try { const c = require(${JSON.stringify(profile)});
    console.log(JSON.stringify({ feed: c.mac.extendInfo.OneKeyUpdateFeedURL,
      team: c.mac.extendInfo.OneKeyUpdateTeamID, mode: c.mac.extendInfo.OneKeyUpdateMode, publish: c.publish }));
  } catch(e) { console.log(JSON.stringify({ error:e.message })); process.exitCode = 2; }`;
  const inspect = (feed?: string) => {
    const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { PATH: process.env.PATH,
      ...fixture, APPLE_KEYCHAIN_PROFILE: "synthetic-profile", ...(feed ? { ONEKEY_MACOS_UPDATE_FEED: feed } : {}) } });
    return { code: child.status, result: JSON.parse(child.stdout) };
  };
  expect(inspect()).toEqual({ code: 0, result: { publish: null } });
  expect(inspect("https://publisher.example.invalid/mac-arm64/RELEASES.json")).toEqual({ code: 0,
    result: { feed: "https://publisher.example.invalid/mac-arm64/RELEASES.json", team: fixture.APPLE_TEAM_ID, mode: "signed-auto", publish: null } });
  for (const feed of ["http://publisher.example.invalid/feed", "file:///tmp/feed.json", "invalid",
    "https://user:password@publisher.example.invalid/feed", "https://publisher.example.invalid/feed?token=value", "https://publisher.example.invalid/feed#token"]) {
    expect(inspect(feed).code).toBe(2);
  }
});

test("complete credential methods resolve only a signed, notarized candidate with publication disabled", () => {
  for (const env of [
    { APPLE_KEYCHAIN_PROFILE: "synthetic-profile" },
    { APPLE_ID: "synthetic@example.invalid", APPLE_APP_SPECIFIC_PASSWORD: "synthetic-value" },
    { APPLE_API_KEY: "/synthetic/key.p8", APPLE_API_KEY_ID: "synthetic-id", APPLE_API_ISSUER: "synthetic-issuer" },
  ]) {
    expect(loadProfile({ ...fixture, ...env })).toEqual({ code: 0,
      result: { force: true, hardened: true, type: "distribution", notarize: true, publish: null, signer: "function" } });
  }
});

test("partial higher-priority credential sets fail rather than falling through to another method", () => {
  expect(loadProfile({ ...fixture, APPLE_ID: "synthetic@example.invalid", APPLE_KEYCHAIN_PROFILE: "synthetic-profile" }).result.error)
    .toContain("Complete the Apple ID");
  expect(loadProfile({ ...fixture, APPLE_API_KEY_ID: "synthetic-id", APPLE_KEYCHAIN_PROFILE: "synthetic-profile" }).result.error)
    .toContain("Complete the App Store Connect");
});

test("Python exception stays within its exact runtime subtree and other signing options survive", () => {
  const defaults = { hardenedRuntime: false, timestamp: "synthetic-timestamp", requirements: "synthetic-requirement" };
  for (const file of ["bin/python3.13", "lib/python3.13/lib-dynload/_ssl.so"]) {
    const options = signer.optionsForFile(app, join(app, "Contents/Resources/runtime/python", file), defaults);
    expect(options).toMatchObject({ hardenedRuntime: true, timestamp: defaults.timestamp, requirements: defaults.requirements });
    expect(options.entitlements).toEndWith("entitlements-python.plist");
  }
  for (const file of ["", "Contents/MacOS/MaiBot OneKey", "Contents/Frameworks/Renderer.app", "Contents/Resources/app.asar.unpacked/node_modules/node-pty/spawn-helper", "Contents/Resources/runtime/python-extra/bin/other"]) {
    expect(signer.optionsForFile(app, join(app, file)).entitlements).toEndWith("entitlements-electron.plist");
  }
  expect(() => signer.optionsForFile(app, join(app, "../unrelated-user-file"))).toThrow("outside the candidate App");
});

test("entitlements contain only each runtime's required exception and no debug grant", () => {
  const electron = plist.parse(readFileSync(resolve("scripts/release/macos/entitlements-electron.plist"), "utf8"));
  const python = plist.parse(readFileSync(resolve("scripts/release/macos/entitlements-python.plist"), "utf8"));
  expect(electron).toEqual({ "com.apple.security.cs.allow-jit": true });
  expect(python).toEqual({ "com.apple.security.cs.disable-library-validation": true });
  expect(plist.parse(readFileSync(resolve("scripts/release/macos/entitlements-native.plist"), "utf8"))).toEqual({});
});

test("portable Git receives no JIT or Python library exception", () => {
  for (const file of ["bin/git", "libexec/git-core/git-remote-http"]) {
    expect(signer.optionsForFile(app, join(app, "Contents/Resources/runtime/git", file)).entitlements).toEndWith("entitlements-native.plist");
  }
  expect(signer.optionsForFile(app, join(app, "Contents/Resources/runtime/git-extra/bin/other")).entitlements).toEndWith("entitlements-electron.plist");
});

test("ad-hoc QA also removes Git's default Electron grants and preserves other builder settings", async () => {
  const defaults = { hardenedRuntime: false, entitlements: "builder-default.plist", timestamp: "none" };
  expect(qaSigner.optionsForQaFile(app, join(app, "Contents/Resources/runtime/git/bin/git"), defaults))
    .toEqual({ ...defaults, entitlements: resolve("scripts/release/macos/entitlements-native.plist") });
  expect(qaSigner.optionsForQaFile(app, join(app, "Contents/MacOS/MaiBot OneKey"), defaults)).toEqual(defaults);
  expect(() => qaSigner.optionsForQaFile(app, join(app, "../outside"))).toThrow("outside the candidate App");
  await expect(qaSigner({ app, identity: "Synthetic Developer ID" })).rejects.toThrow("explicit ad-hoc identity");
});

test("signer rejects ad-hoc or absent identity before invoking native signing", async () => {
  await expect(signer({ app, identity: "-" })).rejects.toThrow("Developer ID signing requires");
  await expect(signer({ app })).rejects.toThrow("Developer ID signing requires");
});
