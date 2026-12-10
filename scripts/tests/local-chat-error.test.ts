import {expect,test} from 'bun:test';
import {localChatErrorMessage} from '../../src/renderer/src/lib/local-chat-error';

test('update WebSocket failures keep their cause, paired recovery and guidance',()=>{
 const detail="Error invoking remote method 'modules:updateMaibot': Error: 新版实际启动验证失败，已恢复旧环境与配对资料快照。\n失败原因：实际 Core WebSocket 连线失败\n处理方法：请检查运行日志。";
 expect(localChatErrorMessage(new Error(detail))).toBe(detail);
 expect(localChatErrorMessage('Core diagnostic ECONNREFUSED')).toBe('Core diagnostic ECONNREFUSED');
});

test('local-chat connection errors still explain readiness',()=>{
 expect(localChatErrorMessage(new Error("Error invoking remote method 'localChat:connect': ECONNREFUSED"))).toContain('请稍等');
 expect(localChatErrorMessage('连接 MaiBot 简单聊聊超时')).toContain('请稍等');
});
