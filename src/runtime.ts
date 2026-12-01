import { performance } from 'node:perf_hooks';
import { setMaxListeners } from 'node:events';
import type { Config } from './config.js';
import { ActionQueue, errorMessage, safeError, withTimeout } from './util.js';
import { BotError, eventSchema, failed, isResponse, ok, requestSchema, STANDARD_ACTIONS, EXTENSION_ACTIONS } from './protocol.js';
import type { ActionRequest, ActionResponse, OneBotEvent, Params } from './protocol.js';
import type { Driver } from './drivers/types.js';
import { WebSocketDriver } from './drivers/websocket.js';
import { HttpDriver } from './drivers/http.js';
import { MockDriver } from './drivers/mock.js';
import { ModuleDriver } from './drivers/module.js';
import { QqDriver } from './drivers/qq.js';
import { Store } from './store.js';
import type { StoredEvent } from './store.js';
import { Logger } from './log.js';
import { PluginManager } from './plugins.js';
import { builtin } from './builtin.js';
import { WebhookWorker } from './webhooks.js';
import { actionTimeout, isWriteAction } from './actions.js';
import type { ProtectionState } from './drivers/qq-protection.js';

export class Runtime {
  readonly store: Store; readonly plugins: PluginManager; readonly logger: Logger;
  readonly drivers = new Map<string, Driver>();
  private readonly queues = new Map<string, ActionQueue>();
  private readonly pluginQueues = new Map<string, ActionQueue>();
  private readonly listeners = new Set<(entry: StoredEvent) => void>();
  private readonly aborter = new AbortController();
  private readonly startedAt = Date.now();
  private readonly webhooks: WebhookWorker;
  private pruneTimer?: NodeJS.Timeout;
  private active = false;
  private stopping?: Promise<void>;
  private readonly inFlight = new Set<Promise<unknown>>();
  constructor(readonly config: Config, logger = new Logger()) {
    // Each admitted action may register a driver listener and a deadline listener.
    setMaxListeners(Math.max(32, config.bots.length * config.maxConcurrentActions * 2 + 16), this.aborter.signal);
    this.logger = logger; this.store = new Store(config.database);
    this.plugins = new PluginManager(this.store, logger, (id, req, source) => this.call(id, req, source), config.owners);
    this.webhooks = new WebhookWorker(config, this.store, logger, (id, body, operation) => this.quickOperation(id, JSON.parse(body) as OneBotEvent, operation));
    for (const bot of config.bots) {
      const hooks = { onEvent: (event: OneBotEvent) => {
        try { this.ingest(bot.id, event); } catch (error) { this.logger.log('error', `事件处理失败: ${bot.id}`, error); }
      }, onState: () => this.logger.log('info', `驱动状态变化: ${bot.id}`, this.drivers.get(bot.id)?.status()),
      onError: (error: unknown) => this.logger.log('warn', `驱动异常: ${bot.id}`, error) };
      const driver: Driver = bot.type === 'mock' ? new MockDriver(bot.id, bot.selfId, bot.nickname, hooks)
        : bot.type === 'qq' ? new QqDriver(bot, hooks, config.actionTimeoutMs, config.maxBodyBytes, {
          load: () => this.store.kvGet<ProtectionState | undefined>('native-protection', `${bot.id}:${bot.selfId}`, undefined),
          save: state => this.store.kvSet('native-protection', `${bot.id}:${bot.selfId}`, state),
        })
        : bot.type === 'http' ? new HttpDriver(bot, hooks, config.actionTimeoutMs, config.maxBodyBytes)
        : bot.type === 'custom' ? new ModuleDriver(bot, hooks)
        : new WebSocketDriver(bot, hooks, config.actionTimeoutMs, config.maxBodyBytes);
      this.drivers.set(bot.id, driver);
      this.queues.set(bot.id, new ActionQueue(config.maxConcurrentActions, config.maxQueuedActions));
      this.pluginQueues.set(bot.id, new ActionQueue(1, 512));
    }
  }
  async start(): Promise<void> {
    this.active = true;
    await this.plugins.install(builtin(this.plugins), ['send_private_msg', 'send_group_msg', 'get_status']);
    for (const plugin of this.config.plugins) if (plugin.enabled) {
      try { await this.plugins.load(plugin.path, plugin.allowActions); }
      catch (error) { this.logger.log('error', '外部插件加载失败', error); }
    }
    await Promise.all([...this.drivers.values()].map(d => d.start()));
    this.webhooks.start(); this.store.prune(this.config.retentionDays);
    this.pruneTimer = setInterval(() => {
      try { this.store.prune(this.config.retentionDays); } catch (error) { this.logger.log('warn', '清理历史数据失败', error); }
    }, 3600000); this.pruneTimer.unref();
  }
  onEvent(listener: (entry: StoredEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  ingest(botId: string, event: OneBotEvent): StoredEvent {
    if (!this.active) throw new BotError(1503, '运行时未启动');
    const driver = this.drivers.get(botId); if (!driver) throw new BotError(1404, '账号不存在');
    if (!eventSchema.safeParse(event).success || event.self_id !== driver.selfId) throw new BotError(1400, '事件格式或 self_id 无效');
    const entry = this.store.append(botId, event, this.config.webhooks.filter(w => w.botId === botId).map(w => w.id));
    for (const listener of this.listeners) {
      try { listener(entry); } catch (error) { this.logger.log('warn', '事件订阅回调失败', error); }
    }
    const task = this.pluginQueues.get(botId)!.run(() => this.plugins.handle(botId, event));
    this.track(task.catch(error => this.logger.log('warn', '插件事件队列未消费；事件已持久化', error)));
    this.webhooks.kick(); return entry;
  }
  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task); void task.finally(() => this.inFlight.delete(task)).catch(() => undefined); return task;
  }
  call(botId: string, input: unknown, source = 'api'): Promise<ActionResponse> {
    return this.track(this.performCall(botId, input, source));
  }
  private async performCall(botId: string, input: unknown, source: string): Promise<ActionResponse> {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) {
      const response = failed(1400, '动作请求格式无效');
      if (input && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, 'echo')) response.echo = (input as Params).echo;
      return response;
    }
    const request = parsed.data as ActionRequest; const started = performance.now(); let response: ActionResponse;
    let queueMs = 0, executionMs = 0, submitted = false;
    try {
      if (!this.active) throw new BotError(1503, '运行时未启动或正在关闭');
       const driver = this.drivers.get(botId); if (!driver) throw new BotError(1404, '账号不存在');
       this.authorize(botId, request.action, source);
      if (request.action === 'yukinobridge.get_runtime') response = ok(this.summary());
      else if (request.action === 'yukinobridge.get_events') response = ok(this.store.events({ botId,
        after: this.numericParam(request.params?.after, 0), limit: Math.min(this.numericParam(request.params?.limit, 100), 500) }));
      else if (request.action === 'yukinobridge.get_capabilities') response = ok({ protocol: 'OneBot 11',
        standardActions: STANDARD_ACTIONS, knownExtensionActions: EXTENSION_ACTIONS,
        passthrough: ['ws', 'http', 'reverse-ws'].includes(this.config.bots.find(b => b.id === botId)!.type),
        ...(driver.capabilities?.() ?? {}),
        note: driver instanceof QqDriver ? 'implementedActions 是本驱动的 SDK 映射；真实 QQ 账号逐项验收尚未完成，不代表功能平齐。'
          : '列表仅为协议目录；真实支持取决于驱动/上游。未知扩展动作同样透传。',
        localActions: ['yukinobridge.get_runtime', 'yukinobridge.get_events', 'yukinobridge.get_capabilities'] });
      else if (request.action.startsWith('plugin.')) response = ok(await this.plugins.execute(botId, request.action, request.params ?? {}));
      else if (request.action === '.handle_quick_operation') {
        await this.quickOperation(botId, request.params?.context as OneBotEvent, request.params?.operation, source); response = ok();
      } else response = await this.queues.get(botId)!.run(async () => {
        queueMs = performance.now() - started;
        const remaining = request.timeout_ms === undefined ? Infinity : request.timeout_ms - queueMs;
        if (remaining <= 0) throw new BotError(1504, '调用方的等待预算已在排队期间耗尽', { execution: 'rejected', phase: 'queue', retryable: false });
        const timeoutMs = Math.max(1, Math.floor(Math.min(actionTimeout(this.config, request), remaining))), aborter = new AbortController();
        const signal = AbortSignal.any([this.aborter.signal, aborter.signal]);
        submitted = true; const executing = performance.now();
        try { return await withTimeout(driver.call(request, signal, timeoutMs), timeoutMs + 100, this.aborter.signal); }
        finally { executionMs = performance.now() - executing; aborter.abort(); }
      }, { timeoutMs: Math.min(this.config.actionQueueTimeoutMs, request.timeout_ms ?? Infinity), signal: this.aborter.signal });
      if (!isResponse(response)) throw new BotError(1502, '驱动响应不符合 OneBot 格式');
      response = { ...response }; delete response.echo;
    } catch (error) {
      response = failed(error instanceof BotError ? error.code : 1500, error instanceof BotError ? errorMessage(error) : '内部或上游错误，详情请查看管理日志',
        { execution: !submitted || error instanceof BotError && error.code < 1500 ? 'rejected' : 'unknown', retryable: false, ...(error instanceof BotError ? error.details : {}) });
      if (!(error instanceof BotError)) this.logger.log('error', `动作执行失败: ${request.action}`, safeError(error));
    }
    if (Object.hasOwn(request, 'echo')) response.echo = request.echo;
    if (response.status === 'ok') response.execution ??= 'succeeded';
    if (response.status === 'async') { response.execution ??= 'unknown'; response.retryable = false; }
    this.store.audit(botId, request.action, response, performance.now() - started, source, {
      queueMs: submitted ? queueMs : performance.now() - started, executionMs, media: actionTimeout(this.config, request) !== this.config.actionTimeoutMs,
      write: isWriteAction(request.action),
    }); return response;
  }
  private authorize(botId: string, action: string, source: string): void {
    if (source === 'admin' || source.startsWith('plugin:') || source === 'quick-operation') return;
    const client = source.startsWith('client:') ? this.config.apiClients.find(item => source === `client:${item.id}`) : undefined;
    if (source.startsWith('client:') && (!client || !client.botIds.includes(botId)))
      throw new BotError(1403, '调用方未获此账号授权');
    const allowed = client?.allowActions ?? this.config.apiAllowActions;
    const sensitive = ['get_cookies', 'get_csrf_token', 'get_credentials'];
    if (!allowed.includes(action) && (!allowed.includes('*') || sensitive.includes(action)))
      throw new BotError(1403, '调用方未获此动作授权');
  }
  private numericParam(value: unknown, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BotError(1400, '游标和数量必须为非负整数');
    return value;
  }
  async quickOperation(botId: string, event: OneBotEvent, operation: unknown, source = 'quick-operation'): Promise<void> {
    if (!eventSchema.safeParse(event).success || !operation || typeof operation !== 'object' || Array.isArray(operation))
      throw new BotError(1400, '快速操作格式无效');
    if (event.self_id !== this.drivers.get(botId)?.selfId) throw new BotError(1400, '快速操作账号不匹配');
    const op = operation as Params;
    const checked = async (action: string, params: Params) => {
      const result = await this.call(botId, { action, params }, source);
      if (result.status === 'failed') throw new BotError(result.retcode, result.message ?? '快速操作失败');
    };
    if (event.post_type === 'message') {
      if (op.reply !== undefined) {
        let message = op.reply;
        if (event.group_id && op.at_sender !== false) {
          const segments = typeof message === 'string' ? (op.auto_escape ? [{ type: 'text', data: { text: message } }] : (await import('./protocol.js')).parseCQ(message)) : message;
          if (!Array.isArray(segments)) throw new BotError(1400, 'reply 必须为字符串或消息段数组');
          message = [{ type: 'at', data: { qq: String(event.user_id) } }, { type: 'text', data: { text: ' ' } }, ...segments];
        }
        await checked(event.group_id ? 'send_group_msg' : 'send_private_msg', {
          ...(event.group_id ? { group_id: event.group_id } : { user_id: event.user_id }), message, auto_escape: !!op.auto_escape });
      }
      if (op.delete === true) await checked('delete_msg', { message_id: event.message_id });
      if (event.group_id && op.kick === true) await checked('set_group_kick', { group_id: event.group_id, user_id: event.user_id, reject_add_request: !!op.reject_add_request });
      if (event.group_id && op.ban === true) await checked('set_group_ban', { group_id: event.group_id, user_id: event.user_id, duration: op.ban_duration ?? 1800 });
    } else if (event.post_type === 'request' && typeof op.approve === 'boolean') {
      if (event.request_type === 'friend') await checked('set_friend_add_request', { flag: event.flag, approve: op.approve, remark: op.remark ?? '' });
      else if (event.request_type === 'group') await checked('set_group_add_request', { flag: event.flag, sub_type: event.sub_type, approve: op.approve, reason: op.reason ?? '' });
    }
  }
  bots(): Params[] {
    return [...this.drivers].map(([id, driver]) => ({ id, selfId: driver.selfId, ...driver.status(),
      queuedActions: this.queues.get(id)!.size, runningActions: this.queues.get(id)!.running,
      queuedEvents: this.pluginQueues.get(id)!.size }));
  }
  summary(): Params {
    return { name: 'YukinoBridge', version: '0.2.1', protocol: 'OneBot 11', uptimeMs: Date.now() - this.startedAt,
      node: process.version, memoryMb: Math.round(process.memoryUsage().rss / 1048576), bots: this.bots(),
      stats: this.store.stats(), plugins: this.plugins.list(), metrics: this.store.actionMetrics(),
      resources: { cpu: process.cpuUsage(), memory: process.memoryUsage(), databaseBytes: this.store.bytes() } };
  }
  retryDelivery(id: number): boolean {
    const retried = this.store.retryDelivery(id);
    if (retried) this.webhooks.kick();
    return retried;
  }
  stop(): Promise<void> { return this.stopping ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    this.active = false; clearInterval(this.pruneTimer); this.aborter.abort();
    for (const q of [...this.queues.values(), ...this.pluginQueues.values()]) q.close();
    await this.webhooks.stop(); await this.plugins.stop();
    await Promise.all([...this.drivers.values()].map(d => d.stop()));
    // All core actions observe abort; plugins are cooperatively bounded, not sandboxed.
    try { await withTimeout(Promise.allSettled([...this.inFlight]), 12000); }
    catch (error) { this.logger.log('warn', '运行时关闭等待超时', error); }
    this.listeners.clear(); this.store.close();
  }
}
