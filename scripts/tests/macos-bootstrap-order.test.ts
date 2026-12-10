import { expect, test } from "bun:test";
import { prepareMacRuntime } from "../../src/main/services/macos-bootstrap-order";

test("existing and fresh profiles configure browser storage synchronously before readiness", async () => {
  for (const kind of ["existing", "fresh"]) {
    const calls: string[] = [];
    const result = prepareMacRuntime({
      configure: (_choose, browser) => { expect(browser).toBe(true); calls.push(kind); return kind; },
      whenReady: async () => { throw Error("Unnecessary ready wait"); },
      chooseLegacy: () => { throw Error("Unexpected migration"); },
      relaunch: () => { throw Error("Unexpected relaunch"); },
      exit: () => { throw Error("Unexpected exit"); },
    });
    expect(calls).toEqual([kind]); // Before yielding the first event-loop tick.
    expect(await result).toBe(kind);
  }
});

test("legacy native selection waits for ready and relaunches without late browser initialization", async () => {
  const calls: string[] = []; let ready = false;
  const result = await prepareMacRuntime({
    configure: (choose, browser) => {
      calls.push(`configure:${browser}`);
      expect(browser).toBe(!ready);
      choose(["old-profile"]); return "selected-profile";
    },
    whenReady: async () => { ready = true; calls.push("ready"); },
    chooseLegacy: roots => { expect(ready).toBe(true); expect(roots).toEqual(["old-profile"]); calls.push("choose"); return roots[0]; },
    relaunch: () => { calls.push("relaunch"); }, exit: () => { calls.push("exit"); },
  });
  expect(result).toBeNull();
  expect(calls).toEqual(["configure:true", "ready", "configure:false", "choose", "relaunch", "exit"]);
});

test("damaged registry does not turn into a fresh profile or retry after ready", async () => {
  await expect(prepareMacRuntime({
    configure: () => { throw Error("damaged registry"); },
    whenReady: async () => { throw Error("must not wait/retry"); },
    chooseLegacy: () => undefined,
    relaunch: () => { throw Error("must not relaunch"); }, exit: () => { throw Error("must not exit success"); },
  })).rejects.toThrow("damaged registry");
});

test("cancelled legacy dialog never relaunches or initializes browser storage after ready", async () => {
  let browserInitializations = 0;
  let relaunches = 0;
  await expect(prepareMacRuntime({
    configure: (choose, browser) => {
      choose(["old-profile"]);
      if (browser) browserInitializations++;
      return "unused";
    },
    whenReady: async () => {}, chooseLegacy: () => { throw Error("cancelled"); },
    relaunch: () => { relaunches++; }, exit: () => { throw Error("must not exit success"); },
  })).rejects.toThrow("cancelled");
  expect(browserInitializations).toBe(0);
  expect(relaunches).toBe(0);
});
