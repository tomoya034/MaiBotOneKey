import { expect, test } from "bun:test";
import { createWebuiSessionSync, loopbackWebuiOrigin } from "../../src/main/services/webui-session";

test("Host restart refreshes Electron's cookie even when endpoint and password are unchanged", async () => {
  const written:Array<{name:string;value:string;url:string}>=[];
  let cookie={name:'maibot_host_session_abcdef',value:'synthetic-first'};
  const sync=createWebuiSessionSync(()=>({cookies:{set:async(value:any)=>{written.push(value);}}} as never),async()=>({url:'http://127.0.0.1:18743',token:'synthetic-only',cookie}));
  await sync();await sync();cookie={...cookie,value:'synthetic-after-restart'};await sync();
  expect(written.map(x=>x.value)).toEqual(['synthetic-first','synthetic-after-restart']);
  expect(written.every(x=>x.name===cookie.name&&x.url==='http://127.0.0.1:18743')).toBe(true);
});

test("credential injection accepts loopback only, with exact origin", () => {
  for (const url of ["http://localhost:8000/x", "http://127.0.0.2:9000", "http://[::1]:8000"]) {
    expect(loopbackWebuiOrigin(url)).toBe(new URL(url).origin);
  }
  for (const url of ["file:///tmp/x", "http://example.com", "http://localhost.example.com", "http://u:p@localhost"]) {
    expect(loopbackWebuiOrigin(url)).toBeUndefined();
  }
});

test("session sync serializes instance/password changes, deduplicates and recovers from failure", async () => {
  const writes: string[] = [];
  let fail = true;
  let state = { url: "http://127.0.0.1:8000", token: "測試" };
  const sync = createWebuiSessionSync(() => ({ cookies: { set: async (cookie: { value: string }) => {
    if (fail) { fail = false; throw new Error("fixture"); } writes.push(cookie.value);
  } } as never }), async () => ({ ...state }));
  await expect(sync()).rejects.toThrow("fixture");
  await Promise.all([sync(), sync()]);
  expect(writes).toEqual(['"%E6%B8%AC%E8%A9%A6"']);
  state.token = "literal%=x"; await sync();
  expect(writes.at(-1)).toBe('"literal%=x"');
  state.url = "http://example.com:8000"; state.token = "remote"; await sync();
  expect(writes).toHaveLength(2);
});
