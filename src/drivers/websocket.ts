import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { BotConfig } from '../config.js';
import { BotError, eventSchema, isResponse } from '../protocol.js';
import type { ActionRequest, ActionResponse, OneBotEvent } from '../protocol.js';
import type { Driver, DriverHooks, DriverStatus } from './types.js';
import { safeError } from '../util.js';

type WsConfig = Extract<BotConfig, { type: 'ws' | 'reverse-ws' }>;
export class WebSocketDriver implements Driver {
  readonly id: string; readonly selfId: number;
  private socket?: WebSocket;
  private stopped = true;
  private reconnect?: NodeJS.Timeout;
  private keepAlive?: NodeJS.Timeout;
  private attempt = 0;
  private lastError?: string;
  private readonly pending = new Map<string, { resolve: (v: ActionResponse) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout; cleanup: () => void }>();
  constructor(private readonly config: WsConfig, private readonly hooks: DriverHooks, private readonly timeoutMs: number,
    private readonly maxPayload = 2 * 1024 * 1024) { this.id = config.id; this.selfId = config.selfId; }
  async start(): Promise<void> { this.stopped = false; if (this.config.type === 'ws') this.connect(); }
  private connect(): void {
    if (this.stopped || this.config.type !== 'ws') return;
    const ws = new WebSocket(this.config.url, { headers: { Authorization: `Bearer ${this.config.token}` },
      maxPayload: this.maxPayload, handshakeTimeout: this.timeoutMs, perMessageDeflate: false });
    this.bind(ws);
  }
  accept(socket: WebSocket): void {
    if (this.config.type !== 'reverse-ws' || this.stopped) { socket.close(1013, 'not accepting'); return; }
    this.dropCurrent(); this.bind(socket);
  }
  private dropCurrent(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    const old = this.socket; this.socket = undefined;
    this.rejectPending(new BotError(1503, '上游连接已更换'));
    old?.terminate();
  }
  private bind(ws: WebSocket): void {
    this.socket = ws;
    const opened = () => {
      if (this.socket !== ws) return;
      this.attempt = 0; this.lastError = undefined;
      let alive = true;
      ws.on('pong', () => { alive = true; });
      this.keepAlive = setInterval(() => {
        if (!alive) { ws.terminate(); return; }
        alive = false; ws.ping();
      }, 30000); this.keepAlive.unref(); this.hooks.onState();
    };
    ws.on('open', opened);
    if (ws.readyState === WebSocket.OPEN) opened();
    ws.on('message', (raw, isBinary) => {
      if (this.socket !== ws) return;
      if (isBinary) { ws.close(1003, 'JSON text required'); return; }
      try {
        const value: unknown = JSON.parse(raw.toString());
        if (isResponse(value)) {
          const key = typeof value.echo === 'string' ? value.echo : '';
          const request = this.pending.get(key);
          if (request) { this.pending.delete(key); clearTimeout(request.timer); request.cleanup(); request.resolve(value); }
        } else if (eventSchema.safeParse(value).success) {
          const event = value as OneBotEvent;
          if (event.self_id !== this.selfId) throw new Error('上游 self_id 与配置不一致');
          this.hooks.onEvent(event);
        } else throw new Error('上游数据不符合 OneBot 响应或事件格式');
      } catch (error) { this.hooks.onError(error); }
    });
    ws.on('error', error => { if (this.socket === ws) { this.lastError = safeError(error); this.hooks.onError(error); } });
    ws.on('close', () => {
      if (this.socket !== ws) return;
      if (this.keepAlive) clearInterval(this.keepAlive);
      this.socket = undefined; this.rejectPending(new BotError(1503, '上游连接已断开')); this.hooks.onState();
      if (!this.stopped && this.config.type === 'ws') {
        const delay = Math.min(this.config.reconnectMs * 2 ** Math.min(this.attempt++, 6), 30000);
        this.reconnect = setTimeout(() => this.connect(), delay + Math.random() * delay * 0.2); this.reconnect.unref();
      }
    });
  }
  call(request: ActionRequest, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<ActionResponse> {
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new BotError(1503, '上游未连接', { execution: 'rejected', retryable: false }));
    if (signal?.aborted) return Promise.reject(new BotError(1503, '操作已取消', { execution: 'rejected', retryable: false }));
    if (this.pending.size >= 1024 || ws.bufferedAmount > this.maxPayload * 4)
      return Promise.reject(new BotError(1429, '上游连接背压限制'));
    const echo = randomUUID();
    return new Promise((resolve, reject) => {
      const remove = () => { const p = this.pending.get(echo); if (p) { clearTimeout(p.timer); p.cleanup(); this.pending.delete(echo); } };
      const abort = () => { remove(); reject(new BotError(1503, '操作已取消')); };
      const timer = setTimeout(() => { remove(); reject(new BotError(1504, '上游动作超时；执行结果未知，未自动重试', { execution: 'unknown', retryable: false })); }, timeoutMs);
      this.pending.set(echo, { resolve, reject, timer, cleanup: () => signal?.removeEventListener('abort', abort) });
      signal?.addEventListener('abort', abort, { once: true });
      ws.send(JSON.stringify({ action: request.action, params: request.params ?? {}, echo }), error => {
        if (error) { remove(); reject(error); }
      });
    });
  }
  private rejectPending(error: Error): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.cleanup(); p.reject(error); }
    this.pending.clear();
  }
  status(): DriverStatus { return { connected: this.socket?.readyState === WebSocket.OPEN, kind: this.config.type, pending: this.pending.size, lastError: this.lastError }; }
  async stop(): Promise<void> { this.stopped = true; clearTimeout(this.reconnect); this.dropCurrent(); }
}
