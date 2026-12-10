import { expect, test } from "bun:test";
import { webuiSessionCookie } from "../../src/main/services/webui-session";

test("WebUI cookie retains token punctuation instead of URL encoding it", () => {
  expect(webuiSessionCookie("Test+Token/=100%?#&"))
    .toBe('maibot_session="Test+Token/=100%?#&"');
});

test("WebUI cookie escapes cookie delimiters and quoted values", () => {
  expect(webuiSessionCookie('test;token,"\\ value'))
    .toBe('maibot_session="test\\073token\\054\\"\\\\\\040value"');
});

test("WebUI cookie escapes control characters instead of injecting headers", () => {
  expect(webuiSessionCookie("token\r\nInjected: value"))
    .toBe('maibot_session="token\\015\\012Injected:\\040value"');
});

test("Unicode Core credentials use its ASCII cookie encoding while literal ASCII percent tokens remain literal", () => {
  const cookie = webuiSessionCookie("測試Test*#@");
  expect(() => new Headers({ Cookie: cookie })).not.toThrow();
  expect(cookie).toBe('maibot_session="%E6%B8%AC%E8%A9%A6Test%2A%23%40"');
  expect(webuiSessionCookie("%E6%B8%ACTest")).toBe('maibot_session="%E6%B8%ACTest"');
});
