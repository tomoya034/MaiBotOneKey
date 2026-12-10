import { expect, test } from "bun:test";
import { retainHostDashboardSession } from "../../src/renderer/src/lib/host-dashboard-session";
import type { ServiceDescriptor } from "../../src/shared/contracts";
const host={managed:true,hostTransfersCoordinated:true,status:"running",health:"checking",pid:123,cwd:"/owned/Core"} as ServiceDescriptor;
test("official Bot export maintenance retains an already-ready Host Dashboard without changing backend health",()=>{
  let session=retainHostDashboardSession(undefined,host);expect(session).toBeUndefined();
  session=retainHostDashboardSession(session,{...host,health:"ready"});expect(session).toBeDefined();
  expect(retainHostDashboardSession(session,host)).toBe(session);
  const unavailable={...host,health:"unreachable" as const};
  expect(retainHostDashboardSession(session,unavailable)).toBe(session);expect(unavailable.health).toBe("unreachable");
});
test("stops, replaced Host processes, instance changes and uncoordinated services cannot inherit a ready Dashboard",()=>{
  const session=retainHostDashboardSession(undefined,{...host,health:"ready"});
  for(const change of [{status:"stopping"},{pid:124},{cwd:"/other/Core"},{managed:false},{hostTransfersCoordinated:false}]){
    expect(retainHostDashboardSession(session,{...host,...change} as ServiceDescriptor)).toBeUndefined();
  }
});
