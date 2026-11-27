import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { BotError, plainText } from './protocol.js';
import type { ActionRequest, ActionResponse, Message, OneBotEvent, Params } from './protocol.js';
import type { Store } from './store.js';
import type { Logger } from './log.js';
import { safeError, withTimeout } from './util.js';

export interface EventContext {
  botId: string; event: OneBotEvent; signal: AbortSignal;
  call(action: string, params?: Params): Promise<ActionResponse>;
  reply(message: Message): Promise<ActionResponse>;
}
export interface CommandContext extends EventContext { args: string[]; text: string; isOwner: boolean }
export interface CommandOptions { ownerOnly?: boolean; groupOnly?: boolean }
export interface PluginContext {
  readonly signal: AbortSignal;
  command(name: string, description: string, handler: (context: CommandContext) => unknown | Promise<unknown>, options?: CommandOptions): void;
  on(filter: string, handler: (context: EventContext) => unknown | Promise<unknown>): void;
  action(name: string, handler: (botId: string, params: Params) => unknown | Promise<unknown>): void;
  every(ms: number, task: () => unknown | Promise<unknown>): void;
  onDispose(task: () => void | Promise<void>): void;
  call(botId: string, action: string, params?: Params): Promise<ActionResponse>;
  storage: { get<T>(key: string, fallback: T): T; set(key: string, value: unknown): void; delete(key: string): void };
  log(message: string): void;
}
export interface PluginDefinition { id: string; name: string; version: string; setup(context: PluginContext): void | Promise<void> }
export function definePlugin<T extends PluginDefinition>(plugin: T): T { return plugin; }
type Command = { name: string; description: string; handler: (context: CommandContext) => unknown | Promise<unknown>; options: CommandOptions };
interface PluginState {
  definition: PluginDefinition; enabled: boolean; errors: number; lastError?: string; path?: string;
  grants: string[]; aborter: AbortController; commands: Command[];
  handlers: Array<{ filter: string; handler: (context: EventContext) => unknown | Promise<unknown> }>;
  actions: Map<string, (botId: string, params: Params) => unknown | Promise<unknown>>;
  disposers: Array<() => void | Promise<void>>;
}
export class PluginManager {
  private readonly states = new Map<string, PluginState>();
  private readonly sources = new Map<string, { definition: PluginDefinition; path?: string; grants: string[] }>();
  constructor(private readonly store: Store, private readonly logger: Logger,
    private readonly dispatch: (botId: string, request: ActionRequest, source: string) => Promise<ActionResponse>,
    private readonly owners: number[], private readonly budgetMs = 10000) {}
  async load(path: string, grants: string[]): Promise<string> {
    const url = pathToFileURL(resolve(path)); url.searchParams.set('v', `${Date.now()}-${Math.random()}`);
    const mod = await import(url.href) as { default?: PluginDefinition };
    if (!mod.default) throw new Error('插件必须 default export definePlugin(...)');
    await this.install(mod.default, grants, path); return mod.default.id;
  }
  async install(definition: PluginDefinition, grants: string[], path?: string): Promise<void> {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(definition.id) || typeof definition.setup !== 'function') throw new Error('插件定义无效');
    if (this.states.has(definition.id)) throw new Error(`插件 ${definition.id} 已存在`);
    const state: PluginState = { definition, enabled: true, errors: 0, path, grants: [...grants], aborter: new AbortController(),
      commands: [], handlers: [], actions: new Map(), disposers: [] };
    this.states.set(definition.id, state);
    const assertActive = () => { if (!state.enabled || state.aborter.signal.aborted) throw new BotError(1503, '插件已停用'); };
    const context: PluginContext = {
      signal: state.aborter.signal,
      command: (name, description, handler, options = {}) => {
        assertActive(); if (!/^[\w-]{1,48}$/.test(name)) throw new Error('命令名无效');
        for (const s of this.states.values()) if (s.commands.some(c => c.name === name)) throw new Error(`命令 ${name} 重复`);
        state.commands.push({ name, description, handler, options });
      },
      on: (filter, handler) => { assertActive(); state.handlers.push({ filter, handler }); },
      action: (name, handler) => {
        assertActive(); if (!/^[\w-]{1,48}$/.test(name) || state.actions.has(name)) throw new Error('插件动作名无效或重复');
        state.actions.set(name, handler);
      },
      every: (ms, task) => {
        assertActive(); if (!Number.isFinite(ms) || ms < 1000) throw new Error('定时任务周期至少为 1000ms');
        let running = false;
        const timer = setInterval(() => {
          if (running || !state.enabled) return; running = true;
          void this.invoke(state, () => task()).finally(() => { running = false; });
        }, ms); timer.unref(); state.disposers.push(() => clearInterval(timer));
      },
      onDispose: task => { assertActive(); state.disposers.push(task); },
      call: (botId, action, params) => { assertActive(); return this.call(state, botId, action, params); },
      storage: {
        get: <T>(key: string, fallback: T) => { assertActive(); return store.kvGet(definition.id, key, fallback); },
        set: (key, value) => { assertActive(); store.kvSet(definition.id, key, value); },
        delete: key => { assertActive(); store.kvDelete(definition.id, key); },
      },
      log: message => this.logger.log('info', `[plugin:${definition.id}] ${message}`),
    };
    const store = this.store;
    try {
      await withTimeout(Promise.resolve().then(() => definition.setup(context)), this.budgetMs, state.aborter.signal);
      this.sources.set(definition.id, { definition, path, grants: [...grants] });
      this.logger.log('info', `插件已加载: ${definition.id}`);
    } catch (error) { await this.disable(definition.id); this.states.delete(definition.id); throw error; }
  }
  private call(state: PluginState, botId: string, action: string, params?: Params): Promise<ActionResponse> {
    if (!state.enabled || state.aborter.signal.aborted) return Promise.reject(new BotError(1503, '插件已停用'));
    if (!state.grants.includes('*') && !state.grants.includes(action)) return Promise.reject(new BotError(1403, `插件未获授权调用 ${action}`));
    return this.dispatch(botId, { action, params }, `plugin:${state.definition.id}`);
  }
  private async invoke(state: PluginState, handler: (signal: AbortSignal) => unknown | Promise<unknown>): Promise<void> {
    const timeout = new AbortController(); const signal = AbortSignal.any([timeout.signal, state.aborter.signal]);
    try { await withTimeout(Promise.resolve().then(() => handler(signal)), this.budgetMs, signal); }
    catch (error) { state.errors++; state.lastError = safeError(error); this.logger.log('warn', `插件执行失败: ${state.definition.id}`, error); }
    finally { timeout.abort(); }
  }
  async handle(botId: string, event: OneBotEvent): Promise<void> {
    const text = plainText(event.message).trim();
    const match = event.post_type === 'message' ? /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text) : null;
    const states = [...this.states.values()].filter(s => s.enabled);
    for (const state of states) {
      if (!state.enabled) continue;
      const makeContext = (signal: AbortSignal): EventContext => ({ botId, event, signal,
        call: (action, params) => {
          if (signal.aborted) return Promise.reject(new BotError(1503, '插件任务已结束'));
          return this.call(state, botId, action, params);
        },
        reply: message => {
          if (signal.aborted) return Promise.reject(new BotError(1503, '插件任务已结束'));
          if (event.post_type !== 'message') return Promise.reject(new BotError(1400, '只能回复 message 事件'));
          return this.call(state, botId, event.group_id ? 'send_group_msg' : 'send_private_msg', {
            ...(event.group_id ? { group_id: event.group_id } : { user_id: event.user_id }), message,
          });
        },
      });
      for (const { filter, handler } of state.handlers) {
        const type = [event.post_type, event.message_type ?? event.notice_type ?? event.request_type ?? event.meta_event_type].filter(Boolean).join('.');
        if (filter === '*' || type === filter || type.startsWith(`${filter}.`)) await this.invoke(state, signal => handler(makeContext(signal)));
      }
      if (match && state.enabled) {
        const command = state.commands.find(c => c.name === match[1]); if (!command) continue;
        const isOwner = this.owners.includes(event.user_id ?? 0);
        if (command.options.ownerOnly && !isOwner || command.options.groupOnly && !event.group_id) continue;
        await this.invoke(state, signal => command.handler({ ...makeContext(signal), text: match[2] ?? '',
          args: (match[2] ?? '').split(/\s+/).filter(Boolean), isOwner }));
      }
    }
  }
  hasAction(action: string): boolean {
    const parts = action.split('.'); if (parts.length !== 3) return false;
    const [, id, name] = parts; const state = id ? this.states.get(id) : undefined;
    return action.startsWith('plugin.') && !!state?.enabled && state.actions.has(name ?? '');
  }
  async execute(botId: string, action: string, params: Params): Promise<unknown> {
    if (!this.hasAction(action)) throw new BotError(1404, '插件动作不存在');
    const [, id, name] = action.split('.'); const state = this.states.get(id!);
    const handler = state?.enabled ? state.actions.get(name!) : undefined;
    if (!handler) throw new BotError(1404, '插件动作不存在');
    return withTimeout(Promise.resolve().then(() => handler(botId, params)), this.budgetMs, state!.aborter.signal);
  }
  commands(): Array<{ name: string; description: string; ownerOnly: boolean }> {
    return [...this.states.values()].filter(s => s.enabled).flatMap(s => s.commands.map(c => ({ name: c.name, description: c.description, ownerOnly: !!c.options.ownerOnly })));
  }
  list(): Params[] {
    return [...this.states.values()].map(s => ({ id: s.definition.id, name: s.definition.name, version: s.definition.version,
      enabled: s.enabled, errors: s.errors, lastError: s.lastError, commands: s.commands.map(c => c.name),
      actions: [...s.actions.keys()].map(n => `plugin.${s.definition.id}.${n}`), allowActions: s.grants, reloadable: !!s.path }));
  }
  async disable(id: string): Promise<void> {
    const state = this.states.get(id); if (!state) throw new BotError(1404, '插件不存在');
    if (!state.enabled) return;
    state.enabled = false; state.aborter.abort();
    for (const dispose of state.disposers.reverse()) {
      try { await withTimeout(Promise.resolve().then(dispose), 2000); }
      catch (error) { this.logger.log('warn', `插件清理失败: ${id}`, error); }
    }
    state.disposers = [];
  }
  async enable(id: string): Promise<void> {
    const old = this.states.get(id); if (!old) throw new BotError(1404, '插件不存在');
    if (old.enabled) return;
    const source = this.sources.get(id)!; this.states.delete(id);
    try { await this.install(source.definition, source.grants, source.path); }
    catch (error) { this.states.set(id, old); throw error; }
  }
  async reload(id: string): Promise<void> {
    const state = this.states.get(id); if (!state?.path) throw new BotError(1400, '仅外部插件支持重新导入');
    const url = pathToFileURL(resolve(state.path)); url.searchParams.set('v', `${Date.now()}-${Math.random()}`);
    const mod = await import(url.href) as { default?: PluginDefinition };
    if (!mod.default || mod.default.id !== id) throw new BotError(1400, '重载插件 ID 不一致');
    const wasEnabled = state.enabled;
    await this.disable(id); this.states.delete(id);
    try { await this.install(mod.default, state.grants, state.path); }
    catch (error) {
      if (wasEnabled) await this.install(state.definition, state.grants, state.path);
      else this.states.set(id, state);
      throw error;
    }
  }
  async stop(): Promise<void> { for (const id of this.states.keys()) await this.disable(id); }
}
