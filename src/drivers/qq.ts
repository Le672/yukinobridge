import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import type { BotConfig } from '../config.js';
import { BotError, eventSchema, parseCQ } from '../protocol.js';
import type { ActionRequest, ActionResponse, Params, Segment } from '../protocol.js';
import type { Driver, DriverHooks, DriverStatus } from './types.js';
import { QqProcess } from './qq-process.js';
import { QqProtection } from './qq-protection.js';

type NativeConfig = Extract<BotConfig, { type: 'qq' }>;
const defaultAssembly = fileURLToPath(new URL('../../native/YukinoBridge.QQ/bin/Release/net10.0/YukinoBridge.QQ.dll', import.meta.url));
export const QQ_AUTH_OPERATIONS = ['status', 'login', 'logout', 'captcha', 'sms', 'restart'] as const;
export type QqAuthOperation = typeof QQ_AUTH_OPERATIONS[number];
const offlineActions = new Set(['get_status', 'get_version_info', 'can_send_image', 'can_send_record']);

export function nativeRequest(request: ActionRequest): ActionRequest {
  const params = { ...request.params };
  const normalize = (message: unknown, depth = 0): Segment[] => {
    if (depth > 8) throw new BotError(1400, '转发消息最多嵌套 8 层');
    if (typeof message === 'string') return params.auto_escape === true ? [{ type: 'text', data: { text: message } }] : parseCQ(message);
    if (!Array.isArray(message) || message.length > 200) throw new BotError(1400, 'message 必须为字符串或不超过 200 个消息段的数组');
    return message.map((entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new BotError(1400, '消息段格式无效');
      const segment = entry as Params;
      if (typeof segment.type !== 'string' || !segment.data || typeof segment.data !== 'object' || Array.isArray(segment.data)) throw new BotError(1400, '消息段 data 必须为对象');
      const data = { ...segment.data as Params };
      if (segment.type === 'node' && data.content !== undefined) data.content = normalize(data.content, depth + 1);
      return { type: segment.type, data };
    });
  };
  if (params.message !== undefined) params.message = normalize(params.message);
  if (params.messages !== undefined) params.messages = normalize(params.messages);
  return { action: request.action, params };
}

