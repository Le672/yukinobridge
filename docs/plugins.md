# 插件 SDK

ESM 文件必须默认导出 `{ id, name, version, setup(ctx) }`，`id` 形如 `my-plugin`。加载路径相对启动工作目录。

## 注册能力

```typescript
ctx.command('hello', '命令说明', async c => {
  // /hello a b: c.args=['a','b'], c.text='a b'
  await c.reply([segment.text(`来自 ${c.botId}`)]);
}, { ownerOnly: false, groupOnly: false });

ctx.on('notice.group_increase', async c => {
  await c.call('send_group_msg', { group_id: c.event.group_id, message: '欢迎' });
});

ctx.action('stats', (botId, params) => ({ botId, ...params }));
// wire action: plugin.<plugin-id>.stats

ctx.every(60_000, async () => { ctx.log('tick'); });
ctx.onDispose(async () => { /* 关闭自己的连接、释放资源 */ });
```

过滤器 `*` 匹配全部，`message` 匹配消息类别，`message.private` 匹配私聊；notice/request/meta_event 同样使用第二级类型。扩展事件保持原始字段。事件监听在命令之前执行。命令只处理 `post_type: message`，不会因自己的 `message_sent` 递归回复。命令文本从消息段中提取纯文本，不把用户提供的 CQ 字符串直接拼为发送内容。

## 上下文

- `EventContext`：`botId`、原始 `event`、本次处理 `signal`、`call(action, params?)`、`reply(message)`。
- `CommandContext`：再加 `args`、`text`、`isOwner`。owner 列表来自全局 `owners`，不是插件自己指定。
- `ctx.call(botId, action, params?)`：setup 和定时任务中选择账号调用；检查管理员在配置中授予的 `allowActions`。
- `ctx.storage.get(key, fallback)` / `set(key, value)` / `delete(key)`：SQLite 命名空间，数据必须可 JSON 序列化；不适合保存无限增长的大对象。
- `ctx.signal`：插件生命周期的取消信号。自己启动的 fetch 应传入 signal；自建定时器/连接必须在 `onDispose` 中关闭。

`reply` 会根据 `group_id` 选择群消息或私聊。`ctx.call` 返回完整 OneBot 响应：上游 `status: failed` 不自动抛异常，插件须检查返回值。SDK 授权失败或停用会抛出 `BotError`。

## 重载与清理

控制台重载仅适用于配置里的外部模块。先导入新模块，核实 ID，然后停用旧定义并安装新定义。安装失败时重新安装原定义。Node 的模块缓存按新的入口 URL 区分，但**不会递归清除子依赖缓存**；复杂插件更新建议重启进程。该方案不支持无限频率重载而无内存成本。

停用时取消生命周期信号、清理 `ctx.every` 定时器、逆序调用 disposer。下一次启用重新执行 setup，不删除 KV 数据。插件被停用后，已注册命令不会执行。停用清理默认每项预算 2 秒；协作式超时不能强杀用户代码。
