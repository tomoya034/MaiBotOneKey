import type { ServiceDescriptor } from "@shared/contracts";

/** Host transfer temporarily stops a Bot. Retain the already-ready Dashboard
 * for this exact managed Host session, without promoting its health to ready.
 */
export function retainHostDashboardSession(previous: string | undefined, service?: Pick<ServiceDescriptor,
  "managed" | "hostTransfersCoordinated" | "status" | "health" | "pid" | "cwd">): string | undefined {
  if (!service?.managed || !service.hostTransfersCoordinated || service.status !== "running" || !service.pid) return;
  const key = `${service.cwd}:${service.pid}`;
  return service.health === "ready" || previous === key ? key : undefined;
}
