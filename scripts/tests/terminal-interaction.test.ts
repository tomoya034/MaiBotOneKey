import { expect, test } from "bun:test";
import { CursorResponder } from "../../src/main/pty/cursor-responder";
import { localTerminalLogPath, shouldCopyTerminalKey, shouldForwardTerminalData } from "../../src/renderer/src/lib/terminal-interaction";

const key = { type: "keydown", key: "c", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
test("history replay cannot send stale CPR into a live child, but user interrupt/paste still work", () => {
  expect(shouldForwardTerminalData("\x1b[7;11R", true)).toBe(false);
  expect(shouldForwardTerminalData("\x1b[?7;11R", true)).toBe(false);
  expect(shouldForwardTerminalData("\x1b[7;11R", false)).toBe(true);
  expect(shouldForwardTerminalData("\x03", true)).toBe(true);
  expect(shouldForwardTerminalData("echo pasted\r", true)).toBe(true);
});
test("Mac Ctrl+C reaches SIGINT, Cmd+C copies; Windows copy does not swallow an unselected interrupt", () => {
  expect(shouldCopyTerminalKey({ ...key, ctrlKey: true }, "darwin", true)).toBe(false);
  expect(shouldCopyTerminalKey({ ...key, metaKey: true }, "darwin", true)).toBe(true);
  expect(shouldCopyTerminalKey({ ...key, ctrlKey: true }, "win32", false)).toBe(false);
  expect(shouldCopyTerminalKey({ ...key, ctrlKey: true }, "win32", true)).toBe(true);
  expect(shouldCopyTerminalKey({ ...key, ctrlKey: true, shiftKey: true }, "win32", false)).toBe(true);
});

test("terminal log links retain POSIX/Windows roots and reject traversal", () => {
  expect(localTerminalLogPath("/Users/測試/Mai Bot", "logs/startup.log")).toBe("/Users/測試/Mai Bot/logs/startup.log");
  expect(localTerminalLogPath("C:\\Mai Bot", "logs/startup.log")).toBe("C:\\Mai Bot\\logs\\startup.log");
  for (const bad of ["logs/../../secret", "logs/..\\secret.log", "logs//x", "other/test.log"])
    expect(localTerminalLogPath("/test", bad)).toBeNull();
});

test("hidden-session CPR uses real UTF-8 cursor state and serialized resize/write geometry", async () => {
  const replies: string[] = [];
  const responder = new CursorResponder(80, 24, data => replies.push(data));
  try {
    responder.write("\x1b[2J\x1b[7;11H", 80, 24);
    responder.write("\x1b[6", 80, 24); // query deliberately split across PTY chunks
    responder.write("n", 80, 24);
    responder.write("\x1b[H你好🌱", 80, 24);
    responder.write("\x1b[6n", 80, 24);
    responder.write("\x1b[10;30H\x1b[6n", 100, 30);
    await responder.flush();
    expect(replies).toEqual(["\x1b[7;11R", "\x1b[1;7R", "\x1b[10;30R"]);
  } finally { responder.dispose(); }
});
