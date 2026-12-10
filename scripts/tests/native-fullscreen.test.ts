import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { setNativeFullscreen, WindowOperationQueue } from "../../src/main/native-fullscreen";
import { clampWindowBounds } from "../../src/main/window-bounds-store";

test("rapid native mode changes wait for each Cocoa completion event", async () => {
  const events: string[] = [];
  let fullscreen = false;
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFullScreen: () => fullscreen,
    setFullScreen: (enabled: boolean) => {
      events.push(`requested:${enabled}`);
      setTimeout(() => { fullscreen = enabled; events.push(`completed:${enabled}`); window.emit(enabled ? "enter-full-screen" : "leave-full-screen"); }, 5);
    },
  });
  const queue = new WindowOperationQueue();
  await Promise.all([true, false, true, false].map(mode => queue.run(() => setNativeFullscreen(window as unknown as BrowserWindow, mode))));
  expect(events).toEqual(["requested:true", "completed:true", "requested:false", "completed:false", "requested:true", "completed:true", "requested:false", "completed:false"]);
  expect(window.listenerCount("enter-full-screen") + window.listenerCount("leave-full-screen") + window.listenerCount("closed")).toBe(0);
});

test("timeout and destruction release listeners and do not poison the operation queue", async () => {
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFullScreen: () => false, setFullScreen: () => {} });
  const queue = new WindowOperationQueue();
  await expect(queue.run(() => setNativeFullscreen(window as unknown as BrowserWindow, true, 5))).rejects.toThrow("timed out");
  expect(window.listenerCount("enter-full-screen")).toBe(0);
  const pending = setNativeFullscreen(window as unknown as BrowserWindow, true);
  window.emit("closed");
  await expect(pending).rejects.toThrow("closed");
  expect(await queue.run(() => 7)).toBe(7);
});

test("restored bounds are visible on Retina, negative-coordinate and smaller displays", () => {
  expect(clampWindowBounds({ x: -1500, y: 100, width: 1200, height: 720 }, { x: -1920, y: 0, width: 1920, height: 1080 })).toEqual({ x: -1500, y: 100, width: 1200, height: 720 });
  expect(clampWindowBounds({ x: -1500, y: -500, width: 2000, height: 1400 }, { x: 0, y: 25, width: 900, height: 600 })).toEqual({ x: 0, y: 25, width: 900, height: 600 });
  for (const bad of [null, {}, { x: NaN, y: 0, width: 1000, height: 700 }, { x: 0, y: 0, width: -1, height: 700 }])
    expect(clampWindowBounds(bad, { x: 0, y: 0, width: 1440, height: 900 })).toBeUndefined();
});
