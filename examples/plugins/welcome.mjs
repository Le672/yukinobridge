// npm run build 后可直接加载。插件与宿主同进程，请只加载可信代码。
import { definePlugin, segment } from '../../dist/sdk.js';

export default definePlugin({
  id: 'welcome', name: '入群欢迎与签到', version: '0.1.0',
  setup(ctx) {
    ctx.on('notice.group_increase', async c => {
      const event = c.event;
      if (event.user_id === event.self_id) return;
      await c.call('send_group_msg', { group_id: event.group_id,
        message: [segment.at(event.user_id), segment.text(' 欢迎加入！发送 /help 查看命令。')] });
    });
    ctx.command('checkin', '每日签到（UTC 日期）', async c => {
      const date = new Date().toISOString().slice(0, 10);
      const key = `checkin:${c.botId}:${c.event.group_id ?? 'private'}:${c.event.user_id}`;
      const record = ctx.storage.get(key, { date: '', days: 0 });
      if (record.date === date) { await c.reply([segment.text('今天已经签到过了。')]); return; }
      const next = { date, days: record.days + 1 }; ctx.storage.set(key, next);
      await c.reply([segment.text(`签到成功，累计 ${next.days} 天。`)]);
    });
    ctx.action('info', () => ({ description: '示例插件', dateBasis: 'UTC' }));
    ctx.log('欢迎与签到插件已启动');
    ctx.onDispose(() => ctx.log('欢迎与签到插件已清理'));
  },
});