export class QqDriver implements Driver {
  readonly id: string; readonly selfId: number;
  private process?: QqProcess;
  private connected = false;
  private state = 'stopped';
  private lastError?: string;
  private actions: string[] = [];
  private segments: string[] = [];
  private stopping = false;
  private retry?: NodeJS.Timeout;
  private restarting?: Promise<void>;
  private recoveryAttempt = 0;
  private launchedAt = 0;
  private autoLoginPaused = false;
  private readonly protection: QqProtection;
  constructor(private readonly config: NativeConfig, private readonly hooks: DriverHooks, private readonly timeoutMs: number, private readonly maxFrameBytes: number) {
    this.id = config.id; this.selfId = config.selfId;
    this.protection = new QqProtection(config.protection);
  }
  async start(): Promise<void> { this.stopping = false; await this.launch(); }
  private async launch(): Promise<void> {
    const assembly = resolve(this.config.assemblyPath ?? defaultAssembly);
    try { await access(assembly); } catch { throw new BotError(1503, '缺少 QQ 原生组件；先执行 npm run native:build'); }
    const key = process.env[this.config.sessionKeyEnv];
    if (!key || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').length !== 32)
      throw new BotError(1400, `${this.config.sessionKeyEnv} 必须是随机 32 字节密钥的 Base64`);
    const environment: NodeJS.ProcessEnv = {};
    for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'DOTNET_ROOT', 'ProgramFiles'])
      if (process.env[name]) environment[name] = process.env[name];
    environment[this.config.sessionKeyEnv] = key;
    const child = new QqProcess({ executable: 'dotnet', args: [assembly], env: environment,
      maxFrameBytes: Math.min(this.maxFrameBytes, 2 * 1024 * 1024), timeoutMs: this.timeoutMs,
      onFrame: frame => {
        if (frame.type === 'state') {
          if (typeof frame.state !== 'string' || typeof frame.connected !== 'boolean') throw new Error();
          this.state = frame.state; this.connected = frame.connected;
          if (['captcha', 'sms', 'device', 'wrong_account', 'failed', 'expired', 'canceled', 'login_required', 'session_error'].includes(this.state)) this.autoLoginPaused = true;
          if (this.connected) { this.lastError = undefined; this.autoLoginPaused = false; }
          this.hooks.onState();
        } else if (frame.type === 'event') {
          const parsed = eventSchema.safeParse(frame.event);
          if (!parsed.success || parsed.data.self_id !== this.selfId) throw new Error();
          this.hooks.onEvent(parsed.data);
        } else throw new Error();
      },
      onExit: error => {
        if (performance.now() - this.launchedAt >= 60000) this.recoveryAttempt = 0;
        this.connected = false; this.state = 'crashed'; this.lastError = error.message;
        this.hooks.onError(error); this.hooks.onState();
        if (!this.restarting) this.scheduleRecovery();
      },
    });
    this.process = child; this.launchedAt = performance.now(); child.start();
    try {
      const autoLogin = this.config.autoLogin && !this.autoLoginPaused && this.protection.login(true);
      const response = await child.request('initialize', { selfId: this.selfId, dataDirectory: resolve(this.config.dataDirectory, this.id),
        sessionKeyEnv: this.config.sessionKeyEnv, mediaRoots: this.config.mediaRoots.map(root => resolve(root)), maxMediaBytes: this.config.maxMediaBytes,
        autoLogin });
      if (response.status !== 'ok') throw new BotError(response.retcode, response.message ?? 'QQ 原生初始化失败');
      const data = response.data as Params;
      if (data?.protocol !== 'YukinoBridge.QQ/1' || !Array.isArray(data.actions) || !Array.isArray(data.messageSegments)
        || data.actions.length > 512 || !data.actions.every(item => typeof item === 'string')
        || !data.messageSegments.every(item => typeof item === 'string')) throw new BotError(1502, 'QQ 原生组件版本或能力响应无效');
      this.actions = [...data.actions] as string[]; this.segments = [...data.messageSegments] as string[];
      this.lastError = undefined;
    } catch (error) { clearTimeout(this.retry); await child.stop(); throw error; }
  }
  private scheduleRecovery(): void {
    if (this.stopping || this.retry) return;
    const delay = Math.min(this.config.reconnectMs * 2 ** Math.min(this.recoveryAttempt++, 6), 60000);
    this.retry = setTimeout(() => { this.retry = undefined; void this.recover(); }, delay); this.retry.unref();
  }
  private async recover(): Promise<void> {
    if (this.stopping) return;
    try { await this.restart(); } catch (error) { this.hooks.onError(error); }
  }
  private restart(): Promise<void> {
    return this.restarting ??= (async () => {
      clearTimeout(this.retry); this.retry = undefined; await this.process?.stop();
      if (!this.stopping) await this.launch();
    })().catch(error => {
      if (!this.stopping) {
        this.connected = false; this.state = 'crashed';
        this.lastError = error instanceof Error ? error.message : 'QQ 原生进程重启失败';
        this.hooks.onState(); this.scheduleRecovery();
      }
      throw error;
    }).finally(() => { this.restarting = undefined; });
  }
  async manage(operation: QqAuthOperation, params: Params = {}): Promise<unknown> {
    if (operation === 'restart') { await this.restart(); return this.manage('status'); }
    if (!this.process || this.stopping) throw new BotError(1503, 'QQ 原生驱动未运行');
    if (operation === 'login') {
      if (this.connected) return this.manage('status');
      if (['connecting', 'qr', 'confirm', 'captcha', 'sms', 'device'].includes(this.state)) throw new BotError(1409, '已有登录或验证流程进行中，请先完成或退出该流程');
      this.protection.login(); this.autoLoginPaused = false;
    }
    if (operation === 'logout') this.autoLoginPaused = true;
    const result = await this.process.request(`auth.${operation}`, params);
    if (result.status !== 'ok') throw new BotError(result.retcode, result.message ?? 'QQ 登录操作失败');
    return result.data;
  }
  async call(request: ActionRequest, signal?: AbortSignal): Promise<ActionResponse> {
    if (!this.process || this.stopping) throw new BotError(1503, 'QQ 原生驱动未运行');
    if (signal?.aborted) throw new BotError(1503, 'QQ 动作已取消');
    const normalized = nativeRequest(request);
    const supported = this.actions.includes(normalized.action);
    if (supported && !this.connected && !offlineActions.has(normalized.action)) throw new BotError(1503, 'QQ 账号尚未就绪，请先完成登录或验证');
    const lease = supported ? this.protection.begin(normalized) : undefined;
    try {
      const response = await this.process.request('action', normalized as unknown as Params, signal);
      lease?.finish(response.status !== 'failed' ? 'success' : response.retcode < 1500 ? 'rejected' : 'uncertain');
      return response;
    } catch (error) {
      lease?.finish(error instanceof BotError && error.code < 1500 ? 'rejected' : 'uncertain'); throw error;
    }
  }
  capabilities(): { implementedActions: string[]; outgoingSegments: string[]; backend: string; realAccountVerified: boolean } {
    return { implementedActions: [...this.actions], outgoingSegments: [...this.segments], backend: 'Lagrange.Core/2.1.3', realAccountVerified: false };
  }
  status(): DriverStatus {
    return { connected: this.connected, kind: 'qq', pending: this.process?.size ?? 0, loginState: this.state,
      protection: { ...this.protection.status(), autoLoginPaused: this.autoLoginPaused }, ...(this.lastError ? { lastError: this.lastError } : {}) };
  }
  async stop(): Promise<void> {
    this.stopping = true; clearTimeout(this.retry); await this.restarting?.catch(() => undefined); await this.process?.stop();
    this.connected = false; this.state = 'stopped'; this.hooks.onState();
  }
}
