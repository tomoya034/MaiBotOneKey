import {expect,test} from 'bun:test';
import {corePortConflict,serviceFailureDetail,serviceHealthLabel} from '../../src/renderer/src/lib/service-health-presentation';
test('a live Host with an exited Bot is never presented as ready or as an unexplained wait',()=>{
 const service={status:'running',health:'unreachable',detail:'Bot TEST 启动失败（exit 1）；请检查运行日志'} as const;
 expect(serviceHealthLabel(service.status,service.health)).toContain('健康检查未通过');
 expect(serviceFailureDetail(service)).toContain('exit 1');
});
test('startup checking is distinguished from healthy running, and stale failure text disappears after repair',()=>{
 expect(serviceHealthLabel('running','checking')).toBe('正在检查服务');
 expect(serviceHealthLabel('running','unknown')).toBe('正在检查服务');
 expect(serviceHealthLabel('running','ready')).toBe('运行中');
 expect(serviceFailureDetail({status:'running',health:'ready',error:'stale exit 1'})).toBeUndefined();
});
test('startup errors retain an actionable cause but stopped services do not show stale alarms',()=>{
 expect(serviceFailureDetail({status:'error',health:'unreachable',error:'插件依赖不相容'})).toBe('插件依赖不相容');
 expect(serviceFailureDetail({status:'stopped',health:'unknown',detail:'old failure'})).toBeUndefined();
});

test('Core port repair is offered only for the current service conflict',()=>{
 const service={health:'conflict',port:55342} as const;
 expect(corePortConflict(service,'WebUI 端口 55342 已被占用，请检查进程。')).toBe(55342);
 expect(corePortConflict(service,'QQ 端口 3000 已被占用')).toBeUndefined();
 expect(corePortConflict({...service,health:'ready'},'端口 55342 已被占用')).toBeUndefined();
 expect(corePortConflict(undefined,'端口 55342 已被占用')).toBeUndefined();
 expect(corePortConflict(service,null)).toBeUndefined();
 expect(corePortConflict(service,'Core 启动失败')).toBeUndefined();
 for(const port of [0,65536]) expect(corePortConflict({...service,port},`端口 ${port} 已被占用`)).toBeUndefined();
});
