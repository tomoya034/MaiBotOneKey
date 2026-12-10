import { expect, test } from "bun:test";
import { componentPolicy } from "../../src/main/services/component-policy";

test("macOS Core readiness does not require a messaging payload", () => {
  expect(componentPolicy("darwin")).toMatchObject({ coreOnly: true, requiresProtocol: false, protocolSupport: "unsupported" });
});

test("Windows keeps its protocol installation policy", () => {
  expect(componentPolicy("win32")).toMatchObject({ coreOnly: false, requiresProtocol: true, protocolSupport: "supported" });
});
