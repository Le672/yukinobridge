import { timingSafeEqual, createHmac } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { BotError } from './protocol.js';

export function secureEqual(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function bearer(req: IncomingMessage, url?: URL): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : url?.searchParams.get('access_token') ?? undefined;
}
export function signature(body: string | Buffer, secret: string): string {
  return `sha1=${createHmac('sha1', secret).update(body).digest('hex')}`;
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function safeError(error: unknown): string {
  return errorMessage(error).replace(/(?:https?|wss?):\/\/\S+/g, '[remote endpoint]').slice(0, 500);
}
export function boundedInteger(value: string | null, fallback: number, max: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new BotError(1400, '参数必须是非负整数');
  return Math.min(Number(value), max);
}
export function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = (fn: () => void) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); fn(); };
    const abort = () => finish(() => reject(new BotError(1503, '运行时正在关闭')));
    const timer = setTimeout(() => finish(() => reject(new BotError(1504, '操作超时'))), ms);
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(v => finish(() => resolve(v)), e => finish(() => reject(e)));
  });
}
export class RateLimiter {
  private readonly entries = new Map<string, { count: number; expires: number }>();
  constructor(private readonly limit: number, private readonly windowMs = 60000) {}
  allow(key: string): boolean {
    const now = Date.now();
    if (this.entries.size > 4096) for (const [k, v] of this.entries) if (v.expires <= now) this.entries.delete(k);
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= now) {
      if (!entry && this.entries.size >= 8192) return false;
      this.entries.set(key, { count: 1, expires: now + this.windowMs }); return true;
    }
    return ++entry.count <= this.limit;
  }
}

/** FIFO and bounded; a timed-out mutation is never automatically retried. */
export class ActionQueue {
  private active = 0;
  private closed = false;
  private readonly waiting: Array<{ run: () => void; reject: (error: unknown) => void }> = [];
  constructor(private readonly concurrency: number, private readonly capacity: number) {}
  get size(): number { return this.waiting.length; }
  get running(): number { return this.active; }
  run<T>(task: () => Promise<T>, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const details = { execution: 'rejected', phase: 'queue', retryable: false };
    if (this.closed || options.signal?.aborted) return Promise.reject(new BotError(1503, '运行时正在关闭', details));
    if (this.active >= this.concurrency && this.waiting.length >= this.capacity)
      return Promise.reject(new BotError(1429, '动作队列已满', { ...details, retryable: true, retry_after_ms: 250, reason: 'queue_capacity' }));
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const dispose = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); };
      const cancel = (error: BotError) => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) { this.waiting.splice(at, 1); dispose(); reject(error); }
      };
      const abort = () => cancel(new BotError(1503, '排队动作已取消', details));
      const run = () => {
        dispose();
        this.active++;
        Promise.resolve().then(task).then(resolve, reject).finally(() => {
          this.active--; this.waiting.shift()?.run();
        });
      };
      const entry = { run, reject: (error: unknown) => { dispose(); reject(error); } };
      if (this.active < this.concurrency) run(); else {
        this.waiting.push(entry);
        if (options.timeoutMs !== undefined) timer = setTimeout(() => cancel(new BotError(1504, '动作排队超时，尚未提交', details)), options.timeoutMs);
        options.signal?.addEventListener('abort', abort, { once: true });
      }
    });
  }
  close(): void {
    this.closed = true;
    for (const entry of this.waiting.splice(0)) entry.reject(new BotError(1503, '运行时正在关闭'));
  }
}
