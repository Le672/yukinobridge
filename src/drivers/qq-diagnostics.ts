import { z } from 'zod';

export const QQ_DIAGNOSTIC_PREFIX = 'YUKINOBRIDGE_QQ_DIAGNOSTIC ';
export const QQ_DIAGNOSTIC_LIMIT = 64;
export const QQ_DIAGNOSTIC_RETENTION_MS = 30 * 60 * 1000;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const diagnosticSchema = z.object({
  attemptId: z.string().regex(/^[a-f0-9]{12}$/), sequence: integer.min(1), startedAt: integer,
  time: integer, elapsedMs: integer,
  stage: z.enum(['connecting', 'qr_pending', 'confirmation_pending', 'authenticating', 'captcha', 'device', 'sms',
    'online', 'login_rejected', 'timeout', 'sdk_error', 'signing_error', 'canceled', 'wrong_account', 'unknown']),
  source: z.enum(['attempt', 'qr', 'qr_query', 'verification', 'login', 'online', 'offline', 'sdk', 'signer', 'process']),
  code: z.number().int().min(-2147483648).max(2147483647).nullable(),
  exceptionType: z.string().regex(/^[A-Za-z][A-Za-z0-9`]{0,79}$/).nullable(),
  sdkVersion: z.literal('Lagrange.Core/2.1.3'), bridgeVersion: z.literal('0.2.2'),
  buildCommit: z.string().regex(/^[a-f0-9]{40}$/).nullable(), os: z.enum(['windows', 'linux', 'macos', 'unknown']),
});
export type QqLoginDiagnostic = z.infer<typeof diagnosticSchema>;
export interface QqLoginDiagnostics extends QqLoginDiagnostic {
  lastFailure: QqLoginDiagnostic | null; events: QqLoginDiagnostic[]; truncated: boolean;
}

export function parseQqDiagnostic(input: unknown): QqLoginDiagnostic | undefined {
  const result = diagnosticSchema.safeParse(input);
  return result.success ? result.data : undefined;
}
function failurePriority(stage?: string): number {
  return stage === 'login_rejected' || stage === 'wrong_account' ? 4 : stage === 'sdk_error' || stage === 'signing_error' ? 3
    : stage === 'timeout' || stage === 'canceled' ? 2 : stage === 'unknown' ? 1 : 0;
}

/** Per-account, memory-only diagnostics. Authentication material never enters this store. */
export class QqDiagnosticHistory {
  private latest?: QqLoginDiagnostic;
  private failure: QqLoginDiagnostic | null = null;
  private events: QqLoginDiagnostic[] = [];
  constructor(private readonly now: () => number = Date.now) {}
  record(input: unknown): void {
    const entry = parseQqDiagnostic(input);
    if (!entry || this.now() - entry.time >= QQ_DIAGNOSTIC_RETENTION_MS) return;
    if (entry.attemptId !== this.latest?.attemptId) {
      if (this.latest && entry.startedAt < this.latest.startedAt) return;
      this.events = []; this.failure = null; this.latest = undefined;
    }
    if (!this.latest || entry.sequence > this.latest.sequence) this.latest = entry;
    if (!this.events.some(event => event.sequence === entry.sequence)) {
      this.events.push(entry); this.events.sort((a, b) => a.sequence - b.sequence);
      this.events = this.events.slice(-QQ_DIAGNOSTIC_LIMIT);
    }
    const priority = failurePriority(entry.stage), previous = failurePriority(this.failure?.stage);
    if (priority > 0 && (priority > previous || priority === previous && entry.sequence > (this.failure?.sequence ?? 0))) this.failure = entry;
  }
  sync(input: unknown): void {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const snapshot = input as Record<string, unknown>;
    // Read the authoritative stdout snapshot too: stdout/stderr arrival order is independent.
    if (Array.isArray(snapshot.events) && snapshot.events.length <= QQ_DIAGNOSTIC_LIMIT) {
      for (const entry of snapshot.events) this.record(entry);
    }
    this.record(snapshot.lastFailure);
  }
  interrupt(stage: 'unknown' | 'canceled', source: 'process' | 'attempt'): void {
    const latest = this.snapshot();
    if (!latest || !['connecting', 'qr_pending', 'confirmation_pending', 'authenticating', 'captcha', 'device', 'sms'].includes(latest.stage)) return;
    const time = this.now();
    this.record({ ...latest, sequence: latest.sequence + 1, time, elapsedMs: Math.max(0, time - latest.startedAt),
      stage, source, code: null, exceptionType: null });
  }
  snapshot(): QqLoginDiagnostics | null {
    if (!this.latest) return null;
    if (this.now() - this.latest.time >= QQ_DIAGNOSTIC_RETENTION_MS) {
      this.latest = undefined; this.failure = null; this.events = []; return null;
    }
    return structuredClone({ ...this.latest, lastFailure: this.failure, events: this.events,
      truncated: this.latest.sequence > QQ_DIAGNOSTIC_LIMIT });
  }
}
