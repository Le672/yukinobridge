import { createHash } from 'node:crypto';
import type { QqProtectionConfig } from '../config.js';
import { BotError } from '../protocol.js';
import type { ActionRequest, Params } from '../protocol.js';
import { isWriteAction } from '../actions.js';

type WriteOutcome = 'success' | 'rejected' | 'uncertain';
export interface ProtectionState {
  duplicates: [string, number][]; peers: [string, number][]; recent: number[];
  nextActionAt: number; cooldownUntil: number; nextLoginAt: number; writing: boolean;
  autoLoginPaused?: boolean;
}
export interface ProtectionPersistence { load(): ProtectionState | undefined; save(state: ProtectionState): void }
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
  private accepted = 0;
  private succeeded = 0;
  private rejected = 0;
  private uncertain = 0;
  private duplicateBlocks = 0;
  constructor(private readonly config: QqProtectionConfig, private readonly now = () => Date.now(), private readonly persistence?: ProtectionPersistence) {
    const saved = persistence?.load();
    if (saved) {
      const now = this.now();
      for (const [key, until] of saved.duplicates) if (until > now) this.duplicates.set(key, until);
      for (const [key, until] of saved.peers) if (until > now) this.peers.set(key, until);
      this.recent = saved.recent.filter(time => now - time < 60000);
      this.nextActionAt = saved.nextActionAt; this.nextLoginAt = saved.nextLoginAt;
      this.cooldownUntil = Math.max(saved.cooldownUntil, saved.writing ? now + config.failureCooldownMs : 0);
    }
  }

  begin(request: ActionRequest, reservationMs = 0): { finish(outcome: WriteOutcome): void } | undefined {
    if (!isWriteAction(request.action)) return;
    const now = this.now();
    if (this.writing) this.reject('该账号仍有写操作执行中', 250, 'in_flight');
    if (now < this.cooldownUntil) this.reject('上次写操作失败或结果未知，账号正在冷却', this.cooldownUntil - now, 'cooldown');
    if (now < this.nextActionAt) this.reject('账号写操作过于频繁', this.nextActionAt - now, 'account_interval');
    this.prune(this.peers, now); this.prune(this.duplicates, now);
    this.recent = this.recent.filter(time => now - time < 60000);
    if (this.recent.length >= this.config.maxActionsPerMinute) this.reject('账号每分钟写操作数量已达上限', this.recent[0]! + 60000 - now, 'minute_quota');
    const params = request.params ?? {}, peer = this.peer(request.action, params);
    const peerUntil = peer ? this.peers.get(peer) ?? 0 : 0;
    if (now < peerUntil) this.reject('同一会话写操作过于频繁', peerUntil - now, 'peer_interval');
    const fingerprint = this.fingerprint(request, peer);
    const duplicateUntil = this.duplicates.get(fingerprint) ?? 0;
    if (now < duplicateUntil) { this.duplicateBlocks++; this.reject('短时间内重复提交同一写操作', duplicateUntil - now, 'duplicate', false); }
    // Do not evict unexpired protection records to make room for new recipients.
    if ((peer && !this.peers.has(peer) && this.peers.size >= 4096) || this.duplicates.size >= 4096)
      this.reject('写操作保护记录已满，请稍后再试', 1000, 'capacity');
    this.writing = true; this.accepted++; this.recent.push(now); this.nextActionAt = now + this.config.actionIntervalMs;
    if (peer && this.config.peerIntervalMs > 0) this.peers.set(peer, now + this.config.peerIntervalMs);
    // Reserve before IPC. A process dying after submission must leave a durable digest.
    this.duplicates.set(fingerprint, now + Math.max(this.config.duplicateWindowMs, this.config.uncertainWindowMs, reservationMs));
    try { this.persist(); }
    catch { this.writing = false; throw new BotError(1503, '无法保存发送保护记录，操作未提交', { execution: 'rejected', phase: 'admission', retryable: false }); }
    let finished = false;
    return { finish: outcome => {
      if (finished) return;
      finished = true; this.writing = false;
      if (outcome === 'success') this.succeeded++;
      if (outcome === 'rejected') this.rejected++;
      if (outcome === 'uncertain') { this.uncertain++; this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + this.config.failureCooldownMs); }
      const window = outcome === 'uncertain' ? this.config.uncertainWindowMs : this.config.duplicateWindowMs;
      if (outcome === 'rejected' || window === 0) this.duplicates.delete(fingerprint);
      else this.duplicates.set(fingerprint, this.now() + window);
      this.persist();
    } };
  }

  login(automatic = false): boolean {
    const now = this.now();
    if (now < this.nextLoginAt) {
      if (automatic) return false;
      this.reject('登录尝试过于频繁', this.nextLoginAt - now, 'login_cooldown', false);
    }
    this.nextLoginAt = now + this.config.loginCooldownMs; this.persist(); return true;
  }
  status(): { inFlight: boolean; blocked: number; cooldownRemainingMs: number; loginCooldownRemainingMs: number;
    accepted: number; succeeded: number; rejected: number; unknown: number; duplicates: number } {
    const now = this.now();
    return { inFlight: this.writing, blocked: this.blocked, cooldownRemainingMs: Math.max(0, Math.ceil(this.cooldownUntil - now)),
      loginCooldownRemainingMs: Math.max(0, Math.ceil(this.nextLoginAt - now)), accepted: this.accepted,
      succeeded: this.succeeded, rejected: this.rejected, unknown: this.uncertain, duplicates: this.duplicateBlocks };
  }
  private persist(): void {
    this.persistence?.save({ duplicates: [...this.duplicates], peers: [...this.peers], recent: [...this.recent],
      nextActionAt: this.nextActionAt, cooldownUntil: this.cooldownUntil, nextLoginAt: this.nextLoginAt, writing: this.writing });
  }
  checkpoint(): void { this.persist(); }
  private reject(reason: string, remainingMs: number, code: string, retryable = true): never {
    this.blocked++;
    throw new BotError(1429, `${reason}，请至少等待 ${Math.ceil(remainingMs / 1000)} 秒`, {
      execution: 'rejected', phase: 'admission', reason: code, retryable, retry_after_ms: Math.ceil(remainingMs),
    });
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
