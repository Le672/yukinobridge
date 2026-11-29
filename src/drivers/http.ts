import type { BotConfig } from '../config.js';
import { BotError, isResponse } from '../protocol.js';
import type { ActionRequest, ActionResponse } from '../protocol.js';
import type { Driver, DriverHooks, DriverStatus } from './types.js';
import { safeError } from '../util.js';

export async function readLimited(response: Response, max: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader(); const parts: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > max) throw new BotError(1502, '上游响应超过限制');
      parts.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(parts).toString('utf8');
}
export class HttpDriver implements Driver {
  readonly id: string; readonly selfId: number;
  private connected = false; private pending = 0; private lastError?: string;
  private readonly aborter = new AbortController();
  constructor(private readonly config: Extract<BotConfig, { type: 'http' }>, private readonly hooks: DriverHooks,
    private readonly timeoutMs: number, private readonly maxBytes: number) { this.id = config.id; this.selfId = config.selfId; }
  async start(): Promise<void> {
    try { await this.call({ action: 'get_status' }); } catch { /* stays offline; later calls may recover */ }
  }
  async call(request: ActionRequest, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<ActionResponse> {
    if (this.aborter.signal.aborted || signal?.aborted) throw new BotError(1503, '驱动已停止或操作已取消', { execution: 'rejected', retryable: false });
    this.pending++;
    try {
      const url = new URL(`${this.config.url.replace(/\/$/, '')}/${encodeURIComponent(request.action)}`);
      const signals = [this.aborter.signal, AbortSignal.timeout(timeoutMs)]; if (signal) signals.push(signal);
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.any(signals),
        headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(request.params ?? {}) });
      if (!response.ok) throw new BotError(1502, `上游 HTTP ${response.status}`);
      const result: unknown = JSON.parse(await readLimited(response, this.maxBytes));
      if (!isResponse(result)) throw new BotError(1502, '上游响应格式错误');
      const changed = !this.connected; this.connected = true; this.lastError = undefined;
      if (changed) this.hooks.onState(); return result;
    } catch (error) {
      const changed = this.connected; this.connected = false; this.lastError = safeError(error);
      if (changed) this.hooks.onState();
      if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) throw new BotError(1504, '上游动作超时或取消；执行结果未知');
      throw error;
    } finally { this.pending--; }
  }
  status(): DriverStatus { return { connected: this.connected, kind: 'http', pending: this.pending, lastError: this.lastError }; }
  async stop(): Promise<void> { this.aborter.abort(); this.connected = false; }
}
