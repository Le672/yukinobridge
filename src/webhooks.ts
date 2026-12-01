import type { Config } from './config.js';
import type { Store, Delivery } from './store.js';
import type { Logger } from './log.js';
import { safeError, signature } from './util.js';
import { readLimited } from './drivers/http.js';

/** Durable at-least-once outbox. Consumers deduplicate using X-YukinoBridge-Delivery. */
export class WebhookWorker {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private readonly aborter = new AbortController();
  constructor(private readonly config: Config, private readonly store: Store, private readonly logger: Logger,
    private readonly quickOperation: (botId: string, body: string, operation: unknown) => Promise<void>) {}
  start(): void { this.timer = setInterval(() => this.kick(), 500); this.timer.unref(); this.kick(); }
  kick(): void {
    if (this.running || this.aborter.signal.aborted) return;
    this.running = this.tick().catch(error => this.logger.log('error', 'Webhook 队列异常', error)).finally(() => { this.running = undefined; });
  }
  private async tick(): Promise<void> {
    // Sequential per target preserves event order until a delivery has to retry.
    const deliveries = this.store.dueDeliveries(16);
    const groups = new Map<string, Delivery[]>();
    for (const item of deliveries) { const list = groups.get(item.targetId) ?? []; list.push(item); groups.set(item.targetId, list); }
    await Promise.all([...groups.values()].map(async list => {
      for (const delivery of list) { if (this.aborter.signal.aborted) break; if (!await this.deliver(delivery)) break; }
    }));
  }
  private async deliver(item: Delivery): Promise<boolean> {
    const target = this.config.webhooks.find(v => v.id === item.targetId);
    if (!target) { this.store.deliveryFailed(item.id, item.attempts + 1, 1, '投递目标已被移除', Date.now()); return false; }
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json',
        'X-Self-ID': String(this.config.bots.find(b => b.id === item.botId)!.selfId),
        'X-YukinoBridge-Delivery': String(item.id), 'X-YukinoBridge-Event-ID': String(item.eventId), 'User-Agent': 'YukinoBridge/0.2.1' };
      if (target.secret) headers['X-Signature'] = signature(item.body, target.secret);
      const response = await fetch(target.url, { method: 'POST', headers, body: item.body, redirect: 'error',
        signal: AbortSignal.any([this.aborter.signal, AbortSignal.timeout(10000)]) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
      const body = await readLimited(response, 65536);
      // Mark acknowledgement before quick operations to avoid duplicate sends when their result is unknown.
      this.store.deliveryDone(item.id);
      if (body.trim()) {
        try { await this.quickOperation(item.botId, item.body, JSON.parse(body)); }
        catch (error) { this.logger.log('warn', `Webhook 快速操作失败: ${target.id}`, error); }
      }
      return true;
    } catch (error) {
      if (!this.aborter.signal.aborted) {
        const attempt = item.attempts + 1;
        this.store.deliveryFailed(item.id, attempt, target.maxAttempts, safeError(error), Date.now() + Math.min(1000 * 2 ** attempt, 300000));
        this.logger.log('warn', `Webhook 投递失败: ${target.id}`, { deliveryId: item.id, attempt, error: safeError(error) });
      }
      return false;
    }
  }
  async stop(): Promise<void> { clearInterval(this.timer); this.aborter.abort(); await this.running; }
}
