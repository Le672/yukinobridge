import { definePlugin } from './plugins.js';
import type { PluginManager } from './plugins.js';
import { segment } from './protocol.js';

export function builtin(manager: PluginManager) {
  return definePlugin({ id: 'essentials', name: '基础命令', version: '0.1.0', setup(ctx) {
    ctx.command('ping', '检查机器人是否响应', async c => { await c.reply([segment.text('pong · YukinoBridge 在线')]); });
    ctx.command('help', '列出可用命令', async c => {
      const lines = manager.commands().filter(v => !v.ownerOnly || c.isOwner).map(v => `/${v.name}  ${v.description}`);
      await c.reply([segment.text(`YukinoBridge\n${lines.join('\n')}`)]);
    });
    ctx.command('echo', '原样回复纯文本', async c => {
      if (c.text) await c.reply([segment.text(c.text.slice(0, 2000))]);
    });
    ctx.command('status', '查询协议端状态', async c => {
      const response = await c.call('get_status'); await c.reply([segment.text(JSON.stringify(response.data))]);
    });
    ctx.command('count', '查看收到的消息数', async c => {
      const count = ctx.storage.get(`count:${c.botId}`, 0); await c.reply([segment.text(`本账号累计收到 ${count} 条消息`)]);
    });
    ctx.on('message', c => {
      const key = `count:${c.botId}`; ctx.storage.set(key, ctx.storage.get(key, 0) + 1);
    });
  } });
}
