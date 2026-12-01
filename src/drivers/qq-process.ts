import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { BotError, isResponse } from '../protocol.js';
import type { ActionResponse, Params } from '../protocol.js';
import { parseQqDiagnostic, QQ_DIAGNOSTIC_PREFIX } from './qq-diagnostics.js';
import type { QqLoginDiagnostic } from './qq-diagnostics.js';

interface Pending { resolve(value: ActionResponse): void; reject(error: Error): void; dispose(): void }
export interface QqProcessOptions {
  executable: string; args: string[]; env?: NodeJS.ProcessEnv; maxFrameBytes: number; timeoutMs: number;
  onFrame(frame: Params): void; onExit(error: Error): void;
  onDiagnostic?(event: QqLoginDiagnostic): void;
}

/** Private, bounded JSONL channel. No TCP listener or intermediary OneBot endpoint. */
export class QqProcess {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private buffer: Buffer = Buffer.alloc(0);
  private diagnosticBuffer: Buffer = Buffer.alloc(0);
  private droppingDiagnostic = false;
  private closing = false;
  private exited = false;
  private closed?: Promise<void>;
  private resolveClosed?: () => void;
  constructor(private readonly options: QqProcessOptions) {}
  start(): void {
    if (this.child) throw new BotError(1409, 'QQ 原生进程已经启动');
    const child = spawn(this.options.executable, this.options.args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.options.env,
    });
    this.child = child; this.closed = new Promise(resolve => { this.resolveClosed = resolve; });
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
    // Consume raw SDK output without forwarding it. Only bounded, allowlisted bridge events survive.
    child.stderr.on('data', (chunk: Buffer) => this.receiveDiagnostics(chunk));
    child.on('error', () => this.fail(new BotError(1503, '无法启动 QQ 原生进程；请检查 .NET 10 运行时和 native:build')));
    child.stdin.on('error', () => this.fail(new BotError(1503, 'QQ 原生进程输入通道已关闭')));
    child.on('close', code => {
      this.fail(new BotError(1503, `QQ 原生进程已退出（${code ?? 'signal'}）`)); this.resolveClosed?.();
    });
  }
  request(method: string, params: Params = {}, signal?: AbortSignal, timeoutMs = this.options.timeoutMs): Promise<ActionResponse> {
    const rejected = { execution: 'rejected', phase: 'admission', retryable: false };
    if (this.closing || this.exited || !this.child?.stdin.writable) return Promise.reject(new BotError(1503, 'QQ 原生进程不可用', rejected));
    if (signal?.aborted) return Promise.reject(new BotError(1503, 'QQ 动作已取消', rejected));
    if (this.pending.size >= 64) return Promise.reject(new BotError(1429, 'QQ 原生请求数量超过限制', { ...rejected, retryable: true, retry_after_ms: 250, reason: 'ipc_capacity' }));
    const nativeTimeoutMs = Math.max(1, timeoutMs - Math.min(1000, Math.ceil(timeoutMs * .1)));
    const id = randomUUID(), line = JSON.stringify({ id, method, params, timeoutMs: nativeTimeoutMs, deadlineUnixMs: Date.now() + nativeTimeoutMs }) + '\n';
    if (Buffer.byteLength(line) > this.options.maxFrameBytes) return Promise.reject(new BotError(1413, 'QQ 原生请求过大；请使用共享媒体文件引用', rejected));
    return new Promise((resolve, reject) => {
      const finish = (error: Error) => { const item = this.pending.get(id); if (!item) return; this.pending.delete(id); item.dispose(); reject(error); };
      const timer = setTimeout(() => finish(new BotError(1504, 'QQ 原生动作超时；执行结果未知，请勿自动重试写操作', { execution: 'unknown', phase: 'submit', retryable: false })), timeoutMs);
      timer.unref();
      const abort = () => finish(new BotError(1503, 'QQ 动作已取消；已提交操作可能仍在执行', { execution: 'unknown', phase: 'submit', retryable: false }));
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve, reject, dispose: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } });
      this.child!.stdin.write(line, error => { if (error) finish(new BotError(1503, 'QQ 原生请求写入失败', { execution: 'unknown', phase: 'submit', retryable: false })); });
    });
  }
  get size(): number { return this.pending.size; }
  private receiveDiagnostics(chunk: Buffer): void {
    if (this.closing || this.exited) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start), end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      if (!this.droppingDiagnostic) {
        if (this.diagnosticBuffer.length + part.length > 4096) {
          this.diagnosticBuffer = Buffer.alloc(0); this.droppingDiagnostic = true;
        } else this.diagnosticBuffer = Buffer.concat([this.diagnosticBuffer, part]);
      }
      if (newline === -1) break;
      if (!this.droppingDiagnostic) {
        const line = this.diagnosticBuffer.toString('utf8').trimEnd();
        if (line.startsWith(QQ_DIAGNOSTIC_PREFIX)) {
          let parsed: unknown;
          try { parsed = JSON.parse(line.slice(QQ_DIAGNOSTIC_PREFIX.length)); } catch { /* discard SDK text */ }
          const event = parseQqDiagnostic(parsed);
          if (event) this.options.onDiagnostic?.(event);
        }
      }
      this.diagnosticBuffer = Buffer.alloc(0); this.droppingDiagnostic = false; start = end + 1;
    }
  }
  private receive(chunk: Buffer): void {
    if (this.closing || this.exited) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let end: number;
    while ((end = this.buffer.indexOf(10)) !== -1) {
      if (end > this.options.maxFrameBytes) { this.invalid(); return; }
      const line = this.buffer.subarray(0, end); this.buffer = this.buffer.subarray(end + 1);
      if (!line.length) continue;
      let frame: Params;
      try {
        const parsed: unknown = JSON.parse(line.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        frame = parsed as Params;
      } catch { this.invalid(); return; }
      if (frame.type === 'response') {
        if (typeof frame.id !== 'string' || !isResponse(frame.response)) { this.invalid(); return; }
        const item = this.pending.get(frame.id);
        if (item) { this.pending.delete(frame.id); item.dispose(); item.resolve(frame.response); }
      } else if (frame.type === 'fatal') { this.invalid(); return; }
      else {
        try { this.options.onFrame(frame); } catch { this.invalid(); return; }
      }
    }
    if (this.buffer.length > this.options.maxFrameBytes) this.invalid();
  }
  private invalid(): void { this.fail(new BotError(1502, 'QQ 原生进程返回无效或过大数据')); this.child?.kill(); }
  private fail(error: Error): void {
    if (this.exited) return;
    this.exited = true;
    for (const item of this.pending.values()) { item.dispose(); item.reject(error); }
    this.pending.clear(); this.buffer = this.diagnosticBuffer = Buffer.alloc(0);
    if (!this.closing) this.options.onExit(error);
  }
  async stop(): Promise<void> {
    this.closing = true; this.fail(new BotError(1503, 'QQ 原生驱动正在关闭'));
    if (!this.child || !this.closed) return;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child?.kill(), 4000); timer.unref();
    try { await this.closed; } finally { clearTimeout(timer); }
  }
}
