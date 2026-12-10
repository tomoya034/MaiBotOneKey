import { expect, test } from "bun:test";
import { resolve, join, parse } from "node:path";
import { externalDataRoot } from "../../src/main/platform/data-root";

test("isolated QA never writes anywhere inside the signed bundle", () => {
  const bundle = resolve("Test.app");
  for (const root of [bundle, join(bundle, "Contents/MacOS/data"), join(bundle, "Contents/Resources/data"), "relative-data", parse(bundle).root]) {
    expect(() => externalDataRoot(root, bundle)).toThrow("outside the app bundle");
  }
  expect(externalDataRoot(resolve("isolated-data"), bundle)).toBe(resolve("isolated-data"));
});
