import { expect, test } from "bun:test";
import { instanceRelaunchOptions } from "../../src/main/services/instance-relaunch";

const mac = { platform: "darwin" as const, packaged: true, bundleRoot: "/Applications/MaiBot OneKey.app", execPath: "/Applications/MaiBot OneKey.app/Contents/MacOS/MaiBot OneKey", argv: ["exe", "--inspect=0.0.0.0:9229", "--onekey-instance-relaunch"] };
test("packaged Mac restarts the exact bundle through Launch Services after exit, without inheriting debug switches", () => {
  expect(instanceRelaunchOptions(mac)).toEqual({ execPath: "/usr/bin/open", args: ["-n", mac.bundleRoot, "--args", "--onekey-instance-relaunch"] });
});
test("invalid or mismatched Mac bundle cannot become a relaunch target", () => {
  for (const bundleRoot of [undefined, "relative.app", "/Applications/Other.app", "/Applications/MaiBot OneKey.app/Contents"]) {
    expect(() => instanceRelaunchOptions({ ...mac, bundleRoot })).toThrow("取消自动重启");
  }
});
test("Windows and development restarts keep upstream arguments with one instance marker", () => {
  for (const input of [{ ...mac, platform: "win32" as const }, { ...mac, packaged: false }]) {
    expect(instanceRelaunchOptions(input)).toEqual({ args: ["--inspect=0.0.0.0:9229", "--onekey-instance-relaunch"] });
  }
});
