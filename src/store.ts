import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ActionResponse, OneBotEvent, Params } from './protocol.js';

export interface StoredEvent { id: number; botId: string; receivedAt: number; event: OneBotEvent }
export interface Delivery {
  id: number; targetId: string; eventId: number; botId: string; attempts: number; body: string;
}

export class Store {
  private readonly db: DatabaseSync;
  constructor(private readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if (version > 1) { this.db.close(); throw new Error('数据库版本高于当前程序支持范围，请升级程序'); }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, received_at INTEGER NOT NULL,
        post_type TEXT NOT NULL, message_id TEXT, event TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_bot_cursor ON events(bot_id, id);
      CREATE INDEX IF NOT EXISTS events_message ON events(bot_id, message_id);
      CREATE INDEX IF NOT EXISTS events_received ON events(received_at);
      CREATE TABLE IF NOT EXISTS audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, bot_id TEXT NOT NULL,
        action TEXT NOT NULL, status TEXT NOT NULL, retcode INTEGER NOT NULL, duration_ms INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audits_time ON audits(time);
      CREATE TABLE IF NOT EXISTS plugin_kv (
        plugin TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(plugin,key));
      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, target_id TEXT NOT NULL, event_id INTEGER NOT NULL REFERENCES events(id),
        bot_id TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'pending', next_at INTEGER NOT NULL, last_error TEXT,
        UNIQUE(target_id,event_id));
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(state,next_at);
       PRAGMA user_version=1;`);
    const columns = new Set(this.db.prepare('PRAGMA table_info(audits)').all().map(row => row.name));
    for (const [name, definition] of Object.entries({ queue_ms: 'INTEGER NOT NULL DEFAULT 0', execution_ms: 'INTEGER NOT NULL DEFAULT 0',
      outcome: "TEXT NOT NULL DEFAULT ''", media: 'INTEGER NOT NULL DEFAULT 0', is_write: 'INTEGER NOT NULL DEFAULT 0',
      message_id: 'TEXT', file_id: 'TEXT', forward_id: 'TEXT', media_preparation_ms: 'INTEGER', sdk_ms: 'INTEGER' }))
      if (!columns.has(name)) this.db.exec(`ALTER TABLE audits ADD COLUMN ${name} ${definition}`);
  }
  append(botId: string, event: OneBotEvent, targets: string[]): StoredEvent {
    const now = Date.now(); const body = JSON.stringify(event);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('INSERT INTO events(bot_id,received_at,post_type,message_id,event) VALUES(?,?,?,?,?)')
        .run(botId, now, event.post_type, event.message_id === undefined ? null : String(event.message_id), body);
      const id = Number(result.lastInsertRowid);
      const insert = this.db.prepare('INSERT INTO deliveries(target_id,event_id,bot_id,body,next_at) VALUES(?,?,?,?,?)');
      for (const target of targets) insert.run(target, id, botId, body, now);
      this.db.exec('COMMIT'); return { id, botId, receivedAt: now, event };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  events(options: { botId?: string; after?: number; limit?: number; postType?: string; descending?: boolean } = {}): StoredEvent[] {
    const conditions = ['id > ?']; const values: (number | string)[] = [options.after ?? 0];
    if (options.botId) { conditions.push('bot_id = ?'); values.push(options.botId); }
    if (options.postType) { conditions.push('post_type = ?'); values.push(options.postType); }
    values.push(Math.min(options.limit ?? 100, 500));
    const rows = this.db.prepare(`SELECT * FROM events WHERE ${conditions.join(' AND ')} ORDER BY id ${options.descending ? 'DESC' : 'ASC'} LIMIT ?`).all(...values);
    return rows.map(row => ({ id: Number(row.id), botId: String(row.bot_id), receivedAt: Number(row.received_at), event: JSON.parse(String(row.event)) as OneBotEvent }));
  }
  message(botId: string, id: number): OneBotEvent | undefined {
    const row = this.db.prepare('SELECT event FROM events WHERE bot_id=? AND message_id=? AND post_type=? ORDER BY id DESC LIMIT 1')
      .get(botId, String(id), 'message');
    return row ? JSON.parse(String(row.event)) as OneBotEvent : undefined;
  }
  audit(botId: string, action: string, response: ActionResponse, duration: number, source: string,
    timing: { queueMs: number; executionMs: number; media: boolean; write: boolean } = { queueMs: 0, executionMs: duration, media: false, write: false }): void {
    const data = response.data && typeof response.data === 'object' ? response.data as Params : {};
    const id = (name: string) => typeof data[name] === 'string' || typeof data[name] === 'number' ? String(data[name]).slice(0, 512) : null;
    const timings = response.timings as Params | null;
    const phaseMs = (name: string) => timings && typeof timings[name] === 'number' && Number.isFinite(timings[name]) && timings[name] >= 0 ? Math.round(timings[name]) : null;
    this.db.prepare(`INSERT INTO audits(time,bot_id,action,status,retcode,duration_ms,source,queue_ms,execution_ms,outcome,media,is_write,message_id,file_id,forward_id,media_preparation_ms,sdk_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(Date.now(), botId, action, response.status, response.retcode, Math.round(duration), source, Math.round(timing.queueMs),
        Math.round(timing.executionMs), String(response.execution ?? (response.status === 'ok' ? 'succeeded' : response.status === 'async' ? 'unknown' : 'rejected')), Number(timing.media), Number(timing.write), id('message_id'), id('file_id'), id('forward_id'), phaseMs('mediaPreparationMs'), phaseMs('sdkMs'));
  }
  actionMetrics(): Params[] {
    const rows = this.db.prepare('SELECT bot_id,action,duration_ms,queue_ms,execution_ms,media_preparation_ms,sdk_ms,outcome,retcode FROM audits ORDER BY id DESC LIMIT 2000').all();
    const groups = new Map<string, typeof rows>();
    for (const row of rows) { const key = `${row.bot_id}:${row.action}`; const group = groups.get(key) ?? []; group.push(row); groups.set(key, group); }
    return [...groups.values()].map(group => {
      const percentile = (key: string, p: number) => { const values = group.filter(row => row[key] != null).map(row => Number(row[key])).sort((a, b) => a - b); return values[Math.ceil(values.length * p) - 1] ?? null; };
      return { botId: group[0]!.bot_id, action: group[0]!.action, count: group.length, p50Ms: percentile('duration_ms', .5), p95Ms: percentile('duration_ms', .95),
        queueP95Ms: percentile('queue_ms', .95), executionP95Ms: percentile('execution_ms', .95), succeeded: group.filter(row => row.outcome === 'succeeded').length,
        mediaPreparationP95Ms: percentile('media_preparation_ms', .95), sdkP95Ms: percentile('sdk_ms', .95),
        rejected: group.filter(row => row.outcome === 'rejected').length, unknown: group.filter(row => row.outcome === 'unknown').length,
        limited: group.filter(row => row.retcode === 1429).length };
    });
  }
  bytes(): number {
    if (this.path === ':memory:') return 0;
    return [this.path, `${this.path}-wal`, `${this.path}-shm`].reduce((total, path) => { try { return total + statSync(path).size; } catch { return total; } }, 0);
  }
  audits(limit = 100): Params[] { return this.db.prepare('SELECT * FROM audits ORDER BY id DESC LIMIT ?').all(Math.min(limit, 500)) as Params[]; }
  stats(): Params {
    return {
      events: this.db.prepare('SELECT count(*) AS count FROM events').get()!.count,
      actions: this.db.prepare('SELECT count(*) AS count FROM audits').get()!.count,
      failures: this.db.prepare("SELECT count(*) AS count FROM audits WHERE status='failed'").get()!.count,
      pendingDeliveries: this.db.prepare("SELECT count(*) AS count FROM deliveries WHERE state='pending'").get()!.count,
      deadLetters: this.db.prepare("SELECT count(*) AS count FROM deliveries WHERE state='dead'").get()!.count,
    };
  }
  kvGet<T>(plugin: string, key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM plugin_kv WHERE plugin=? AND key=?').get(plugin, key);
    return row ? JSON.parse(String(row.value)) as T : fallback;
  }
  kvSet(plugin: string, key: string, value: unknown): void {
    this.db.prepare('INSERT INTO plugin_kv(plugin,key,value) VALUES(?,?,?) ON CONFLICT(plugin,key) DO UPDATE SET value=excluded.value')
      .run(plugin, key, JSON.stringify(value));
  }
  kvDelete(plugin: string, key: string): void { this.db.prepare('DELETE FROM plugin_kv WHERE plugin=? AND key=?').run(plugin, key); }
  dueDeliveries(limit = 16): Delivery[] {
    return this.db.prepare("SELECT * FROM deliveries WHERE state='pending' AND next_at<=? ORDER BY id LIMIT ?")
      .all(Date.now(), limit).map(row => ({ id: Number(row.id), targetId: String(row.target_id), eventId: Number(row.event_id),
        botId: String(row.bot_id), attempts: Number(row.attempts), body: String(row.body) }));
  }
  deliveryDone(id: number): void { this.db.prepare("UPDATE deliveries SET state='done',attempts=attempts+1,last_error=NULL WHERE id=?").run(id); }
  deliveryFailed(id: number, attempts: number, max: number, error: string, nextAt: number): void {
    this.db.prepare('UPDATE deliveries SET attempts=?,state=?,last_error=?,next_at=? WHERE id=?')
      .run(attempts, attempts >= max ? 'dead' : 'pending', error.slice(0, 300), nextAt, id);
  }
  deadLetters(limit = 100): Params[] {
    return this.db.prepare("SELECT id,target_id,event_id,bot_id,attempts,last_error,next_at FROM deliveries WHERE state='dead' ORDER BY id DESC LIMIT ?")
      .all(Math.min(limit, 500)) as Params[];
  }
  retryDelivery(id: number): boolean {
    return Number(this.db.prepare("UPDATE deliveries SET state='pending',attempts=0,next_at=? WHERE id=? AND state='dead'").run(Date.now(), id).changes) > 0;
  }
  prune(days: number): void {
    const before = Date.now() - days * 86400000;
    this.db.prepare("DELETE FROM deliveries WHERE state='done' AND event_id IN (SELECT id FROM events WHERE received_at<?)").run(before);
    this.db.prepare('DELETE FROM events WHERE received_at<? AND id NOT IN (SELECT event_id FROM deliveries)').run(before);
    this.db.prepare('DELETE FROM audits WHERE time<?').run(before);
  }
  close(): void { this.db.close(); }
}
