import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { QqProtectionConfig } from '../config.js';
import { BotError } from '../protocol.js';
import type { ActionRequest, Params } from '../protocol.js';

type WriteOutcome = 'success' | 'rejected' | 'uncertain';
const messageActions = new Set(['send_msg', 'send_group_msg', 'send_private_msg',
  'send_forward_msg', 'send_group_forward_msg', 'send_private_forward_msg']);

/** Admission only: rejected requests are never queued or sent later. */
export class QqProtection {
  private writing = false;
  private blocked = 0;
  private nextActionAt = 0;
  private cooldownUntil = 0;
  private nextLoginAt = 0;
  private recent: number[] = [];
  private readonly peers = new Map<string, number>();
  private readonly duplicates = new Map<string, number>();
  constructor(private readonly config: QqProtectionConfig, private readonly now = () => performance.now()) {}

  begin(request: ActionRequest): { finish(outcome: WriteOutcome): void } | undefined {
    if (!/^(?:send_|upload_|set_|delete_|create_|move_|rename_)/.test(request.action) && !request.action.endsWith('_poke')) return;
    const now = this.now();
    if (this.writing) this.reject('该账号仍有写操作执行中');
    if (now < this.cooldownUntil) this.reject('上次写操作失败或结果未知，账号正在冷却', this.cooldownUntil - now);
    if (now < this.nextActionAt) this.reject('账号写操作过于频繁', this.nextActionAt - now);
    this.prune(this.peers, now); this.prune(this.duplicates, now);
    this.recent = this.recent.filter(time => now - time < 60000);
    if (this.recent.length >= this.config.maxActionsPerMinute) this.reject('账号每分钟写操作数量已达上限', this.recent[0]! + 60000 - now);
    const params = request.params ?? {}, peer = this.peer(request.action, params);
    const peerUntil = peer ? this.peers.get(peer) ?? 0 : 0;
    if (now < peerUntil) this.reject('同一会话写操作过于频繁', peerUntil - now);
    const fingerprint = this.fingerprint(request, peer);
    const duplicateUntil = this.duplicates.get(fingerprint) ?? 0;
    if (now < duplicateUntil) this.reject('短时间内重复提交同一写操作', duplicateUntil - now);
    // Do not evict unexpired protection records to make room for new recipients.
    if ((peer && !this.peers.has(peer) && this.peers.size >= 4096) || this.duplicates.size >= 4096)
      this.reject('写操作保护记录已满，请稍后再试');
    this.writing = true; this.recent.push(now); this.nextActionAt = now + this.config.actionIntervalMs;
    if (peer && this.config.peerIntervalMs > 0) this.peers.set(peer, now + this.config.peerIntervalMs);
    if (this.config.duplicateWindowMs > 0) this.duplicates.set(fingerprint, now + this.config.duplicateWindowMs);
    let finished = false;
    return { finish: outcome => {
      if (finished) return;
      finished = true; this.writing = false;
      if (outcome === 'rejected') this.duplicates.delete(fingerprint);
      if (outcome === 'uncertain') this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + this.config.failureCooldownMs);
    } };
  }

  login(automatic = false): boolean {
    const now = this.now();
    if (now < this.nextLoginAt) {
      if (automatic) return false;
      this.reject('登录尝试过于频繁', this.nextLoginAt - now);
    }
    this.nextLoginAt = now + this.config.loginCooldownMs; return true;
  }
  status(): { inFlight: boolean; blocked: number; cooldownRemainingMs: number; loginCooldownRemainingMs: number } {
    const now = this.now();
    return { inFlight: this.writing, blocked: this.blocked, cooldownRemainingMs: Math.max(0, Math.ceil(this.cooldownUntil - now)),
      loginCooldownRemainingMs: Math.max(0, Math.ceil(this.nextLoginAt - now)) };
  }
  private reject(reason: string, remainingMs?: number): never {
    this.blocked++;
    throw new BotError(1429, `${reason}${remainingMs === undefined ? '' : `，请至少等待 ${Math.ceil(remainingMs / 1000)} 秒`}`);
  }
  private prune(entries: Map<string, number>, now: number): void {
    for (const [key, until] of entries) if (until <= now) entries.delete(key);
  }
  private peer(action: string, params: Params): string | undefined {
    if (messageActions.has(action)) {
      const group = action.includes('group') || (!action.includes('private') && (params.message_type === 'group' || params.group_id != null));
      return `${group ? 'group' : 'private'}:${String(group ? params.group_id : params.user_id)}`;
    }
    if (params.group_id != null) return `group:${String(params.group_id)}`;
    if (params.user_id != null) return `private:${String(params.user_id)}`;
    return;
  }
  private fingerprint(request: ActionRequest, peer: string | undefined): string {
    const params = request.params ?? {};
    const value = messageActions.has(request.action)
      ? [peer, request.action.includes('forward') ? 'forward' : 'message', request.action.includes('forward') ? params.messages : params.message]
      : [request.action, params];
    const json = JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
    return createHash('sha256').update(json).digest('hex');
  }
}
