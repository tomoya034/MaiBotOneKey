import { expect, test } from "bun:test";
import { presentPrimaryWindow, preserveInstanceWindowTitle } from "../../src/main/window-presentation";
import { EventEmitter } from "node:events";

test("renderer title navigation cannot erase the named macOS instance or a subsequent GUI rename", () => {
  const window = new EventEmitter();
  let title = "MaiBot OneKey · TEST";
  preserveInstanceWindowTitle(window);
  const navigate = () => {
    let prevented = false;
    window.emit("page-title-updated", { preventDefault: () => { prevented = true; } }, "MaiBot OneKey");
    if (!prevented) title = "MaiBot OneKey";
  };
  navigate();
  expect(title).toBe("MaiBot OneKey · TEST");
  title = "MaiBot OneKey · Renamed TEST";
  navigate();
  expect(title).toBe("MaiBot OneKey · Renamed TEST");
});

test("macOS requested presentation unhides and activates the app, not only its window", () => {
  let hidden = true, active = false, minimized = true, visible = false, focused = false;
  const window = {
    isMinimized: () => minimized,
    restore: () => { minimized = false; },
    show: () => { visible = true; },
    focus: () => { focused = active && visible && !minimized; },
  };
  presentPrimaryWindow(window, {
    show: () => { hidden = false; },
    focus: options => { expect(options.steal).toBe(true); active = true; focused = visible && !minimized; },
  });
  expect({ hidden, active, minimized, visible, focused }).toEqual({ hidden: false, active: true, minimized: false, visible: true, focused: true });
});

test("ordinary window focus keeps the existing non-macOS path and does not restore a normal window", () => {
  let visible = false, focused = false;
  presentPrimaryWindow({
    isMinimized: () => false,
    restore: () => { throw Error("normal window must not be restored"); },
    show: () => { visible = true; },
    focus: () => { focused = visible; },
  });
  expect({ visible, focused }).toEqual({ visible: true, focused: true });
});
