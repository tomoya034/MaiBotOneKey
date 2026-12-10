import type {ServiceDescriptor,ServiceHealth,ServiceStatus} from '@shared/contracts';

// Match the official launcher's conflict diagnostic to the affected service,
// so an unrelated service error cannot offer a Core configuration repair.
export function corePortConflict(service: Pick<ServiceDescriptor, 'health' | 'port'> | undefined, error: string | null): number | undefined {
 const match = error?.match(/端口\s+(\d+)\s+已被占用/u);
 const port = match ? Number(match[1]) : undefined;
 return service?.health === 'conflict' && port !== undefined && port >= 1 && port <= 65535 && port === service.port ? port : undefined;
}
const labels:Record<ServiceStatus,string>={stopped:'已停止',starting:'正在启动',running:'运行中',stopping:'正在停止',error:'启动或运行出错'};
export function serviceHealthLabel(status?:ServiceStatus,health?:ServiceHealth):string {
 if(status==='running'&&health==='unreachable')return '健康检查未通过（程序仍在运行）';
 if(status==='running'&&(health==='checking'||health==='unknown'))return '正在检查服务';
 return status?labels[status]:'未就绪';
}
export function serviceFailureDetail(service?:Pick<ServiceDescriptor,'status'|'health'|'error'|'detail'>):string|undefined {
 if(!service||(service.status!=='error'&&!(service.status==='running'&&service.health==='unreachable')))return;
 return (service.error||service.detail||'服务尚未通过完整健康检查，请查看运行日志。').slice(0,2000);
}
